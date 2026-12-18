#!/usr/bin/env node
/**
 * youtube-upload.mjs - put one video on YouTube through the YouTube Data API.
 *
 * No browser, no Studio, no cookies. One entry point: give it the file, the
 * title, the description, the privacy, the made-for-kids flag and the channel
 * (or the credential file), and it does the whole upload as a resumable
 * videos.insert and prints the video ID and the watch link.
 *
 *   node scripts/youtube-upload.mjs \
 *     --file /path/film.mp4 \
 *     --title "The title" \
 *     --description-file /path/desc.txt \
 *     --privacy unlisted \
 *     --made-for-kids false \
 *     --channel @mindledgerfacts \
 *     --credentials /path/youtube-oauth.json
 *
 * Credentials (either):
 *   --credentials <json>   {client_id, client_secret, refresh_token} or a
 *                          Google client_secret.json with "installed"/"web"
 *   or env YT_CLIENT_ID, YT_CLIENT_SECRET, YT_REFRESH_TOKEN
 *   (env YT_ACCESS_TOKEN short-circuits the refresh, for a token you already hold)
 *
 * Delete a video through the API (used to clean up a test upload):
 *   node scripts/youtube-upload.mjs --delete <videoId> --credentials <json>
 *
 * What it refuses to do, loudly:
 *   - file missing, empty or unreadable
 *   - credential missing or not authenticating
 *   - privacy not one of public / unlisted / private
 *   - made-for-kids not given explicitly as true or false
 *   - title over 100 characters, description over 5000
 *   - uploading to a channel other than the one asked for
 *   - finishing "successfully" with a privacy other than the one requested
 *
 * Exit codes: 0 ok, 2 auth, 3 usage/validation, 4 upload failed, 5 privacy mismatch.
 * One line is appended to the log per attempt (timestamp, file, title, video ID,
 * privacy actually returned by the API).
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/youtube/v3';
const UPLOAD_URL = 'https://www.googleapis.com/upload/youtube/v3/videos';
const ALLOWED_PRIVACY = ['public', 'unlisted', 'private'];
const CHUNK_SIZE = 8 * 1024 * 1024;
const MAX_RETRIES = 5;
const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const MAX_TITLE = 100;
const MAX_DESCRIPTION = 5000;

class UsageError extends Error {}
class AuthError extends Error {}
class UploadError extends Error {}

const started = Date.now();

function stamp() {
  const d = new Date();
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const p = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${sign}${p(off / 60)}:${p(off % 60)}`;
}

function oneLine(value) {
  return String(value ?? '').replace(/[\t\r\n]+/g, ' ').trim();
}

function logAttempt(logPath, record) {
  const fields = [
    stamp(),
    `result=${record.result}`,
    `mode=${record.mode}`,
    `file=${oneLine(record.file)}`,
    `title=${oneLine(record.title)}`,
    `privacy_requested=${record.privacyRequested ?? ''}`,
    `privacy_returned=${record.privacyReturned ?? ''}`,
    `video_id=${record.videoId ?? ''}`,
    `channel=${oneLine(record.channel ?? '')}`,
    `ms=${Date.now() - started}`,
    record.error ? `error=${oneLine(record.error)}` : null,
  ].filter(Boolean);
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, fields.join('\t') + '\n');
  } catch (err) {
    process.stderr.write(`WARN could not write log ${logPath}: ${err.message}\n`);
  }
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      out.help = true;
      continue;
    }
    if (!arg.startsWith('--')) throw new UsageError(`unexpected argument: ${arg}`);
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || (next.startsWith('--') && next.length > 2)) {
      out[key] = true;
    } else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

function readDescription(args) {
  if (typeof args['description-file'] === 'string') {
    const file = args['description-file'];
    if (!fs.existsSync(file)) throw new UsageError(`description file not found: ${file}`);
    return fs.readFileSync(file, 'utf8');
  }
  if (typeof args.description === 'string') return args.description;
  if (typeof args['description-file'] === 'string') return '';
  throw new UsageError('missing --description or --description-file');
}

function parseMadeForKids(raw) {
  if (raw === undefined) throw new UsageError('missing --made-for-kids (true or false); refusing to guess');
  const v = String(raw).toLowerCase();
  if (v === 'true') return true;
  if (v === 'false') return false;
  throw new UsageError(`--made-for-kids must be true or false, got "${raw}"`);
}

async function loadCredentials(args) {
  if (typeof args.credentials === 'string') {
    const file = args.credentials;
    if (!fs.existsSync(file)) throw new AuthError(`credential file not found: ${file}`);
    let raw;
    try {
      raw = JSON.parse(await fsp.readFile(file, 'utf8'));
    } catch (err) {
      throw new AuthError(`credential file is not valid JSON: ${err.message}`);
    }
    const inner = raw.installed || raw.web || raw;
    const clientId = inner.client_id;
    const clientSecret = inner.client_secret;
    const refreshToken = inner.refresh_token;
    if (!clientId || !clientSecret) throw new AuthError('credential file has no client_id/client_secret');
    if (!refreshToken) throw new AuthError('credential file has no refresh_token');
    return { clientId, clientSecret, refreshToken };
  }
  const clientId = process.env.YT_CLIENT_ID;
  const clientSecret = process.env.YT_CLIENT_SECRET;
  const refreshToken = process.env.YT_REFRESH_TOKEN;
  if (!clientId || !clientSecret || !refreshToken) {
    throw new AuthError(
      'no credential: pass --credentials <json> or set YT_CLIENT_ID, YT_CLIENT_SECRET and YT_REFRESH_TOKEN',
    );
  }
  return { clientId, clientSecret, refreshToken };
}

async function getAccessToken(args) {
  if (process.env.YT_ACCESS_TOKEN) return process.env.YT_ACCESS_TOKEN;
  const { clientId, clientSecret, refreshToken } = await loadCredentials(args);
  let res;
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }),
    });
  } catch (err) {
    throw new AuthError(`token endpoint unreachable: ${err.message}`);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new AuthError(
      `token request failed (HTTP ${res.status}): ${body.error || 'no error field'}${body.error_description ? ` - ${body.error_description}` : ''}`,
    );
  }
  return body.access_token;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry(url, options, label) {
  let lastError;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    if (attempt > 0) {
      const backoff = Math.min(16000, 1000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 400);
      await sleep(backoff);
    }
    let res;
    try {
      res = await fetch(url, options);
    } catch (err) {
      lastError = new Error(`${label}: network error: ${err.message}`);
      continue;
    }
    if (RETRY_STATUS.has(res.status) && attempt < MAX_RETRIES) {
      lastError = new Error(`${label}: HTTP ${res.status}`);
      continue;
    }
    return res;
  }
  throw new UploadError(`${lastError ? lastError.message : label} (gave up after ${MAX_RETRIES} retries)`);
}

async function apiJson(token, url, options = {}, label = 'api') {
  const res = await fetchWithRetry(
    url,
    { ...options, headers: { authorization: `Bearer ${token}`, ...(options.headers || {}) } },
    label,
  );
  const text = await res.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text };
    }
  }
  return { status: res.status, body, headers: res.headers };
}

function channelMatches(wanted, channel) {
  const w = String(wanted).toLowerCase();
  const id = String(channel.id || '').toLowerCase();
  const title = String(channel.snippet?.title || '').toLowerCase();
  const custom = String(channel.snippet?.customUrl || '').toLowerCase().replace(/^@/, '');
  const handle = w.replace(/^@/, '');
  return w === id || w === title || handle === custom || handle === id;
}

async function whoAmI(token, wanted) {
  const { status, body } = await apiJson(
    token,
    `${API}/channels?part=snippet,status&mine=true`,
    {},
    'channels.list',
  );
  if (status !== 200) {
    throw new AuthError(
      `channel lookup failed (HTTP ${status}): ${body?.error?.message || 'no message'}`,
    );
  }
  const channel = body?.items?.[0];
  if (!channel) throw new AuthError('the credential authenticates but owns no YouTube channel');
  if (wanted && !channelMatches(wanted, channel)) {
    throw new UsageError(
      `credential belongs to "${channel.snippet.title}" (${channel.id}), not "${wanted}"; refusing to upload to the wrong channel`,
    );
  }
  return channel;
}

async function resumableUpload({ token, file, size, meta }) {
  const startRes = await fetchWithRetry(
    `${UPLOAD_URL}?uploadType=resumable&part=snippet,status`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json; charset=UTF-8',
        'x-upload-content-length': String(size),
        'x-upload-content-type': 'video/mp4',
      },
      body: JSON.stringify(meta),
      redirect: 'manual',
    },
    'videos.insert (session start)',
  );
  if (startRes.status !== 200) {
    const text = await startRes.text();
    let detail = text;
    try {
      detail = JSON.parse(text)?.error?.message || text;
    } catch {
      /* keep raw */
    }
    throw new UploadError(`could not start the upload (HTTP ${startRes.status}): ${detail}`);
  }
  const sessionUrl = startRes.headers.get('location');
  if (!sessionUrl) throw new UploadError('upload session started but Google returned no upload URL');

  const handle = await fsp.open(file, 'r');
  let offset = 0;
  try {
    while (offset < size) {
      const length = Math.min(CHUNK_SIZE, size - offset);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      if (bytesRead !== length) {
        throw new UploadError(`short read at byte ${offset}: wanted ${length}, got ${bytesRead}`);
      }
      const end = offset + length - 1;
      const res = await fetchWithRetry(
        sessionUrl,
        {
          method: 'PUT',
          headers: {
            'content-type': 'video/mp4',
            'content-length': String(length),
            'content-range': `bytes ${offset}-${end}/${size}`,
          },
          body: buffer,
          redirect: 'manual',
        },
        `videos.insert (bytes ${offset}-${end})`,
      );
      if (res.status === 308) {
        const range = res.headers.get('range');
        offset = range ? Number(range.split('-')[1]) + 1 : offset + length;
        continue;
      }
      if (res.status === 200 || res.status === 201) {
        return await res.json();
      }
      const text = await res.text();
      let detail = text;
      try {
        detail = JSON.parse(text)?.error?.message || text;
      } catch {
        /* keep raw */
      }
      throw new UploadError(
        `upload rejected at byte ${offset} (HTTP ${res.status}): ${detail}. Nothing was published; a resumable session that never completes creates no video.`,
      );
    }
  } finally {
    await handle.close();
  }
  throw new UploadError('all bytes were sent but Google never returned a video object');
}

async function doUpload(args) {
  const file = args.file;
  if (typeof file !== 'string') throw new UsageError('missing --file');
  const resolved = path.resolve(file);
  if (!fs.existsSync(resolved)) throw new UsageError(`file not found: ${resolved}`);
  const stat = await fsp.stat(resolved);
  if (!stat.isFile()) throw new UsageError(`not a file: ${resolved}`);
  if (stat.size === 0) throw new UsageError(`file is empty: ${resolved}`);

  const title = typeof args.title === 'string' ? args.title.trim() : '';
  if (!title) throw new UsageError('missing --title');
  if (title.length > MAX_TITLE) throw new UsageError(`title is ${title.length} characters, max ${MAX_TITLE}`);

  const description = readDescription(args);
  if (description.length > MAX_DESCRIPTION) {
    throw new UsageError(`description is ${description.length} characters, max ${MAX_DESCRIPTION}`);
  }

  const privacy = String(args.privacy || '').toLowerCase();
  if (!privacy) throw new UsageError('missing --privacy (public, unlisted or private)');
  if (!ALLOWED_PRIVACY.includes(privacy)) {
    throw new UsageError(`--privacy must be one of ${ALLOWED_PRIVACY.join(', ')}, got "${args.privacy}"`);
  }

  const madeForKids = parseMadeForKids(args['made-for-kids']);
  const tags = typeof args.tags === 'string' && args.tags.trim()
    ? args.tags.split(',').map((t) => t.trim()).filter(Boolean)
    : undefined;
  const categoryId = String(args.category || '24');

  const token = await getAccessToken(args);
  const channel = await whoAmI(token, typeof args.channel === 'string' ? args.channel : undefined);

  const meta = {
    snippet: {
      title,
      description,
      categoryId,
      ...(tags ? { tags } : {}),
    },
    status: {
      privacyStatus: privacy,
      selfDeclaredMadeForKids: madeForKids,
    },
  };

  const video = await resumableUpload({ token, file: resolved, size: stat.size, meta });
  const videoId = video.id;
  const returned = video.status?.privacyStatus;
  if (!videoId) throw new UploadError('upload finished but Google returned no video ID');

  const check = await apiJson(
    token,
    `${API}/videos?part=status,snippet&id=${encodeURIComponent(videoId)}`,
    {},
    'videos.list (read back)',
  );
  const readBack = check.body?.items?.[0];

  const summary = {
    ok: returned === privacy,
    videoId,
    channelId: channel.id,
    channelTitle: channel.snippet.title,
    title: video.snippet?.title || title,
    privacyRequested: privacy,
    privacyReturned: returned,
    privacyOnReadBack: readBack?.status?.privacyStatus ?? null,
    uploadStatus: video.status?.uploadStatus ?? null,
    processingStatus: video.status?.processingStatus ?? readBack?.status?.processingStatus ?? null,
    watchUrl: `https://www.youtube.com/watch?v=${videoId}`,
    shortsUrl: `https://www.youtube.com/shorts/${videoId}`,
    file: resolved,
    bytes: stat.size,
    madeForKids,
  };

  if (returned !== privacy) {
    process.stderr.write(
      `ERROR privacy mismatch: asked for ${privacy}, API returned ${returned} for ${videoId}. Video exists as ${returned}; fix or delete it explicitly.\n`,
    );
  } else {
    process.stdout.write(`VIDEO_ID ${videoId}\n`);
    process.stdout.write(`WATCH ${summary.watchUrl}\n`);
    process.stdout.write(`PRIVACY ${returned} (requested ${privacy})\n`);
    process.stdout.write(`CHANNEL ${channel.snippet.title} (${channel.id})\n`);
  }
  return summary;
}

async function doDelete(args) {
  const videoId = typeof args.delete === 'string' ? args.delete.trim() : '';
  if (!videoId) throw new UsageError('--delete needs a video ID');
  const token = await getAccessToken(args);
  const del = await apiJson(
    token,
    `${API}/videos?id=${encodeURIComponent(videoId)}`,
    { method: 'DELETE' },
    'videos.delete',
  );
  if (![200, 204].includes(del.status)) {
    throw new UploadError(
      `delete failed (HTTP ${del.status}): ${del.body?.error?.message || 'no message'}`,
    );
  }
  // YouTube applies the delete asynchronously: the video can still be listed for
  // a few seconds after the 204. Poll before saying whether it is gone.
  let after = null;
  let stillThere = true;
  for (let attempt = 0; attempt < 7; attempt += 1) {
    if (attempt > 0) await sleep(5000);
    after = await apiJson(
      token,
      `${API}/videos?part=id,status&id=${encodeURIComponent(videoId)}`,
      {},
      'videos.list (after delete)',
    );
    stillThere = (after.body?.items || []).length > 0;
    if (!stillThere) break;
  }
  process.stdout.write(`DELETED ${videoId} (confirmed gone: ${stillThere ? 'no - still listed after 30s' : 'yes'})\n`);
  return {
    deleted: videoId,
    deleteHttp: del.status,
    stillListed: stillThere,
    readBackAfterDelete: after.body ?? null,
    at: stamp(),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(fs.readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0] + '*/\n');
    return 0;
  }
  const logPath = typeof args.log === 'string'
    ? path.resolve(args.log)
    : path.resolve(process.env.YT_UPLOAD_LOG || 'logs/youtube-upload.log');

  const mode = typeof args.delete === 'string' ? 'delete' : 'upload';
  try {
    if (mode === 'delete') {
      const receipt = await doDelete(args);
      logAttempt(logPath, {
        result: 'ok',
        mode,
        videoId: receipt.deleted,
        channel: '',
        file: '',
        title: '',
      });
      if (typeof args.receipt === 'string') {
        await fsp.mkdir(path.dirname(path.resolve(args.receipt)), { recursive: true });
        await fsp.writeFile(path.resolve(args.receipt), JSON.stringify(receipt, null, 2));
      }
      return 0;
    }

    const summary = await doUpload(args);
    logAttempt(logPath, {
      result: summary.ok ? 'ok' : 'privacy_mismatch',
      mode,
      file: summary.file,
      title: summary.title,
      privacyRequested: summary.privacyRequested,
      privacyReturned: summary.privacyReturned,
      videoId: summary.videoId,
      channel: `${summary.channelTitle} (${summary.channelId})`,
      error: summary.ok ? null : 'privacy mismatch',
    });
    if (typeof args.receipt === 'string') {
      await fsp.mkdir(path.dirname(path.resolve(args.receipt)), { recursive: true });
      await fsp.writeFile(path.resolve(args.receipt), JSON.stringify(summary, null, 2));
    }
    if (!summary.ok) return 5;
    return 0;
  } catch (err) {
    const kind = err instanceof AuthError ? 'auth' : err instanceof UsageError ? 'usage' : 'upload';
    const code = kind === 'auth' ? 2 : kind === 'usage' ? 3 : 4;
    process.stderr.write(`ERROR ${kind.toUpperCase()}: ${err.message}\n`);
    logAttempt(logPath, {
      result: 'failed',
      mode,
      file: typeof args.file === 'string' ? path.resolve(args.file) : '',
      title: typeof args.title === 'string' ? args.title : '',
      privacyRequested: args.privacy ?? '',
      videoId: '',
      channel: args.channel ?? '',
      error: `${kind}: ${err.message}`,
    });
    return code;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    process.stderr.write(`ERROR FATAL: ${err?.stack || err}\n`);
    process.exit(1);
  });
