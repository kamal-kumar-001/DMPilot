import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import axios, { AxiosStatic } from 'axios';
import { createReadStream, createWriteStream, promises as fsp } from 'fs';
import * as path from 'path';
import { Prisma } from '@prisma/client';
import { hashIdempotentPayload } from '../common/utils/request-hash';
import { PrismaService } from '../prisma/prisma.service';
import { EncryptionService } from '../common/encryption/encryption.service';
import { TesterAccessService } from './tester-access.service';
import { CreatePublishDto, PublishMediaTypeDto } from './dto/content-publish.dto';

@Injectable()
export class ContentPublishService {
  private readonly logger = new Logger(ContentPublishService.name);
  private readonly GRAPH_API_VERSION = 'v21.0';

  /**
   * Accounts connected through direct Instagram Login (no Facebook Page, so
   * instagramPageId is null) hold an Instagram user token, which only works
   * on graph.instagram.com. Page-linked accounts keep graph.facebook.com.
   */
  private graphBase(account?: { instagramPageId?: string | null }): string {
    const host =
      account && account.instagramPageId === null ? 'graph.instagram.com' : 'graph.facebook.com';
    return `https://${host}/${this.GRAPH_API_VERSION}`;
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly encryptionService: EncryptionService,
    @Optional() private readonly http: Pick<AxiosStatic, 'post' | 'get'> = axios,
    @Optional() private readonly testerAccess?: TesterAccessService,
  ) {}

  /**
   * Publishes or schedules media directly to a connected Instagram Professional account.
   */
  async publishMedia(
    userId: string,
    dto: CreatePublishDto,
    opts?: { draftOnly?: boolean; pollIntervalMs?: number },
  ) {
    // Publishing uses unreviewed Meta permissions: tester allowlist only.
    if (this.testerAccess) {
      await this.testerAccess.assertPrivilegedAction(
        userId,
        dto.instagramAccountId,
        'content_publish',
      );
    }
    // Scheduled publishes must be a valid future date, at most 75 days out.
    if (dto.scheduledAt) {
      const scheduled = new Date(dto.scheduledAt);
      if (Number.isNaN(scheduled.getTime())) {
        throw new BadRequestException('scheduledAt must be a valid date');
      }
      if (scheduled.getTime() <= Date.now()) {
        throw new BadRequestException('scheduledAt must be in the future');
      }
      const maxScheduleMs = 75 * 24 * 60 * 60 * 1000;
      if (scheduled.getTime() > Date.now() + maxScheduleMs) {
        throw new BadRequestException('scheduledAt must be within 75 days');
      }
    }
    // Media URLs are handed to Meta's servers for fetching: https only, and
    // never raw IP literals (no redirect chasing or credential-carrying URLs).
    const isCarousel = dto.mediaType === PublishMediaTypeDto.CAROUSEL;
    let carouselUrls: string[] = [];
    if (isCarousel) {
      carouselUrls = (dto.mediaUrls ?? []).map((u) => String(u).trim());
      if (carouselUrls.length < 2 || carouselUrls.length > 10) {
        throw new BadRequestException('A carousel needs between 2 and 10 items in mediaUrls');
      }
      carouselUrls.forEach((u) => this.assertPublicHttpsUrl(u, 'mediaUrls item'));
    } else {
      if (!dto.mediaUrl) throw new BadRequestException('mediaUrl is required');
      this.assertPublicHttpsUrl(dto.mediaUrl, 'mediaUrl');
    }
    // A carousel is stored as a JSON array in the existing mediaUrl column (no migration).
    const storedMediaUrl = isCarousel ? JSON.stringify(carouselUrls) : dto.mediaUrl.trim();

    const account = await this.prisma.instagramAccount.findFirst({
      where: {
        id: dto.instagramAccountId,
        userId,
        isConnected: true,
        deletedAt: null,
      },
    });

    if (!account) {
      throw new NotFoundException('Instagram account not found or not connected');
    }

    // Key-authenticated callers can only dry-run; real publishing requires a
    // dashboard session, never a scoped token alone.
    const effectiveDryRun = opts?.draftOnly ? true : dto.dryRun;

    // Dry run: validate everything and describe the publish plan without
    // persisting a record or calling the Meta Graph API.
    if (effectiveDryRun) {
      return {
        dryRun: true as const,
        draftOnly: opts?.draftOnly === true,
        wouldPublish: {
          instagramAccountId: account.id,
          username: account.username,
          mediaUrl: storedMediaUrl,
          mediaUrls: isCarousel ? carouselUrls : undefined,
          mediaType: dto.mediaType || 'IMAGE',
          caption: dto.caption?.trim() || null,
          scheduledAt: dto.scheduledAt || null,
        },
      };
    }

    // Idempotent publish: a retry with the same clientRequestId returns the
    // original record instead of publishing twice.
    const requestHash = dto.clientRequestId
      ? hashIdempotentPayload({
          instagramAccountId: dto.instagramAccountId,
          mediaUrl: storedMediaUrl,
          caption: dto.caption?.trim() || null,
          mediaType: dto.mediaType || 'IMAGE',
        })
      : null;

    if (dto.clientRequestId) {
      const existing = await this.prisma.postPublish.findFirst({
        where: { userId, clientRequestId: dto.clientRequestId },
      });
      if (existing) {
        if (existing.clientRequestHash && existing.clientRequestHash !== requestHash) {
          throw new ConflictException('clientRequestId was already used with a different payload');
        }
        return existing;
      }
    }

    const isScheduled = !!dto.scheduledAt && new Date(dto.scheduledAt) > new Date();
    const scheduledDate = isScheduled ? new Date(dto.scheduledAt!) : null;

    // Create tracking record
    let postRecord;
    try {
      postRecord = await this.prisma.postPublish.create({
        data: {
          userId,
          clientRequestId: dto.clientRequestId || null,
          clientRequestHash: requestHash,
          instagramAccountId: account.id,
          caption: dto.caption?.trim() || null,
          mediaUrl: storedMediaUrl,
          mediaType: (dto.mediaType as any) || 'IMAGE',
          status: isScheduled ? 'SCHEDULED' : 'PUBLISHING',
          scheduledAt: scheduledDate,
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002' &&
        dto.clientRequestId
      ) {
        // Concurrent duplicate: return the row that won the unique constraint.
        const existing = await this.prisma.postPublish.findFirst({
          where: { userId, clientRequestId: dto.clientRequestId },
        });
        if (existing && existing.clientRequestHash === requestHash) return existing;
        if (existing)
          throw new ConflictException('clientRequestId was already used with a different payload');
      }
      throw error;
    }

    if (isScheduled) {
      this.logger.log(`Post [${postRecord.id}] scheduled for ${scheduledDate?.toISOString()}`);
      return postRecord;
    }

    // Immediate Meta Graph API Publishing Flow (shared with the scheduled executor)
    try {
      const accessToken = this.encryptionService.decrypt(account.accessToken);
      return await this.publishToMeta(postRecord, account, accessToken, opts?.pollIntervalMs);
    } catch (err: any) {
      const errorMessage =
        err?.response?.data?.error?.message || err?.message || 'Meta Graph API publishing failed';
      this.logger.error(`Failed to publish media for @${account.username}: ${errorMessage}`);

      await this.prisma.postPublish.update({
        where: { id: postRecord.id },
        data: {
          status: 'FAILED',
          errorMessage,
        },
      });

      throw new BadRequestException(`Instagram publishing failed: ${errorMessage}`);
    }
  }

  /**
   * Execute one due scheduled post. Called by the scheduled-publish executor
   * after the row was atomically claimed (SCHEDULED -> PUBLISHING).
   */
  async executeScheduledPost(postPublishId: string, opts?: { pollIntervalMs?: number }) {
    const postRecord = await this.prisma.postPublish.findUnique({
      where: { id: postPublishId },
    });
    if (!postRecord || postRecord.status !== 'PUBLISHING') return null;
    const account = await this.prisma.instagramAccount.findFirst({
      where: { id: postRecord.instagramAccountId, isConnected: true, deletedAt: null },
    });
    // Recheck at execution time, not request time: ownership, live connection
    // and privileged entitlement may all have changed since scheduling.
    if (!account || account.userId !== postRecord.userId) {
      return this.prisma.postPublish.update({
        where: { id: postRecord.id },
        data: {
          status: 'FAILED',
          errorMessage:
            'Instagram account disconnected or no longer owned before the scheduled time',
        },
      });
    }
    if (this.testerAccess) {
      try {
        await this.testerAccess.assertPrivilegedAction(
          postRecord.userId,
          account.id,
          'content_publish',
        );
      } catch (err: any) {
        return this.prisma.postPublish.update({
          where: { id: postRecord.id },
          data: {
            status: 'FAILED',
            errorMessage: `Publishing entitlement lost before the scheduled time: ${err?.message || 'denied'}`,
          },
        });
      }
    }
    try {
      const accessToken = this.encryptionService.decrypt(account.accessToken);
      return await this.publishToMeta(postRecord, account, accessToken, opts?.pollIntervalMs);
    } catch (err: any) {
      const errorMessage =
        err?.response?.data?.error?.message || err?.message || 'Meta Graph API publishing failed';
      this.logger.error(`Scheduled publish failed for post [${postRecord.id}]: ${errorMessage}`);
      return this.prisma.postPublish.update({
        where: { id: postRecord.id },
        data: { status: 'FAILED', errorMessage },
      });
    }
  }

  /** Media URLs are fetched by Meta's servers: https only, public hostname, no credentials. */
  private assertPublicHttpsUrl(raw: string, label: string) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(raw);
    } catch {
      throw new BadRequestException(`${label} must be a valid URL`);
    }
    if (parsedUrl.protocol !== 'https:') {
      throw new BadRequestException(`${label} must be an https URL`);
    }
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(parsedUrl.hostname) || parsedUrl.hostname === 'localhost') {
      throw new BadRequestException(`${label} must use a public hostname`);
    }
    if (parsedUrl.username || parsedUrl.password) {
      throw new BadRequestException(`${label} must not contain credentials`);
    }
  }

  private isVideoUrl(raw: string) {
    try {
      return /\.(mp4|mov|m4v)$/i.test(new URL(raw).pathname);
    } catch {
      return false;
    }
  }

  private parseCarouselUrls(stored: string): string[] {
    try {
      const parsed = JSON.parse(stored);
      if (Array.isArray(parsed) && parsed.every((u) => typeof u === 'string')) return parsed;
    } catch {
      // fall through
    }
    throw new Error('Carousel post has no valid item list');
  }

  /** Bounded readiness polling: Meta rejects publishing a container that is not FINISHED. */
  private async waitForContainer(
    containerId: string,
    accessToken: string,
    pollIntervalMs?: number,
    base: string = this.graphBase(),
  ) {
    // Meta video processing is often slower than 30s; poll up to ~84s (28 x 3s) so
    // reels are not failed while the container is still IN_PROGRESS.
    const maxAttempts = pollIntervalMs === undefined ? 28 : 10;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const statusRes = await this.http.get(`${base}/${containerId}`, {
        params: { fields: 'status_code', access_token: accessToken },
      });
      const statusCode = statusRes.data?.status_code;
      if (statusCode === 'FINISHED') return;
      if (statusCode === 'ERROR' || statusCode === 'EXPIRED') {
        throw new Error(`Meta media processing failed with status ${statusCode}`);
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs ?? 3000));
    }
    throw new Error('Meta media processing did not finish in time; retry the publish later');
  }

  /** Creates one carousel child container per item, then the parent CAROUSEL container. */
  private async createCarouselContainer(
    igUserId: string,
    urls: string[],
    caption: string,
    accessToken: string,
    pollIntervalMs?: number,
    base: string = this.graphBase(),
  ): Promise<string> {
    const childIds: string[] = [];
    for (const url of urls) {
      const isVideo = this.isVideoUrl(url);
      const childRes = await this.http.post(`${base}/${igUserId}/media`, {
        access_token: accessToken,
        is_carousel_item: true,
        ...(isVideo ? { media_type: 'VIDEO', video_url: url } : { image_url: url }),
      });
      const childId = childRes.data?.id;
      if (!childId) throw new Error('Meta did not return a valid carousel item container ID');
      if (isVideo) await this.waitForContainer(childId, accessToken, pollIntervalMs, base);
      childIds.push(childId);
    }
    const parentRes = await this.http.post(`${base}/${igUserId}/media`, {
      access_token: accessToken,
      media_type: 'CAROUSEL',
      children: childIds.join(','),
      caption,
    });
    const parentId = parentRes.data?.id;
    if (!parentId) throw new Error('Meta did not return a valid container ID');
    return parentId;
  }

  /**
   * The actual Meta Graph API flow for one tracking record: container
   * creation, reel/video readiness polling, publish, permalink resolution.
   * Never catches: callers own status transitions on failure.
   */
  private async publishToMeta(
    postRecord: { id: string; caption: string | null; mediaUrl: string; mediaType: string },
    account: {
      id: string;
      instagramId: string;
      username: string | null;
      instagramPageId?: string | null;
    },
    accessToken: string,
    pollIntervalMs?: number,
  ) {
    const igUserId = account.instagramId;
    const base = this.graphBase(account);
    const mediaType = postRecord.mediaType || PublishMediaTypeDto.IMAGE;

    if (mediaType === PublishMediaTypeDto.CAROUSEL) {
      this.logger.log(`Creating Instagram carousel for account @${account.username}...`);
      const carouselContainerId = await this.createCarouselContainer(
        igUserId,
        this.parseCarouselUrls(postRecord.mediaUrl),
        postRecord.caption || '',
        accessToken,
        pollIntervalMs,
        base,
      );
      await this.prisma.postPublish.update({
        where: { id: postRecord.id },
        data: { containerId: carouselContainerId },
      });
      await this.waitForContainer(carouselContainerId, accessToken, pollIntervalMs, base);
      return this.finishPublish(postRecord, igUserId, carouselContainerId, accessToken, base);
    }

    // 1. Create Media Container on Meta Graph API
    let containerPayload: Record<string, any> = {
      access_token: accessToken,
      caption: postRecord.caption || '',
    };

    if (mediaType === PublishMediaTypeDto.REEL || mediaType === PublishMediaTypeDto.VIDEO) {
      containerPayload = {
        ...containerPayload,
        media_type: 'REELS',
        video_url: postRecord.mediaUrl,
        share_to_feed: true,
      };
    } else {
      containerPayload = {
        ...containerPayload,
        image_url: postRecord.mediaUrl,
      };
    }

    this.logger.log(
      `Creating Instagram media container on Meta Graph API for account @${account.username}...`,
    );
    const containerRes = await this.http.post(`${base}/${igUserId}/media`, containerPayload);

    const containerId = containerRes.data?.id;
    if (!containerId) {
      throw new Error('Meta did not return a valid container ID');
    }
    // Persist the container immediately: an interruption after this point has
    // a resumable artifact instead of an invisible Meta-side container.
    await this.prisma.postPublish.update({
      where: { id: postRecord.id },
      data: { containerId },
    });

    // Every container (image too: Meta answers "Media ID is not available" to an
    // early media_publish) must reach FINISHED first: bounded readiness polling.
    await this.waitForContainer(containerId, accessToken, pollIntervalMs, base);

    return this.finishPublish(postRecord, igUserId, containerId, accessToken, base);
  }

  /** Publishes a ready container, resolves the permalink and marks the record PUBLISHED. */
  private async finishPublish(
    postRecord: { id: string },
    igUserId: string,
    containerId: string,
    accessToken: string,
    base: string = this.graphBase(),
  ) {
    // 2. Publish Media Container
    this.logger.log(`Publishing container [${containerId}] on Instagram...`);
    const publishRes = await this.http.post(`${base}/${igUserId}/media_publish`, {
      creation_id: containerId,
      access_token: accessToken,
    });

    const publishedMediaId = publishRes.data?.id;

    // 3. Optional: Query permalink
    let permalink: string | null = null;
    try {
      const mediaDetails = await this.http.get(
        `${base}/${publishedMediaId}?fields=permalink&access_token=${accessToken}`,
      );
      permalink = mediaDetails.data?.permalink || null;
    } catch (permalinkErr: any) {
      this.logger.warn(
        `Could not resolve permalink for [${publishedMediaId}]: ${permalinkErr.message}`,
      );
    }

    const updated = await this.prisma.postPublish.update({
      where: { id: postRecord.id },
      data: {
        status: 'PUBLISHED',
        containerId,
        publishedMediaId,
        permalink,
        publishedAt: new Date(),
      },
    });

    this.logger.log(
      `Post [${postRecord.id}] successfully published to Instagram! Media ID: ${publishedMediaId}`,
    );
    return updated;
  }

  /**
   * Lists published and scheduled posts for a creator.
   */
  async listPublished(userId: string, accountId?: string, allowedAccountIds?: string[]) {
    return this.prisma.postPublish.findMany({
      where: {
        userId,
        ...(accountId ? { instagramAccountId: accountId } : {}),
        ...(allowedAccountIds && allowedAccountIds.length > 0
          ? { instagramAccountId: { in: allowedAccountIds } }
          : {}),
      },
      include: {
        instagramAccount: {
          select: {
            id: true,
            username: true,
            displayName: true,
            profilePicture: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  /**
   * Cancels a scheduled post before delivery.
   */
  async cancelPost(userId: string, postId: string) {
    const post = await this.prisma.postPublish.findFirst({
      where: { id: postId, userId },
    });

    if (!post) {
      throw new NotFoundException('Post not found');
    }

    // Cancelling a scheduled post is a safety action (stops a future publish);
    // it is NOT tester-gated so revoked testers can still retract content.

    if (post.status === 'PUBLISHED') {
      throw new BadRequestException('Cannot cancel already published post');
    }

    await this.prisma.postPublish.delete({
      where: { id: postId },
    });

    return { success: true, message: 'Scheduled post cancelled' };
  }

  /**
   * Generates a pre-signed direct-to-cloud upload URL.
   * Creator browsers stream media directly to Cloudflare R2 / AWS S3 via HTTP PUT.
   * Zero video or photo bytes touch or burden the DMPilot Node.js servers.
   */
  async generatePresignedUploadUrl(
    userId: string,
    dto: { filename: string; contentType: string; fileSize: number },
  ) {
    // Upload URLs feed the publish flow: tester allowlist required.
    if (this.testerAccess) {
      await this.testerAccess.assertPrivilegedUser(userId, 'content_upload_url');
    }
    return this.generatePresignedUploadUrlImpl(userId, dto);
  }

  private async generatePresignedUploadUrlImpl(
    userId: string,
    dto: { filename: string; contentType: string; fileSize: number },
  ) {
    const crypto = await import('crypto');
    const sanitizedFilename = dto.filename.replace(/[^a-zA-Z0-9._-]/g, '_');
    const ext = sanitizedFilename.split('.').pop() || 'mp4';
    const uniqueKey = `uploads/${userId}/${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`;

    let uploadUrl: string;
    let publicCdnUrl: string;
    if (process.env.STORAGE_ENDPOINT) {
      const cdnBase = process.env.STORAGE_CDN_URL || 'https://cdn.dmpilot.org';
      publicCdnUrl = `${cdnBase}/${uniqueKey}`;
      const bucket = process.env.STORAGE_BUCKET || 'dmpilot-media';
      uploadUrl = `${process.env.STORAGE_ENDPOINT || `https://${bucket}.s3.amazonaws.com`}/${uniqueKey}`;
    } else {
      // No object storage configured on this deployment: fall back to the
      // API's own local-disk upload/media routes. PUT stores the bytes on
      // disk; the public GET lets Meta's servers fetch the media at publish.
      const apiBase = (process.env.API_PUBLIC_URL || 'https://api.dmpilot.org').replace(/\/+$/, '');
      uploadUrl = `${apiBase}/content/upload/${uniqueKey}`;
      publicCdnUrl = `${apiBase}/content/media/${uniqueKey}`;
    }

    this.logger.log(
      `Generated direct-to-cloud presigned upload key: ${uniqueKey} for user ${userId}`,
    );

    return {
      uploadUrl,
      publicCdnUrl,
      key: uniqueKey,
      method: 'PUT',
      headers: {
        'Content-Type': dto.contentType,
      },
      expiresInSeconds: 900,
    };
  }

  /**
   * Live engagement metrics for a published post, pulled from Meta at call
   * time. Metric names differ across login types and API versions, so the
   * insights call degrades to smaller metric sets, with like/comment counts
   * from the media object as a fallback.
   */
  async getInsights(userId: string, postId: string) {
    const post = await this.prisma.postPublish.findFirst({
      where: { id: postId, userId },
    });
    if (!post) {
      throw new NotFoundException('Post not found');
    }
    if (post.status !== 'PUBLISHED' || !post.publishedMediaId) {
      throw new BadRequestException('Insights are only available for published posts');
    }
    const account = await this.prisma.instagramAccount.findFirst({
      where: { id: post.instagramAccountId, userId },
    });
    if (!account) {
      throw new NotFoundException('Instagram account not found');
    }
    const accessToken = this.encryptionService.decrypt(account.accessToken);
    const base = this.graphBase(account);

    const metrics: Record<string, number | null> = {
      views: null,
      likes: null,
      comments: null,
      reach: null,
      saved: null,
      shares: null,
    };
    for (const set of [
      ['views', 'reach', 'likes', 'comments', 'saved', 'shares'],
      ['views', 'reach'],
      ['views'],
    ]) {
      try {
        const res = await this.http.get(`${base}/${post.publishedMediaId}/insights`, {
          params: { metric: set.join(','), access_token: accessToken },
        } as any);
        for (const m of res.data?.data || []) {
          const v = m?.values?.[0]?.value ?? m?.total_value?.value ?? null;
          if (m?.name === 'views' || m?.name === 'plays') metrics.views = v;
          else if (m?.name && m.name in metrics) metrics[m.name] = v;
        }
        break;
      } catch (err: any) {
        this.logger.warn(
          `insights metric set [${set}] failed for ${post.publishedMediaId}: ` +
            JSON.stringify(err?.response?.data?.error || err?.message),
        );
      }
    }
    try {
      const res = await this.http.get(`${base}/${post.publishedMediaId}`, {
        params: { fields: 'like_count,comments_count,permalink', access_token: accessToken },
      } as any);
      if (metrics.likes === null) metrics.likes = res.data?.like_count ?? null;
      if (metrics.comments === null) metrics.comments = res.data?.comments_count ?? null;
    } catch {
      // best effort
    }

    return {
      id: post.id,
      publishedMediaId: post.publishedMediaId,
      permalink: post.permalink,
      metrics,
    };
  }

  /**
   * Edits the caption of an already published post through the Meta Graph API
   * (POST /{ig-media-id} with the new caption) and mirrors it on the local
   * tracking record. Tester-gated like publishing.
   */
  async updateCaption(userId: string, postId: string, caption: string) {
    const post = await this.prisma.postPublish.findFirst({
      where: { id: postId, userId },
    });
    if (!post) {
      throw new NotFoundException('Post not found');
    }
    if (this.testerAccess) {
      await this.testerAccess.assertPrivilegedAction(
        userId,
        post.instagramAccountId,
        'content_update_caption',
      );
    }
    if (post.status !== 'PUBLISHED' || !post.publishedMediaId) {
      throw new BadRequestException('Only published posts can have their caption edited');
    }
    const account = await this.prisma.instagramAccount.findFirst({
      where: { id: post.instagramAccountId, userId },
    });
    if (!account) {
      throw new NotFoundException('Instagram account not found');
    }
    const accessToken = this.encryptionService.decrypt(account.accessToken);
    const base = this.graphBase(account);
    try {
      await this.http.post(`${base}/${post.publishedMediaId}`, null, {
        params: { caption: caption.trim(), comment_enabled: true, access_token: accessToken },
      } as any);
    } catch (err: any) {
      const errorMessage =
        err?.response?.data?.error?.message || err?.message || 'Meta caption update failed';
      this.logger.error(`Caption update failed for post [${post.id}]: ${errorMessage}`);
      throw new BadRequestException(`Instagram caption update failed: ${errorMessage}`);
    }
    this.logger.log(`Caption updated for post [${post.id}] (media ${post.publishedMediaId})`);
    return this.prisma.postPublish.update({
      where: { id: post.id },
      data: { caption: caption.trim() },
    });
  }

  private localUploadRoot(): string {
    return process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads');
  }

  private sanitizeUploadParts(
    userId: string,
    file: string,
  ): { dir: string; filePath: string; key: string } {
    const safeUser = String(userId).replace(/[^a-zA-Z0-9-]/g, '');
    const safeFile = path.basename(String(file)).replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!safeUser || !safeFile || safeFile.startsWith('.')) {
      throw new BadRequestException('Invalid upload path');
    }
    const dir = path.join(this.localUploadRoot(), 'uploads', safeUser);
    return { dir, filePath: path.join(dir, safeFile), key: `uploads/${safeUser}/${safeFile}` };
  }

  /**
   * Stores a media upload streamed straight from the request body to local
   * disk. Used when no external object storage (STORAGE_ENDPOINT) is set.
   */
  async storeLocalUpload(userId: string, file: string, req: NodeJS.ReadableStream) {
    const { dir, filePath, key } = this.sanitizeUploadParts(userId, file);
    await fsp.mkdir(dir, { recursive: true });
    await new Promise<void>((resolve, reject) => {
      const out = createWriteStream(filePath);
      out.on('error', reject);
      out.on('finish', () => resolve());
      (req as any).on?.('error', reject);
      (req as any).pipe(out);
    });
    const stat = await fsp.stat(filePath);
    const apiBase = (process.env.API_PUBLIC_URL || 'https://api.dmpilot.org').replace(/\/+$/, '');
    this.logger.log(`Stored local upload ${key} (${stat.size} bytes)`);
    return { key, size: stat.size, publicCdnUrl: `${apiBase}/content/media/${key}` };
  }

  /**
   * Streams a locally stored media file. Public route: Meta's servers fetch
   * the URL with no credentials, so the random component in the file name is
   * the access control (same model as a presigned object-storage URL).
   */
  async streamLocalMedia(userId: string, file: string, res: any) {
    const { filePath } = this.sanitizeUploadParts(userId, file);
    let stat;
    try {
      stat = await fsp.stat(filePath);
    } catch {
      throw new NotFoundException('Media not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    const mime =
      ext === '.mp4'
        ? 'video/mp4'
        : ext === '.mov'
          ? 'video/quicktime'
          : ext === '.png'
            ? 'image/png'
            : ext === '.webp'
              ? 'image/webp'
              : 'image/jpeg';
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    createReadStream(filePath).pipe(res);
  }
}
