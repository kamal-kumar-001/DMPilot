import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Put,
  UseGuards,
} from '@nestjs/common';
import { promises as fsp } from 'fs';
import * as path from 'path';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RequiresScopes } from '../auth/decorators/requires-scopes.decorator';

const STATE_FILE = path.join(
  process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads'),
  'factory-state.json',
);

/**
 * Video Factory state dropbox: the faceless pipeline agent PUTs its
 * outputs+analytics state.json here (factory:write), and the lab cron GETs
 * it (factory:read) to sync the Hermes dashboard. No human relay.
 */
@Controller('factory')
@UseGuards(JwtAuthGuard)
export class FactoryStateController {
  @Put('state')
  @RequiresScopes('factory:write')
  @HttpCode(HttpStatus.OK)
  async putState(@Body() body: any) {
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      !Array.isArray(body.channels) ||
      !Array.isArray(body.outputs)
    ) {
      throw new BadRequestException('state must be an object with channels[] and outputs[]');
    }
    const payload = { saved_at: new Date().toISOString(), state: body };
    await fsp.mkdir(path.dirname(STATE_FILE), { recursive: true });
    await fsp.writeFile(STATE_FILE, JSON.stringify(payload));
    return { savedAt: payload.saved_at, bytes: JSON.stringify(payload).length };
  }

  @Get('state')
  @RequiresScopes('factory:read')
  async getState() {
    try {
      return JSON.parse(await fsp.readFile(STATE_FILE, 'utf8'));
    } catch {
      throw new NotFoundException('No factory state uploaded yet');
    }
  }
}
