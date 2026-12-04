import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUrl,
  Min,
  ValidateIf,
} from 'class-validator';

export enum PublishMediaTypeDto {
  IMAGE = 'IMAGE',
  REEL = 'REEL',
  VIDEO = 'VIDEO',
  CAROUSEL = 'CAROUSEL',
}

export class CreatePublishDto {
  @IsString()
  @IsNotEmpty({ message: 'instagramAccountId is required' })
  instagramAccountId!: string;

  // A carousel carries its items in mediaUrls instead, so mediaUrl is optional there.
  @ValidateIf((o) => o.mediaType !== PublishMediaTypeDto.CAROUSEL || o.mediaUrl !== undefined)
  @IsString()
  @IsNotEmpty({ message: 'mediaUrl is required' })
  @IsUrl({}, { message: 'mediaUrl must be a valid HTTPS URL' })
  mediaUrl!: string;

  /** Carousel items, in order (mediaType CAROUSEL only): 2 to 10 public HTTPS image or video URLs. */
  @ValidateIf((o) => o.mediaType === PublishMediaTypeDto.CAROUSEL)
  @IsArray()
  @ArrayMinSize(2, { message: 'A carousel needs at least 2 items' })
  @ArrayMaxSize(10, { message: 'A carousel allows at most 10 items' })
  @IsUrl({}, { each: true, message: 'Each carousel item must be a valid HTTPS URL' })
  mediaUrls?: string[];

  @IsOptional()
  @IsString()
  caption?: string;

  @IsOptional()
  @IsEnum(PublishMediaTypeDto)
  mediaType?: PublishMediaTypeDto;

  @IsOptional()
  @IsString()
  scheduledAt?: string;

  /** Dry run: validate and return the publish plan without writing or calling Meta. */
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;

  /** Idempotency key: retrying a publish with the same key returns the original record. */
  @IsOptional()
  @IsString()
  clientRequestId?: string;
}

export enum AdObjectiveDto {
  OUTCOME_ENGAGEMENT = 'OUTCOME_ENGAGEMENT',
  OUTCOME_MESSAGES = 'OUTCOME_MESSAGES',
  OUTCOME_TRAFFIC = 'OUTCOME_TRAFFIC',
}

export class CreateAdCampaignDto {
  @IsString()
  @IsNotEmpty({ message: 'instagramAccountId is required' })
  instagramAccountId!: string;

  /** Idempotency key: retrying a create with the same key returns the original record. */
  @IsOptional()
  @IsString()
  clientRequestId?: string;

  @IsString()
  @IsNotEmpty({ message: 'Campaign name is required' })
  name!: string;

  @IsOptional()
  @IsEnum(AdObjectiveDto)
  objective?: AdObjectiveDto;

  @IsOptional()
  @Min(10000, { message: 'Daily budget must be at least ₹100 (10,000 paise)' })
  dailyBudgetPaise?: number;

  @IsOptional()
  @IsString()
  mediaId?: string;
}

export class UpdateCaptionDto {
  @IsString()
  @IsNotEmpty({ message: 'caption is required' })
  caption!: string;
}
