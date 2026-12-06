import {
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
  Body,
} from '@nestjs/common';
import { Response } from 'express';
import { Prisma } from '@prisma/client';
import { ConfigService } from '../config/config.service';
import { InstagramService } from './instagram.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { GetUser } from '../auth/decorators/get-user.decorator';
import { MediaFetchProducer } from './media-fetch.producer';
import { InstagramCacheService } from './instagram-cache.service';
import { PrismaService } from '../prisma/prisma.service';
import { EmailVerificationGuard } from '../auth/guards/email-verification.guard';
import { FeatureGateGuard, RequiresFeature } from '../billing/feature-gate.guard';

import { ReplyDeskService } from './reply-desk.service';
import { RequiresScopes } from '../auth/decorators/requires-scopes.decorator';
import { GetApiKey } from '../auth/decorators/api-key.decorator';
import { TesterAccessService } from './tester-access.service';

@Controller('instagram')
export class InstagramController {
  constructor(
    private readonly instagramService: InstagramService,
    private readonly mediaFetchProducer: MediaFetchProducer,
    private readonly cacheService: InstagramCacheService,
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly replyDeskService: ReplyDeskService,
    private readonly testerAccess: TesterAccessService,
  ) {}

  @Get()
  @RequiresScopes('read')
  @UseGuards(JwtAuthGuard)
  async getAccounts(
    @GetUser() user: { id: string },
    @GetApiKey() apiKey?: { instagramAccountIds: string[] },
  ) {
    const accounts = await this.prisma.instagramAccount.findMany({
      where: {
        userId: user.id,
        deletedAt: null,
        // Restricted keys only ever see their allowed accounts.
        ...(apiKey && apiKey.instagramAccountIds.length > 0
          ? { id: { in: apiKey.instagramAccountIds } }
          : {}),
      },
      select: {
        id: true,
        instagramId: true,
        username: true,
        displayName: true,
        profilePicture: true,
        followersCount: true,
        followingCount: true,
        mediaCount: true,
        isConnected: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    // Asynchronously trigger background stats sync for each account
    accounts.forEach((acc) => {
      this.instagramService.syncAccountStats(acc.id).catch(() => null);
    });

    // Latest processed automation message per account in ONE bounded query
    // instead of one findFirst per account. DISTINCT ON does the dedupe inside
    // Postgres and returns at most one row per account (verified SQL shape in
    // test/it-phase10.test.mjs); Prisma's `distinct` client option would fetch
    // the full message history and dedupe in application memory.
    const latestMessages = accounts.length
      ? await this.prisma.$queryRaw<
          { instagramAccountId: string; createdAt: Date; status: string }[]
        >`
          SELECT DISTINCT ON ("instagramAccountId")
            "instagramAccountId", "createdAt", "status"::text AS "status"
          FROM "Message"
          WHERE "instagramAccountId" IN (${Prisma.join(accounts.map((a) => a.id))})
          ORDER BY "instagramAccountId", "createdAt" DESC
        `
      : [];
    const latestByAccount = new Map(latestMessages.map((m) => [m.instagramAccountId, m]));

    return accounts.map((acc) => {
      const lastMsg = latestByAccount.get(acc.id);
      return {
        ...acc,
        lastActiveAt: lastMsg?.createdAt || acc.updatedAt,
        automationStatus: lastMsg?.status === 'FAILED' ? 'ATTENTION_NEEDED' : 'HEALTHY',
      };
    });
  }

  @Get('connect')
  @UseGuards(JwtAuthGuard, EmailVerificationGuard)
  async connect(
    @GetUser() user: { id: string },
    @Query('type')
    type?: 'instagram' | 'instagram-publish' | 'facebook' | 'unified' | 'unified-privileged',
  ) {
    // Core login routes (instagram / facebook / unified) keep the approved
    // comment/message scopes and are NOT tester-gated. Only the explicit
    // privileged escalation flow (separate Meta login configuration with
    // unreviewed scopes) requires the tester allowlist.
    if (type === 'unified-privileged' || type === 'instagram-publish') {
      await this.testerAccess.assertPrivilegedConnect(user.id);
    }
    const authUrl = this.instagramService.getAuthUrl(user.id, type || 'instagram');
    return { url: authUrl };
  }

  /** Privileged-flow status for the UI (pending-no-flash lock behavior). */
  @Get('privileged-status')
  @UseGuards(JwtAuthGuard)
  async privilegedStatus(@GetUser() user: { id: string }) {
    return this.testerAccess.getStatus(user.id);
  }

  @Get('callback')
  async callback(@Query('code') code: string, @Query('state') state: string, @Res() res: Response) {
    const frontendUrl = this.configService.get('FRONTEND_URL') || 'http://localhost:3000';
    if (!code || !state) {
      return res.redirect(`${frontendUrl}/dashboard?error=oauth_missing_parameters`);
    }

    try {
      await this.instagramService.exchangeCodeForTokens(code, state);
      return res.redirect(`${frontendUrl}/dashboard?success=instagram_connected`);
    } catch (error) {
      const errMsg =
        error instanceof Error ? encodeURIComponent(error.message) : 'oauth_exchange_failed';
      return res.redirect(`${frontendUrl}/dashboard?error=${errMsg}`);
    }
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async disconnect(@Param('id') id: string, @GetUser() user: { id: string }) {
    return this.instagramService.disconnectAccount(id, user.id);
  }

  @Post(':id/verify-webhook')
  @RequiresScopes('webhooks:manage')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async verifyWebhook(@Param('id') id: string, @GetUser() user: { id: string }) {
    return this.instagramService.verifyAndRepairWebhookSubscription(id, user.id);
  }

  /**
   * GET /instagram/:accountId/posts
   * Returns cached posts for the account (fetches on first call).
   */
  @Get(':accountId/posts')
  @RequiresScopes('read')
  @UseGuards(JwtAuthGuard)
  async getPosts(@Param('accountId') accountId: string, @GetUser() user: { id: string }) {
    // Verify ownership
    const account = await this.prisma.instagramAccount.findFirst({
      where: { id: accountId, userId: user.id, deletedAt: null },
    });
    if (!account) {
      return { posts: [], status: 'account_not_found' };
    }

    const cached = await this.cacheService.get(account.instagramId);
    if (cached) {
      return { posts: cached, status: 'cached' };
    }

    // Try live fetch immediately so user gets posts on first click without waiting for polling
    try {
      const livePosts = await this.instagramService.fetchPostsLive(account.id);
      if (livePosts && livePosts.length > 0) {
        return { posts: livePosts, status: 'cached' };
      }
    } catch {
      // Fallback to queue if live fetch times out
    }

    // Enqueue fetch job and return empty posts (UI polls until populated)
    await this.mediaFetchProducer.enqueueFetch(accountId);
    return { posts: [], status: 'fetching' };
  }

  /**
   * POST /instagram/:accountId/posts/refresh
   * Force a new media fetch from Instagram.
   */
  @Post(':accountId/posts/refresh')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  async refreshPosts(@Param('accountId') accountId: string, @GetUser() user: { id: string }) {
    const account = await this.prisma.instagramAccount.findFirst({
      where: { id: accountId, userId: user.id, deletedAt: null },
    });
    if (account) {
      await this.cacheService.clear(account.instagramId);
    }
    return this.mediaFetchProducer.enqueueFetch(accountId);
  }

  @Get('conversations')
  @RequiresScopes('read')
  @UseGuards(JwtAuthGuard)
  async getConversations(@GetUser() user: { id: string }) {
    return this.instagramService.getConversations(user.id);
  }

  @Get('conversations/:recipientId/messages')
  @RequiresScopes('read')
  @UseGuards(JwtAuthGuard)
  async getMessages(@Param('recipientId') recipientId: string, @GetUser() user: { id: string }) {
    return this.instagramService.getMessages(user.id, recipientId);
  }

  @Post('conversations/:recipientId/messages')
  @RequiresScopes('replies:write')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async sendManualMessage(
    @Param('recipientId') recipientId: string,
    @Body() body: { instagramAccountId: string; text: string },
    @GetUser() user: { id: string },
  ) {
    return this.instagramService.sendManualMessage(
      user.id,
      recipientId,
      body.instagramAccountId,
      body.text,
    );
  }

  // ─── Reply Desk AI Query Classifier Endpoints ───────────────────

  @Get('reply-desk')
  @RequiresScopes('read')
  @UseGuards(JwtAuthGuard, FeatureGateGuard)
  @RequiresFeature('REPLY_DESK')
  async getReplyDeskQueries(@GetUser() user: { id: string }) {
    return this.replyDeskService.getBuyerQueries(user.id);
  }

  @Post('reply-desk/:id/reply')
  @RequiresScopes('replies:write')
  @UseGuards(JwtAuthGuard, FeatureGateGuard)
  @RequiresFeature('REPLY_DESK')
  @HttpCode(HttpStatus.OK)
  async replyToBuyerQuery(
    @Param('id') commentDbId: string,
    @Body('replyText') replyText: string,
    @Body('replyMode') replyMode: 'PUBLIC_COMMENT' | 'PRIVATE_DM',
    @GetUser() user: { id: string },
  ) {
    return this.replyDeskService.replyToBuyer(user.id, commentDbId, replyText, replyMode);
  }
}
