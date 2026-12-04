import {
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Put,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { createReadStream, createWriteStream } from 'fs';
import { promises as fsp } from 'fs';
import * as path from 'path';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RequiresScopes } from '../auth/decorators/requires-scopes.decorator';

function factoryRoot(): string {
  return path.join(
    process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads'),
    'factory',
  );
}

/**
 * Sanitizes a client-supplied relative path segment by segment. Every dot-led
 * segment (including '..') is rejected, so the result can never escape the
 * factory root.
 */
function safeRel(p: string): string {
  const parts = String(p || '')
    .split('/')
    .filter(Boolean)
    .map((s) => s.replace(/[^a-zA-Z0-9._-]/g, '_'));
  if (!parts.length || parts.some((s) => s.startsWith('.'))) {
    throw new BadRequestException('Invalid factory file path');
  }
  return parts.join('/');
}

/**
 * Video Factory file dropbox: the faceless pipeline agent PUTs job artifacts
 * (spec.json, voiceover, finished mp4s) here with its factory:write key, and
 * the lab sync / Hermes pipeline reads them with factory:read or straight
 * from the uploads volume. Paths mirror the factory repo layout, e.g.
 * PUT /factory/files/jobs/ml-0042/spec.json.
 */
@Controller('factory')
@UseGuards(JwtAuthGuard)
export class FactoryFilesController {
  @Put('files/*')
  @RequiresScopes('factory:write')
  @HttpCode(HttpStatus.OK)
  async putFile(@Req() req: any) {
    const rel = safeRel(req.params?.[0]);
    const filePath = path.join(factoryRoot(), rel);
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
    await new Promise<void>((resolve, reject) => {
      const out = createWriteStream(filePath);
      out.on('error', reject);
      out.on('finish', () => resolve());
      req.on?.('error', reject);
      req.pipe(out);
    });
    const stat = await fsp.stat(filePath);
    return { path: rel, size: stat.size, savedAt: new Date().toISOString() };
  }

  @Get('files')
  @RequiresScopes('factory:read')
  async listFiles() {
    const root = factoryRoot();
    const out: { path: string; size: number; mtime: string }[] = [];
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 6 || out.length >= 500) return;
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          await walk(full, depth + 1);
        } else if (e.isFile()) {
          const stat = await fsp.stat(full);
          out.push({
            path: path.relative(root, full),
            size: stat.size,
            mtime: stat.mtime.toISOString(),
          });
        }
      }
    };
    await walk(root, 0);
    return { files: out };
  }

  @Get('files/*')
  @RequiresScopes('factory:read')
  async getFile(@Req() req: any, @Res() res: any) {
    const rel = safeRel(req.params?.[0]);
    const filePath = path.join(factoryRoot(), rel);
    let stat;
    try {
      stat = await fsp.stat(filePath);
      if (!stat.isFile()) throw new Error('not a file');
    } catch {
      throw new NotFoundException('Factory file not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    const mime =
      ext === '.mp4'
        ? 'video/mp4'
        : ext === '.mov'
          ? 'video/quicktime'
          : ext === '.json'
            ? 'application/json'
            : ext === '.png'
              ? 'image/png'
              : ext === '.webp'
                ? 'image/webp'
                : ext === '.jpg' || ext === '.jpeg'
                  ? 'image/jpeg'
                  : ext === '.mp3'
                    ? 'audio/mpeg'
                    : ext === '.wav'
                      ? 'audio/wav'
                      : 'application/octet-stream';
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Length', stat.size);
    createReadStream(filePath).pipe(res);
  }
}
