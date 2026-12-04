import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RequiresScopes } from '../auth/decorators/requires-scopes.decorator';
import { GetApiKey } from '../auth/decorators/api-key.decorator';
import { GetUser } from '../auth/decorators/get-user.decorator';
import { ContentPublishService } from './content-publish.service';
import { CreatePublishDto, UpdateCaptionDto } from './dto/content-publish.dto';
import { GeneratePresignedUrlDto } from './dto/presigned-url.dto';

@Controller('content')
@UseGuards(JwtAuthGuard)
export class ContentController {
  constructor(
    private readonly contentPublishService: ContentPublishService,
    private readonly configService: ConfigService,
  ) {}

  // Personal Access Tokens are draft-only unless this deployment explicitly
  // enables privileged flows (owner-run connector/terminal publishing).
  private isKeyDraftOnly(apiKey?: { id: string }): boolean {
    if (!apiKey) return false;
    return this.configService.get<string>('PRIVILEGED_FLOWS_ENABLED') !== 'true';
  }

  @Post('presigned-url')
  @RequiresScopes('content:publish')
  @HttpCode(HttpStatus.OK)
  async getPresignedUploadUrl(
    @GetUser() user: { id: string },
    @Body() dto: GeneratePresignedUrlDto,
  ) {
    return this.contentPublishService.generatePresignedUploadUrl(user.id, dto);
  }

  @Post('publish')
  @RequiresScopes('content:publish')
  @HttpCode(HttpStatus.CREATED)
  async publishMedia(
    @GetUser() user: { id: string },
    @Body() dto: CreatePublishDto,
    @GetApiKey() apiKey?: { id: string },
  ) {
    return this.contentPublishService.publishMedia(user.id, dto, {
      draftOnly: this.isKeyDraftOnly(apiKey),
    });
  }

  // Local-storage fallback endpoints (used when STORAGE_ENDPOINT is unset):
  // PUT stores the media bytes on disk, GET serves them publicly so Meta can
  // fetch the media at publish time. See JwtAuthGuard for the public GET.
  @Put('upload/uploads/:userId/:file')
  @RequiresScopes('content:publish')
  @HttpCode(HttpStatus.OK)
  async uploadMedia(
    @GetUser() user: { id: string },
    @Param('userId') userId: string,
    @Param('file') file: string,
    @Req() req: any,
  ) {
    if (userId !== user.id) {
      throw new ForbiddenException('Upload path user does not match authenticated user');
    }
    return this.contentPublishService.storeLocalUpload(userId, file, req);
  }

  @Get('media/uploads/:userId/:file')
  @RequiresScopes('read')
  async getMedia(
    @Param('userId') userId: string,
    @Param('file') file: string,
    @Res() res: any,
  ) {
    return this.contentPublishService.streamLocalMedia(userId, file, res);
  }

  @Get(':id/insights')
  @RequiresScopes('read')
  async getInsights(@GetUser() user: { id: string }, @Param('id') postId: string) {
    return this.contentPublishService.getInsights(user.id, postId);
  }

  @Get()
  @RequiresScopes('read')
  async listPublished(
    @GetUser() user: { id: string },
    @Query('accountId') accountId?: string,
    @GetApiKey() apiKey?: { instagramAccountIds: string[] },
  ) {
    return this.contentPublishService.listPublished(
      user.id,
      accountId,
      apiKey?.instagramAccountIds,
    );
  }

  @Patch(':id/caption')
  @RequiresScopes('content:publish')
  async updateCaption(
    @GetUser() user: { id: string },
    @Param('id') postId: string,
    @Body() dto: UpdateCaptionDto,
  ) {
    return this.contentPublishService.updateCaption(user.id, postId, dto.caption);
  }

  @Delete(':id')
  @RequiresScopes('content:publish')
  async cancelPost(@GetUser() user: { id: string }, @Param('id') postId: string) {
    return this.contentPublishService.cancelPost(user.id, postId);
  }
}
