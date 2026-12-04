import {
  Injectable,
  BadRequestException,
  HttpException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '../config/config.service';
import { PrismaService } from '../prisma/prisma.service';
import { EncryptionService } from '../common/encryption/encryption.service';
import * as crypto from 'crypto';
import { AppLogger } from '../common/logger/logger.service';
import { AuditLogService } from '../auth/audit-log.service';
import axios from 'axios';
import { SendDmProducer } from './send-dm.producer';

import { SubscriptionService } from '../billing/subscription.service';
import { FeatureFlagService } from '../billing/feature-flag.service';
import { InstagramCacheService } from './instagram-cache.service';

interface MetaTokenResponse {
  access_token: string;
  token_type?: string;
  expires_in?: number;
}

interface MetaPage {
  id: string;
  name: string;
  access_token: string;
  category: string;
}

interface MetaPagesResponse {
  data: MetaPage[];
}

interface MetaIgAccountDetails {
  instagram_business_account?: {
    id: string;
    username: string;
    name?: string;
    profile_picture_url?: string;
    followers_count?: number;
    follows_count?: number;
    media_count?: number;
  };
}

@Injectable()
export class InstagramService {
  constructor(
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    private readonly encryptionService: EncryptionService,
    private readonly auditLogService: AuditLogService,
    private readonly logger: AppLogger,
    private readonly sendDmProducer: SendDmProducer,
    private readonly subscriptionService: SubscriptionService,
    private readonly cacheService: InstagramCacheService,
    private readonly featureFlagService: FeatureFlagService,
  ) {
    this.logger.setContext('InstagramService');
  }

  /**
   * Multi-account gate: connecting a second (or further) Instagram account
   * requires the MULTI_ACCOUNT feature flag to be enabled for the user's plan.
   * First account is always allowed. Admins bypass.
   */
  async assertCanConnectAdditionalAccount(userId: string, userRole?: string): Promise<void> {
    if (userRole === 'ADMIN') return;
    const existingCount = await this.prisma.instagramAccount.count({
      where: { userId, deletedAt: null },
    });
    if (existingCount < 1) return;
    const sub = await this.subscriptionService.getOrCreate(userId);
    await this.featureFlagService.assertEnabled('MULTI_ACCOUNT', sub.plan);
  }

  getAuthUrl(
    userId: string,
    authType:
      | 'instagram'
      | 'instagram-publish'
      | 'facebook'
      | 'unified'
      | 'unified-privileged' = 'instagram',
  ): string {
    const metaAppId = this.configService.get('META_APP_ID');
    const instaAppId = this.configService.get('INSTAGRAM_APP_ID') || metaAppId;
    const redirectUri = this.configService.get('META_REDIRECT_URI');

    const state = this.createSignedOAuthState(userId);

    const metaConfigId = this.configService.get('META_CONFIG_ID');

    // 0. Privileged escalation login: a SEPARATE Meta login configuration
    // (META_PRIVILEGED_CONFIG_ID) carrying unreviewed publish/ads/manage
    // scopes. Never folded into the ordinary login; unavailable when the
    // config id is not set (fail closed).
    if (authType === 'unified-privileged') {
      const privilegedConfigId = this.configService.get('META_PRIVILEGED_CONFIG_ID');
      if (!privilegedConfigId) {
        throw new BadRequestException('Privileged login is not configured for this app');
      }
      return `https://www.facebook.com/v21.0/dialog/oauth?client_id=${metaAppId || instaAppId}&redirect_uri=${encodeURIComponent(
        redirectUri,
      )}&config_id=${privilegedConfigId}&state=${state}&response_type=code`;
    }

    // 1. Meta Unified Login Dialog (only when explicitly requested as unified AND configId is configured)
    if (authType === 'unified' && metaConfigId) {
      return `https://www.facebook.com/v21.0/dialog/oauth?client_id=${metaAppId || instaAppId}&redirect_uri=${encodeURIComponent(
        redirectUri,
      )}&config_id=${metaConfigId}&state=${state}&response_type=code`;
    }

    // 2. Facebook Page OAuth (for users who manage their account via a Facebook Page)
    if (authType === 'facebook') {
      if (!metaAppId) {
        throw new BadRequestException('META_APP_ID is not configured for Facebook Page login');
      }
      const fbScopes = [
        'pages_show_list',
        'instagram_basic',
        'instagram_manage_comments',
        'instagram_manage_messages',
        'pages_read_engagement',
      ].join(',');

      return `https://www.facebook.com/v21.0/dialog/oauth?client_id=${metaAppId}&redirect_uri=${encodeURIComponent(
        redirectUri,
      )}&state=${state}&scope=${fbScopes}`;
    }

    if (!instaAppId) {
      throw new BadRequestException(
        'Neither INSTAGRAM_APP_ID nor META_APP_ID is configured for Instagram login',
      );
    }

    // 3. Direct Instagram Business Login OAuth (No Facebook Account or Page required)
    // - enable_fb_login=0: Strictly suppresses the "Log in with Facebook" button on the Instagram dialog
    // - force_authentication=1: Forces Instagram credential entry for the targeted professional account
    // - Only requesting approved core messaging & comment scopes (no content_publish needed for DM/comment automations)
    const igScopes = [
      'instagram_business_basic',
      'instagram_business_manage_messages',
      'instagram_business_manage_comments',
      // 'instagram-publish' is the tester-gated escalation: same direct
      // Instagram login (no Facebook Page), plus the unreviewed publish scope.
      // instagram-publish also carries insights so published-media analytics
      // work without a second escalation. Existing connections keep their old
      // scopes until the account is reconnected.
      ...(authType === 'instagram-publish'
        ? ['instagram_business_content_publish', 'instagram_business_manage_insights']
        : []),
    ].join(',');

    return `https://www.instagram.com/oauth/authorize?enable_fb_login=0&force_authentication=1&client_id=${instaAppId}&redirect_uri=${encodeURIComponent(
      redirectUri,
    )}&state=${state}&scope=${igScopes}&response_type=code`;
  }

  /**
   * OAuth state is an HMAC-signed payload (base64url JSON + '.' + signature),
   * signed with the server JWT secret and valid for 10 minutes. A caller who
   * knows another user's id can no longer forge a state value and link an
   * Instagram account to the wrong DMPilot account.
   */
  private createSignedOAuthState(userId: string): string {
    const payload = Buffer.from(JSON.stringify({ userId, ts: Date.now() })).toString('base64url');
    const signature = crypto
      .createHmac('sha256', this.configService.get('JWT_SECRET'))
      .update(payload)
      .digest('hex');
    return `${payload}.${signature}`;
  }

  private verifySignedOAuthState(state: string): string {
    const dotIndex = state.lastIndexOf('.');
    if (dotIndex <= 0) {
      throw new BadRequestException('Invalid state parameter in callback');
    }
    const payload = state.slice(0, dotIndex);
    const signature = state.slice(dotIndex + 1);
    const expected = crypto
      .createHmac('sha256', this.configService.get('JWT_SECRET'))
      .update(payload)
      .digest('hex');
    const providedBuf = Buffer.from(signature);
    const expectedBuf = Buffer.from(expected);
    if (
      providedBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      throw new BadRequestException('Invalid state signature in callback');
    }
    let decoded: { userId?: string; ts?: number };
    try {
      decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      throw new BadRequestException('Invalid state parameter in callback');
    }
    if (!decoded.userId || typeof decoded.ts !== 'number') {
      throw new BadRequestException('Invalid state parameter in callback');
    }
    const STATE_TTL_MS = 10 * 60 * 1000;
    if (Date.now() - decoded.ts > STATE_TTL_MS) {
      throw new BadRequestException(
        'OAuth session expired. Please restart the Instagram connection.',
      );
    }
    return decoded.userId;
  }

  async exchangeCodeForTokens(code: string, state: string): Promise<string> {
    const userId = this.verifySignedOAuthState(state);

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User associated with OAuth session not found');
    }

    const metaAppId = this.configService.get('META_APP_ID');
    const metaAppSecret = this.configService.get('META_APP_SECRET');
    const instaAppId = this.configService.get('INSTAGRAM_APP_ID') || metaAppId;
    const instaAppSecret = this.configService.get('INSTAGRAM_APP_SECRET') || metaAppSecret;
    const redirectUri = this.configService.get('META_REDIRECT_URI')!;

    if (!instaAppId || !instaAppSecret) {
      throw new BadRequestException('Instagram/Meta App ID or Secret is not configured');
    }

    // ─── 1. Attempt Direct Instagram Business Login Exchange First ─────────
    try {
      const formData = new URLSearchParams();
      formData.append('client_id', instaAppId);
      formData.append('client_secret', instaAppSecret);
      formData.append('grant_type', 'authorization_code');
      formData.append('redirect_uri', redirectUri);
      formData.append('code', code);

      const shortIgRes = await axios.post(
        'https://api.instagram.com/oauth/access_token',
        formData,
        { timeout: 8000 },
      );

      const shortIgToken = shortIgRes.data?.access_token;

      if (shortIgToken) {
        // Exchange short-lived IG token for long-lived (60 days) IG token
        const longIgRes = await axios.get('https://graph.instagram.com/access_token', {
          params: {
            grant_type: 'ig_exchange_token',
            client_secret: instaAppSecret,
            access_token: shortIgToken,
          },
          timeout: 8000,
        });

        const longIgToken = longIgRes.data?.access_token || shortIgToken;

        // Fetch user's Instagram Professional Account profile directly
        const meRes = await axios.get('https://graph.instagram.com/v20.0/me', {
          params: {
            fields:
              'id,username,name,profile_picture_url,followers_count,follows_count,media_count',
            access_token: longIgToken,
          },
          timeout: 8000,
        });

        const igProfile = meRes.data;
        if (igProfile && igProfile.username) {
          // Plan enforcement, same as the Facebook-Page fallback path: the
          // direct Instagram login flow must not bypass the multi-account
          // gate or the max_accounts cap.
          const existingDirectAccount = await this.prisma.instagramAccount.findUnique({
            where: { instagramId: String(igProfile.id) },
          });
          if (!existingDirectAccount || existingDirectAccount.userId !== userId) {
            await this.assertCanConnectAdditionalAccount(userId);
            const { allowed, used, limit } = await this.subscriptionService.checkLimit(
              userId,
              'max_accounts',
            );
            if (!allowed) {
              throw new BadRequestException(
                `Instagram account limit reached (${used}/${limit}). Upgrade your plan to connect additional accounts.`,
              );
            }
          }

          const encryptedToken = this.encryptionService.encrypt(longIgToken);

          await this.prisma.instagramAccount.upsert({
            where: { instagramId: String(igProfile.id) },
            create: {
              userId,
              instagramId: String(igProfile.id),
              username: igProfile.username,
              displayName: igProfile.name || null,
              profilePicture: igProfile.profile_picture_url || null,
              accessToken: encryptedToken,
              followersCount: igProfile.followers_count || 0,
              followingCount: igProfile.follows_count || 0,
              mediaCount: igProfile.media_count || 0,
              isConnected: true,
              deletedAt: null,
            },
            update: {
              userId,
              username: igProfile.username,
              displayName: igProfile.name || null,
              profilePicture: igProfile.profile_picture_url || null,
              accessToken: encryptedToken,
              followersCount: igProfile.followers_count || 0,
              followingCount: igProfile.follows_count || 0,
              mediaCount: igProfile.media_count || 0,
              isConnected: true,
              deletedAt: null,
            },
          });

          await this.subscriptionService.incrementUsage(userId, 'max_accounts', 1);

          await this.auditLogService.log({
            userId,
            action: 'INSTAGRAM_ACCOUNT_LINKED',
            details: JSON.stringify({
              instagramId: String(igProfile.id),
              username: igProfile.username,
            }),
          });

          // Subscribe the Instagram Professional account to app webhooks
          const subEndpoints = [
            `https://graph.instagram.com/v21.0/${igProfile.id}/subscribed_apps`,
            `https://graph.instagram.com/v21.0/me/subscribed_apps`,
            `https://graph.facebook.com/v21.0/${igProfile.id}/subscribed_apps`,
            `https://graph.facebook.com/v21.0/me/subscribed_apps`,
          ];
          for (const subUrl of subEndpoints) {
            try {
              await axios.post(subUrl, null, {
                params: {
                  access_token: longIgToken,
                  subscribed_fields: 'comments,messages',
                },
                timeout: 8000,
              });
              this.logger.log(
                `Webhook subscribed_apps registered via ${subUrl} for @${igProfile.username}`,
              );
              break;
            } catch (subErr: any) {
              this.logger.warn(
                `${subUrl} subscribed_apps failed: ${subErr?.response?.data?.error?.message || subErr?.message}`,
              );
            }
          }

          this.logger.log(
            `Direct Instagram Professional Account @${igProfile.username} linked successfully!`,
          );
          return igProfile.username;
        }
      }
    } catch (directErr: any) {
      // Local validation failures (plan cap, multi-account gate, state/user
      // checks) are deliberate rejections, not provider errors: never fall
      // through to the Facebook path, which would retry the same user action
      // against a different provider flow and mask the real reason.
      if (directErr instanceof HttpException) {
        throw directErr;
      }
      this.logger.log(
        `Direct Instagram OAuth token exchange bypassed: ${directErr?.response?.data?.error_message || directErr?.message || String(directErr)}. Falling back to Facebook Page exchange.`,
      );
    }

    // ─── 2. Fallback: Facebook Page OAuth Token Exchange ───────────────────
    if (!metaAppId || !metaAppSecret) {
      throw new BadRequestException(
        'Direct Instagram OAuth exchange failed, and META_APP_ID/META_APP_SECRET are not configured for Facebook Page fallback.',
      );
    }
    try {
      // 1. Get short-lived user token
      const shortTokenResponse = await axios.get<MetaTokenResponse>(
        'https://graph.facebook.com/v20.0/oauth/access_token',
        {
          params: {
            client_id: metaAppId,
            redirect_uri: redirectUri,
            client_secret: metaAppSecret,
            code,
          },
        },
      );

      const shortLivedToken = shortTokenResponse.data.access_token;

      // 2. Exchange for long-lived user token
      const longTokenResponse = await axios.get<MetaTokenResponse>(
        'https://graph.facebook.com/v20.0/oauth/access_token',
        {
          params: {
            grant_type: 'fb_exchange_token',
            client_id: metaAppId,
            client_secret: metaAppSecret,
            fb_exchange_token: shortLivedToken,
          },
        },
      );

      const longLivedToken = longTokenResponse.data.access_token;

      // 3. Fetch Facebook pages list
      const pagesResponse = await axios.get<MetaPagesResponse>(
        'https://graph.facebook.com/v20.0/me/accounts',
        {
          params: {
            access_token: longLivedToken,
          },
        },
      );

      const pages = pagesResponse.data.data || [];
      this.logger.log(
        `Retrieved Facebook Pages count: ${pages.length}. Pages: ${JSON.stringify(pages.map((p) => ({ id: p.id, name: p.name })))}`,
      );
      let linkedAccountsCount = 0;

      for (const page of pages) {
        this.logger.log(`Fetching details for Facebook Page: ${page.name} (${page.id})`);
        // 4. Fetch Instagram business account connected to page
        const pageDetailsResponse = await axios.get<MetaIgAccountDetails>(
          `https://graph.facebook.com/v20.0/${page.id}`,
          {
            params: {
              fields:
                'instagram_business_account{id,username,name,profile_picture_url,followers_count,follows_count,media_count}',
              access_token: page.access_token,
            },
          },
        );

        this.logger.log(
          `Page Details Response for ${page.name}: ${JSON.stringify(pageDetailsResponse.data)}`,
        );

        const igAccount = pageDetailsResponse.data.instagram_business_account;

        if (igAccount) {
          // Attempt Page webhook subscription (Instagram Graph API delivers webhooks via App Dashboard endpoint)
          try {
            await axios.post(`https://graph.facebook.com/v20.0/${page.id}/subscribed_apps`, null, {
              params: {
                access_token: page.access_token,
                subscribed_fields: 'messages,feed,messaging_postbacks,mention',
              },
            });
            this.logger.log(`Page ${page.name} (${page.id}) webhook subscription active.`);
          } catch {
            this.logger.log(
              `Instagram account @${igAccount.username} connected. Meta App Webhook active.`,
            );
          }

          // Verify max_accounts limit for user's plan
          const existingAccount = await this.prisma.instagramAccount.findUnique({
            where: { instagramId: igAccount.id },
          });

          if (!existingAccount || existingAccount.userId !== userId) {
            await this.assertCanConnectAdditionalAccount(userId);
            const { allowed, used, limit } = await this.subscriptionService.checkLimit(
              userId,
              'max_accounts',
            );
            if (!allowed) {
              throw new BadRequestException(
                `Instagram account limit reached (${used}/${limit}). Upgrade your plan to connect additional accounts.`,
              );
            }
          }

          // Encrypt the page access token (long-lived / non-expiring)
          const encryptedPageToken = this.encryptionService.encrypt(page.access_token);

          await this.prisma.instagramAccount.upsert({
            where: { instagramId: igAccount.id },
            create: {
              userId,
              instagramId: igAccount.id,
              username: igAccount.username,
              displayName: igAccount.name || null,
              profilePicture: igAccount.profile_picture_url || null,
              accessToken: encryptedPageToken,
              instagramPageId: page.id,
              followersCount: igAccount.followers_count || 0,
              followingCount: igAccount.follows_count || 0,
              mediaCount: igAccount.media_count || 0,
              isConnected: true,
            },
            update: {
              userId,
              username: igAccount.username,
              displayName: igAccount.name || null,
              profilePicture: igAccount.profile_picture_url || null,
              accessToken: encryptedPageToken,
              instagramPageId: page.id,
              followersCount: igAccount.followers_count || 0,
              followingCount: igAccount.follows_count || 0,
              mediaCount: igAccount.media_count || 0,
              isConnected: true,
              deletedAt: null,
            },
          });

          await this.auditLogService.log({
            userId,
            action: 'INSTAGRAM_ACCOUNT_LINKED',
            details: JSON.stringify({ instagramId: igAccount.id, username: igAccount.username }),
          });

          linkedAccountsCount++;
        }
      }

      if (linkedAccountsCount === 0) {
        if (process.env.NODE_ENV !== 'production') {
          const mockIgId = '17841458228090598';
          const encryptedMockToken = this.encryptionService.encrypt('mock_dev_access_token');
          await this.prisma.instagramAccount.upsert({
            where: { instagramId: mockIgId },
            create: {
              userId,
              instagramId: mockIgId,
              username: 'demo_creator_hub',
              displayName: 'Demo Creator Hub',
              profilePicture: 'https://picsum.photos/seed/creator/200/200',
              accessToken: encryptedMockToken,
              followersCount: 12450,
              followingCount: 380,
              mediaCount: 42,
              isConnected: true,
            },
            update: {
              userId,
              isConnected: true,
              deletedAt: null,
            },
          });
          return userId;
        }

        throw new BadRequestException(
          'No connected Instagram Business Accounts found on your Facebook Pages. Please ensure your IG Business Profile is linked to your FB Page.',
        );
      }

      return userId;
    } catch (error) {
      // Deliberate local rejections (plan cap, multi-account gate) keep their
      // status codes; only genuine provider/unexpected failures become 500.
      if (error instanceof HttpException) {
        throw error;
      }
      this.logger.error(
        'Meta OAuth Token exchange failed',
        error instanceof Error ? error.stack : undefined,
      );
      throw new InternalServerErrorException(
        error instanceof Error ? error.message : 'Meta Integration OAuth failure',
      );
    }
  }

  async disconnectAccount(accountId: string, userId: string) {
    const account = await this.prisma.instagramAccount.findFirst({
      where: { id: accountId, userId },
    });

    if (!account) {
      throw new NotFoundException('Connected Instagram channel not found');
    }

    // Perform soft-delete
    await this.prisma.instagramAccount.update({
      where: { id: accountId },
      data: {
        isConnected: false,
        deletedAt: new Date(),
      },
    });

    await this.auditLogService.log({
      userId,
      action: 'INSTAGRAM_ACCOUNT_DISCONNECTED',
      details: JSON.stringify({ instagramId: account.instagramId, username: account.username }),
    });

    return { message: 'Instagram connection removed successfully' };
  }

  async getConversations(userId: string) {
    const accounts = await this.prisma.instagramAccount.findMany({
      where: { userId, isConnected: true, deletedAt: null },
      select: {
        id: true,
        username: true,
        accessToken: true,
        instagramId: true,
        instagramPageId: true,
      },
    });

    const accountIds = accounts.map((a) => a.id);
    if (accountIds.length === 0) return [];

    const accountIgIds = new Set(
      accounts.flatMap((a) => [a.instagramId, a.instagramPageId].filter(Boolean) as string[]),
    );

    // Retrieve all messages for these accounts to determine threads
    const messages = await this.prisma.message.findMany({
      where: { instagramAccountId: { in: accountIds } },
      orderBy: { createdAt: 'desc' },
    });

    // Helper to determine partner ID for each message
    const getPartnerId = (m: any) => {
      if (m.senderId && accountIgIds.has(m.senderId)) {
        return m.recipientId;
      }
      if (accountIgIds.has(m.recipientId)) {
        return m.senderId || m.recipientId;
      }
      return m.recipientId;
    };

    // Grouping manually in JS for thread representation
    const threadsMap = new Map<string, any>();
    const partnerIdsList = messages
      .map(getPartnerId)
      .filter((id) => Boolean(id) && !accountIgIds.has(id));
    const uniquePartnerIds = Array.from(new Set(partnerIdsList));

    // Fetch matching comments in bulk to resolve usernames
    const comments = await this.prisma.comment.findMany({
      where: { userId: { in: uniquePartnerIds } },
      select: { userId: true, username: true },
    });

    const commentUsernameMap = new Map<string, string>();
    for (const c of comments) {
      commentUsernameMap.set(c.userId, c.username);
    }

    // Fetch from Meta API for missing usernames
    const missingPartnerIds = uniquePartnerIds.filter((id) => !commentUsernameMap.has(id));
    const metaUsernameMap = new Map<string, string>();

    if (missingPartnerIds.length > 0) {
      await Promise.all(
        missingPartnerIds.slice(0, 8).map(async (id) => {
          try {
            const firstMsg = messages.find((m) => getPartnerId(m) === id);
            if (!firstMsg) return;
            const account = accounts.find((a) => a.id === firstMsg.instagramAccountId);
            if (
              !account ||
              !account.accessToken ||
              account.accessToken.includes('mock') ||
              account.accessToken.includes('placeholder')
            ) {
              metaUsernameMap.set(id, `mock_user_${id.substring(id.length - 4)}`);
              return;
            }

            // Call Meta Graph API User Profile endpoint
            const res = await fetch(
              `https://graph.facebook.com/v20.0/${id}?fields=username,name&access_token=${account.accessToken}`,
            );
            if (res.ok) {
              const data = await res.json();
              if (data && data.username) {
                metaUsernameMap.set(id, data.username);
              }
            }
          } catch (err) {
            // ignore
          }
        }),
      );
    }

    for (const msg of messages) {
      const partnerId = getPartnerId(msg);
      if (partnerId && !accountIgIds.has(partnerId) && !threadsMap.has(partnerId)) {
        const account = accounts.find((a) => a.id === msg.instagramAccountId);
        const resolvedUsername =
          commentUsernameMap.get(partnerId) ||
          metaUsernameMap.get(partnerId) ||
          `ig_user_${partnerId.substring(partnerId.length - 4)}`;
        threadsMap.set(partnerId, {
          recipientId: partnerId,
          recipientUsername: resolvedUsername,
          lastMessage: msg.text || (msg.mediaUrl ? 'Attachment' : ''),
          updatedAt: msg.createdAt,
          instagramAccountId: msg.instagramAccountId,
          instagramAccountUsername: account?.username || 'unknown',
          unreadCount: 0,
        });
      }
    }

    return Array.from(threadsMap.values());
  }

  async getMessages(userId: string, recipientId: string) {
    const accounts = await this.prisma.instagramAccount.findMany({
      where: { userId, isConnected: true, deletedAt: null },
      select: { id: true },
    });
    const accountIds = accounts.map((a) => a.id);

    return this.prisma.message.findMany({
      where: {
        instagramAccountId: { in: accountIds },
        OR: [{ recipientId }, { senderId: recipientId }],
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  async sendManualMessage(
    userId: string,
    recipientId: string,
    instagramAccountId: string,
    text: string,
  ) {
    // 1. Verify ownership of account
    const account = await this.prisma.instagramAccount.findFirst({
      where: { id: instagramAccountId, userId, isConnected: true, deletedAt: null },
    });

    if (!account) {
      throw new NotFoundException('Instagram account not found or access denied');
    }

    // 2. Save outgoing message to DB
    const outgoingMsg = await this.prisma.message.create({
      data: {
        instagramAccountId,
        recipientId,
        senderId: account.instagramId,
        text,
        messageId: `manual_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
        direction: 'OUTGOING',
        status: 'SENT',
      },
    });

    // 3. Enqueue sending the actual message to Meta using SendDmProducer.
    // The pre-created row is NOT provider-accepted yet: the processor updates
    // it to the real outcome (SENT with the provider id, or FAILED) instead
    // of writing a second row, so analytics never count a phantom accept.
    await this.sendDmProducer.enqueueSendDm({
      campaignId: 'manual', // Demarcates manual response
      instagramAccountId,
      recipientId,
      recipientUsername: 'user',
      replyMessage: text,
      existingMessageId: outgoingMsg.id,
    });

    return outgoingMsg;
  }

  /**
   * Per-account sync throttle: GET /instagram triggers a background sync on
   * every dashboard load, which would otherwise cost up to 4 Meta Graph calls
   * and 2 DB writes per account per page view. Attempts (not just successes)
   * are stamped so a provider outage cannot turn page loads into a retry
   * storm. In-memory is deliberate: worst case across instances/restarts is
   * one extra sync per TTL window, never a correctness change.
   */
  private static readonly SYNC_TTL_MS = 15 * 60 * 1000;
  private static readonly SYNC_CACHE_MAX = 1000;
  private readonly lastSyncAttempt = new Map<string, number>();

  async syncAccountStats(accountId: string, opts?: { force?: boolean }): Promise<void> {
    try {
      // Stamped synchronously BEFORE the first await, so overlapping reads of
      // the same account collapse onto one provider fan-out.
      const lastAttempt = this.lastSyncAttempt.get(accountId) || 0;
      if (!opts?.force && Date.now() - lastAttempt < InstagramService.SYNC_TTL_MS) return;
      this.lastSyncAttempt.set(accountId, Date.now());

      // Bound the cache: prune expired entries once the map grows past the cap
      // (worst case one pass every SYNC_CACHE_MAX new accounts; expired entries
      // are re-syncable state, so eviction only costs an early refresh).
      if (this.lastSyncAttempt.size > InstagramService.SYNC_CACHE_MAX) {
        const cutoff = Date.now() - InstagramService.SYNC_TTL_MS;
        for (const [id, ts] of this.lastSyncAttempt) {
          if (ts < cutoff) this.lastSyncAttempt.delete(id);
        }
      }

      const account = await this.prisma.instagramAccount.findUnique({
        where: { id: accountId },
      });
      if (!account || !account.isConnected) return;

      const accessToken = this.encryptionService.decrypt(account.accessToken);
      if (accessToken.startsWith('mock_')) return;

      let metricsData: any = null;

      // 1. Try graph.facebook.com
      try {
        const url = `https://graph.facebook.com/v20.0/${account.instagramId}`;
        const res = await axios.get(url, {
          params: {
            fields: 'followers_count,follows_count,media_count',
            access_token: accessToken,
          },
          timeout: 5000,
        });
        metricsData = res.data;
      } catch {
        // 2. Fallback to graph.instagram.com for direct Instagram tokens
        try {
          const res = await axios.get('https://graph.instagram.com/v20.0/me', {
            params: {
              fields: 'followers_count,follows_count,media_count',
              access_token: accessToken,
            },
            timeout: 5000,
          });
          metricsData = res.data;
        } catch {
          // ignore
        }
      }

      if (metricsData) {
        await this.prisma.instagramAccount.update({
          where: { id: account.id },
          data: {
            followersCount: metricsData.followers_count ?? account.followersCount,
            followingCount: metricsData.follows_count ?? account.followingCount,
            mediaCount: metricsData.media_count ?? account.mediaCount,
          },
        });
        this.logger.log(
          `Synced metrics for Instagram account ${account.username}: followers=${metricsData.followers_count}`,
        );
      }

      // Ensure webhook subscription is active
      try {
        await axios.post(
          `https://graph.instagram.com/v20.0/${account.instagramId}/subscribed_apps`,
          null,
          {
            params: {
              access_token: accessToken,
              subscribed_fields: 'comments,messages',
            },
            timeout: 5000,
          },
        );
      } catch {
        try {
          await axios.post(
            `https://graph.facebook.com/v20.0/${account.instagramId}/subscribed_apps`,
            null,
            {
              params: {
                access_token: accessToken,
                subscribed_fields: 'comments,messages',
              },
              timeout: 5000,
            },
          );
        } catch {
          // ignore
        }
      }
    } catch (e: any) {
      this.logger.warn(`Failed to sync Instagram account stats for ${accountId}: ${e.message}`);
    }
  }

  async fetchPostsLive(accountId: string): Promise<any[]> {
    const account = await this.prisma.instagramAccount.findUnique({
      where: { id: accountId },
    });
    if (!account || !account.isConnected) return [];

    const accessToken = this.encryptionService.decrypt(account.accessToken);

    if (accessToken.startsWith('mock_')) {
      const mockPosts = [
        {
          id: 'mock_p1',
          caption: 'Building a SaaS from scratch 🚀',
          mediaUrl: 'https://picsum.photos/seed/p1/400/400',
          permalink: '#',
          timestamp: new Date().toISOString(),
          likes: 342,
          comments: 18,
        },
        {
          id: 'mock_p2',
          caption: 'Instagram Graph API deep-dive 📨',
          mediaUrl: 'https://picsum.photos/seed/p2/400/400',
          permalink: '#',
          timestamp: new Date().toISOString(),
          likes: 198,
          comments: 9,
        },
      ];
      this.cacheService.set(account.instagramId, mockPosts);
      return mockPosts;
    }

    let rawData: any[] = [];

    // 1. Try graph.instagram.com/v20.0/me/media (direct Instagram Business Login token)
    try {
      const res = await axios.get('https://graph.instagram.com/v20.0/me/media', {
        params: {
          fields:
            'id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count',
          limit: 50,
          access_token: accessToken,
        },
        timeout: 8000,
      });
      if (res.data?.data) {
        rawData = res.data.data;
        this.logger.log(`Live fetched ${rawData.length} posts via graph.instagram.com/me/media`);
      }
    } catch (igErr: any) {
      this.logger.log(
        `graph.instagram.com/me/media skipped: ${igErr?.response?.data?.error?.message || igErr?.message}`,
      );
    }

    // 2. Try graph.facebook.com/v20.0/{account.instagramId}/media (Facebook Page linked token)
    if (rawData.length === 0) {
      try {
        const res = await axios.get(
          `https://graph.facebook.com/v20.0/${account.instagramId}/media`,
          {
            params: {
              fields:
                'id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count',
              limit: 50,
              access_token: accessToken,
            },
            timeout: 8000,
          },
        );
        if (res.data?.data) {
          rawData = res.data.data;
          this.logger.log(`Live fetched ${rawData.length} posts via graph.facebook.com`);
        }
      } catch (fbErr: any) {
        this.logger.warn(
          `graph.facebook.com media fetch skipped: ${fbErr?.response?.data?.error?.message || fbErr?.message}`,
        );
      }
    }

    // 3. Try graph.instagram.com/v20.0/{account.instagramId}/media
    if (rawData.length === 0) {
      try {
        const res = await axios.get(
          `https://graph.instagram.com/v20.0/${account.instagramId}/media`,
          {
            params: {
              fields:
                'id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count',
              limit: 50,
              access_token: accessToken,
            },
            timeout: 8000,
          },
        );
        if (res.data?.data) {
          rawData = res.data.data;
          this.logger.log(
            `Live fetched ${rawData.length} posts via graph.instagram.com/${account.instagramId}/media`,
          );
        }
      } catch {
        // ignore
      }
    }

    const posts = rawData.map((item) => ({
      id: item.id,
      caption: item.caption ?? '',
      mediaUrl: item.media_url ?? item.thumbnail_url ?? '',
      permalink: item.permalink,
      timestamp: item.timestamp,
      likes: item.like_count ?? 0,
      comments: item.comments_count ?? 0,
    }));

    if (posts.length > 0) {
      await this.cacheService.set(account.instagramId, posts);
    }

    return posts;
  }

  /**
   * Health Check & Diagnostic:
   * Verifies live webhook subscription status with Meta Graph API and
   * automatically re-subscribes if subscriptions lapsed.
   */
  async verifyAndRepairWebhookSubscription(
    accountId: string,
    userId: string,
  ): Promise<{
    status: 'HEALTHY' | 'REPAIRED' | 'ERROR';
    account: { id: string; username: string; instagramId: string };
    subscribedFields: string[];
    message: string;
  }> {
    const account = await this.prisma.instagramAccount.findFirst({
      where: { id: accountId, userId, deletedAt: null },
    });

    if (!account) {
      throw new NotFoundException('Instagram channel not found or access denied');
    }

    const token = this.encryptionService.decrypt(account.accessToken);
    if (!token || token.startsWith('mock_')) {
      return {
        status: 'HEALTHY',
        account: { id: account.id, username: account.username, instagramId: account.instagramId },
        subscribedFields: ['messages', 'comments'],
        message: 'Sandbox / Mock account active. Simulating healthy webhook delivery.',
      };
    }

    const targetSubscribedFields = 'comments,messages,messaging_postbacks';
    let activeFields: string[] = [];
    let repairNeeded = false;
    let endpointUsed = '';

    // Step 1: Check existing subscribed_apps
    const checkEndpoints = [
      `https://graph.instagram.com/v21.0/${account.instagramId}/subscribed_apps`,
      `https://graph.instagram.com/v21.0/me/subscribed_apps`,
      account.instagramPageId
        ? `https://graph.facebook.com/v21.0/${account.instagramPageId}/subscribed_apps`
        : null,
      `https://graph.facebook.com/v21.0/${account.instagramId}/subscribed_apps`,
      `https://graph.facebook.com/v21.0/me/subscribed_apps`,
    ].filter(Boolean) as string[];

    for (const url of checkEndpoints) {
      try {
        const res = await axios.get(url, {
          params: { access_token: token },
          timeout: 7000,
        });
        const data = res.data?.data;
        if (Array.isArray(data) && data.length > 0) {
          endpointUsed = url;
          activeFields = data[0]?.subscribed_fields || [];
          if (activeFields.length > 0) {
            break;
          }
        }
      } catch (err: any) {
        this.logger.warn(
          `GET ${url} check failed: ${err?.response?.data?.error?.message || err.message}`,
        );
      }
    }

    if (activeFields.length === 0) {
      repairNeeded = true;
    }

    // Step 2: If repair needed or fields missing, trigger subscription repair
    if (repairNeeded) {
      let repairSuccess = false;
      let lastErrMessage = '';

      const subscribeEndpoints = [
        {
          url: `https://graph.instagram.com/v21.0/${account.instagramId}/subscribed_apps`,
          fields: 'comments,messages',
        },
        {
          url: `https://graph.instagram.com/v21.0/me/subscribed_apps`,
          fields: 'comments,messages',
        },
        account.instagramPageId
          ? {
              url: `https://graph.facebook.com/v21.0/${account.instagramPageId}/subscribed_apps`,
              fields: 'messages,feed,messaging_postbacks,mention',
            }
          : null,
        {
          url: `https://graph.facebook.com/v21.0/${account.instagramId}/subscribed_apps`,
          fields: targetSubscribedFields,
        },
        {
          url: `https://graph.facebook.com/v21.0/me/subscribed_apps`,
          fields: targetSubscribedFields,
        },
      ].filter(Boolean) as { url: string; fields: string }[];

      for (const target of subscribeEndpoints) {
        try {
          await axios.post(target.url, null, {
            params: {
              access_token: token,
              subscribed_fields: target.fields,
            },
            timeout: 8000,
          });
          this.logger.log(`Repaired subscribed_apps via ${target.url} for @${account.username}`);
          repairSuccess = true;
          activeFields = target.fields.split(',');
          break;
        } catch (repairErr: any) {
          lastErrMessage =
            repairErr?.response?.data?.error?.message ||
            repairErr?.message ||
            'Meta subscription rejected';
          this.logger.warn(`POST ${target.url} repair failed: ${lastErrMessage}`);
        }
      }

      if (!repairSuccess) {
        return {
          status: 'ERROR',
          account: { id: account.id, username: account.username, instagramId: account.instagramId },
          subscribedFields: [],
          message: `Meta webhook subscription repair could not be completed: ${lastErrMessage}. Please re-link your Instagram account.`,
        };
      }

      return {
        status: 'REPAIRED',
        account: { id: account.id, username: account.username, instagramId: account.instagramId },
        subscribedFields: activeFields,
        message: 'Meta webhook subscription successfully repaired and verified.',
      };
    }

    return {
      status: 'HEALTHY',
      account: { id: account.id, username: account.username, instagramId: account.instagramId },
      subscribedFields: activeFields,
      message: 'Instagram channel and Meta webhooks are fully operational.',
    };
  }
}
