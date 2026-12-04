import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Post,
  UseGuards,
} from '@nestjs/common';
import { promises as fsp } from 'fs';
import * as path from 'path';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RequiresScopes } from '../auth/decorators/requires-scopes.decorator';

function igDir(): string {
  return path.join(process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads'), 'factory', 'ig');
}

let chain: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn);
  chain = next.catch(() => undefined);
  return next;
}

async function readArr(file: string): Promise<any[]> {
  try {
    const v = JSON.parse(await fsp.readFile(file, 'utf8'));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

const STATUSES = ['posted', 'failed', 'scheduled'];
const str = (v: unknown, max = 500) => (typeof v === 'string' ? v.slice(0, max) : undefined);

/**
 * Narrow write surface for the Instagram host agent. Scope factory:ig-results
 * can ONLY append to ig/results.json and move a "pending" queue.json entry to
 * scheduled/posted/failed. It cannot write any other factory file, and it
 * never edits or removes entries that are not pending.
 */
@Controller('factory/ig')
@UseGuards(JwtAuthGuard)
export class FactoryIgController {
  @Post('results')
  @RequiresScopes('factory:ig-results')
  @HttpCode(HttpStatus.OK)
  async addResult(@Body() body: any) {
    const job = str(body?.job, 120);
    const status = str(body?.status, 20);
    if (!job || !status || !STATUSES.includes(status)) {
      throw new BadRequestException('job and status (posted|failed|scheduled) required');
    }
    const entry: Record<string, unknown> = {
      job,
      status,
      url: str(body?.url),
      post_id: str(body?.post_id, 120),
      error: str(body?.error),
      at: str(body?.at, 40) || new Date().toISOString(),
    };
    return serial(async () => {
      await fsp.mkdir(igDir(), { recursive: true });
      const f = path.join(igDir(), 'results.json');
      const arr = await readArr(f);
      arr.push(entry);
      await fsp.writeFile(f, JSON.stringify(arr, null, 2));
      return { ok: true, count: arr.length };
    });
  }

  @Post('queue-status')
  @RequiresScopes('factory:ig-results')
  @HttpCode(HttpStatus.OK)
  async queueStatus(@Body() body: any) {
    const job = str(body?.job, 120);
    const status = str(body?.status, 20);
    if (!job || !status || !STATUSES.includes(status)) {
      throw new BadRequestException('job and status (posted|failed|scheduled) required');
    }
    return serial(async () => {
      const f = path.join(igDir(), 'queue.json');
      const arr = await readArr(f);
      const e = arr.find((x: any) => x?.job === job);
      if (!e) throw new NotFoundException('queue entry not found');
      if (e.status !== 'pending') {
        throw new BadRequestException('only pending entries can change');
      }
      e.status = status;
      await fsp.writeFile(f, JSON.stringify(arr, null, 2));
      return { ok: true, job, status };
    });
  }
}
