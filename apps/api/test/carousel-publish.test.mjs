// Unit test: carousel publishing (child containers, parent container, validation).
// No database or network: prisma and the Graph API client are in-memory fakes.
// Requires the api to be built (dist/).
import assert from 'node:assert/strict';

const { ContentPublishService } = await import('../dist/instagram/content-publish.service.js');

let pass = 0;
const ok = (cond, m) => { assert.ok(cond, m); pass++; console.log('  PASS', m); };

const account = { id: 'acc1', userId: 'u1', instagramId: 'ig1', username: 'one', accessToken: 'x', isConnected: true, deletedAt: null };
const rows = [];
const prisma = {
  instagramAccount: { findFirst: async () => account },
  postPublish: {
    findFirst: async () => null,
    create: async ({ data }) => { const r = { id: `p${rows.length + 1}`, ...data }; rows.push(r); return r; },
    update: async ({ where, data }) => Object.assign(rows.find((r) => r.id === where.id), data),
  },
};
const encryption = { decrypt: () => 'token' };
const calls = [];
let n = 0;
const http = {
  post: async (url, body) => { calls.push({ url, body }); return { data: { id: `c${++n}` } }; },
  get: async (url) => ({ data: { status_code: 'FINISHED', id: 'm1', permalink: 'https://instagram.com/p/x' } }),
};
const svc = new ContentPublishService(prisma, encryption, http, undefined);

// [1] image + video carousel: 2 children, then parent with ordered children, then publish
const post = await svc.publishMedia('u1', {
  instagramAccountId: 'acc1',
  mediaType: 'CAROUSEL',
  mediaUrls: ['https://cdn.example.com/a.jpg', 'https://cdn.example.com/b.mp4', 'https://cdn.example.com/c.png'],
  caption: 'hello',
}, { pollIntervalMs: 0 });
ok(post.status === 'PUBLISHED', 'carousel ends PUBLISHED');
const media = calls.filter((c) => c.url.endsWith('/ig1/media'));
ok(media.length === 4, 'three child containers plus one parent container');
ok(media[0].body.is_carousel_item === true && media[0].body.image_url.endsWith('a.jpg'), 'image child is a carousel item with image_url');
ok(media[1].body.media_type === 'VIDEO' && media[1].body.video_url.endsWith('b.mp4'), 'video child uses VIDEO and video_url');
ok(media[3].body.media_type === 'CAROUSEL' && media[3].body.children === 'c1,c2,c3' && media[3].body.caption === 'hello', 'parent container lists children in order with caption');
const pub = calls.filter((c) => c.url.endsWith('/ig1/media_publish'));
ok(pub.length === 1 && pub[0].body.creation_id === 'c4', 'media_publish uses the parent container');
ok(JSON.parse(rows[0].mediaUrl).length === 3, 'items stored as a JSON list in mediaUrl');

// [2] validation: too few, too many, insecure, private host
for (const [label, urls, re] of [
  ['one item', ['https://cdn.example.com/a.jpg'], /between 2 and 10/],
  ['eleven items', Array.from({ length: 11 }, (_, i) => `https://cdn.example.com/${i}.jpg`), /between 2 and 10/],
  ['http item', ['https://cdn.example.com/a.jpg', 'http://cdn.example.com/b.jpg'], /https/],
  ['ip host', ['https://cdn.example.com/a.jpg', 'https://10.0.0.1/b.jpg'], /public hostname/],
]) {
  await assert.rejects(svc.publishMedia('u1', { instagramAccountId: 'acc1', mediaType: 'CAROUSEL', mediaUrls: urls }, { pollIntervalMs: 0 }), re);
  ok(true, `rejects ${label}`);
}

// [3] dry run returns the plan without calling Meta
calls.length = 0;
const dry = await svc.publishMedia('u1', { instagramAccountId: 'acc1', mediaType: 'CAROUSEL', mediaUrls: ['https://cdn.example.com/a.jpg', 'https://cdn.example.com/b.jpg'], dryRun: true });
ok(dry.dryRun === true && dry.wouldPublish.mediaUrls.length === 2 && calls.length === 0, 'dry run lists items and makes no Graph calls');

// [4] single image publish is unchanged
calls.length = 0;
const img = await svc.publishMedia('u1', { instagramAccountId: 'acc1', mediaType: 'IMAGE', mediaUrl: 'https://cdn.example.com/x.jpg' }, { pollIntervalMs: 0 });
ok(img.status === 'PUBLISHED' && calls[0].body.image_url.endsWith('x.jpg') && !calls[0].body.is_carousel_item, 'single image flow unchanged');

// [5] host choice: Page-linked (or unknown) accounts use graph.facebook.com; direct Instagram Login accounts (instagramPageId null) use graph.instagram.com
ok(calls.every((c) => c.url.startsWith('https://graph.facebook.com/')), 'page-linked/legacy account publishes on graph.facebook.com');
account.instagramPageId = null;
calls.length = 0;
const ig = await svc.publishMedia('u1', { instagramAccountId: 'acc1', mediaType: 'CAROUSEL', mediaUrls: ['https://cdn.example.com/a.jpg', 'https://cdn.example.com/b.jpg'] }, { pollIntervalMs: 0 });
ok(ig.status === 'PUBLISHED' && calls.length >= 4 && calls.every((c) => c.url.startsWith('https://graph.instagram.com/')), 'Instagram Login account (no page) publishes on graph.instagram.com');
account.instagramPageId = 'page1';
calls.length = 0;
await svc.publishMedia('u1', { instagramAccountId: 'acc1', mediaType: 'IMAGE', mediaUrl: 'https://cdn.example.com/y.jpg' }, { pollIntervalMs: 0 });
ok(calls.every((c) => c.url.startsWith('https://graph.facebook.com/')), 'account with a page id stays on graph.facebook.com');

console.log(`carousel-publish: ${pass} checks passed`);
