# YouTube uploads through the Data API

`scripts/youtube-upload.mjs` puts one video on YouTube with the YouTube Data API. No browser, no Studio, no cookies. Node 18 or newer, no extra packages.

## Upload

```bash
node scripts/youtube-upload.mjs \
  --file /path/film.mp4 \
  --title "The title" \
  --description-file /path/desc.txt \
  --privacy unlisted \
  --made-for-kids false \
  --channel @mindledgerfacts \
  --credentials /path/youtube-oauth.json
```

On success it prints:

```
VIDEO_ID <id>
WATCH https://www.youtube.com/watch?v=<id>
PRIVACY unlisted (requested unlisted)
CHANNEL MindLedger Facts (UCZiN0BQX96ySBZL0wUEO9Vw)
```

`--description "text"` works instead of `--description-file`. Optional: `--tags "a,b"`, `--category 24` (default 24), `--log <path>`, `--receipt <path>` (writes the whole result as JSON).

## Credentials

Either `--credentials <json>` with `{client_id, client_secret, refresh_token}` (a Google `client_secret.json` with `installed`/`web` also works, if it carries a refresh token), or the env vars `YT_CLIENT_ID`, `YT_CLIENT_SECRET`, `YT_REFRESH_TOKEN`. `YT_ACCESS_TOKEN` short-circuits the refresh when you already hold a token.

The refresh token comes from the OAuth consent for the channel's Google account. An OAuth app still in "Testing" publishing status gets refresh tokens that expire after 7 days, so a weekly re-consent is needed until the app is moved to "In production".

## Delete

Used to clean up a test upload:

```bash
node scripts/youtube-upload.mjs --delete <videoId> --credentials /path/youtube-oauth.json
```

Prints `DELETED <id> (confirmed gone: yes|no)` after reading the video back.

## What it refuses

- file missing, empty, or unreadable
- no credential, or a credential that does not authenticate
- `--privacy` anything other than `public`, `unlisted`, `private`
- `--made-for-kids` missing or not `true`/`false`
- title over 100 characters, description over 5000
- a credential that owns a different channel than `--channel`
- a finished upload whose returned privacy is not the one requested

Exit codes: `0` ok, `2` auth, `3` usage or validation, `4` upload failed, `5` privacy mismatch.

## Upload mechanics

Resumable `videos.insert`: it opens a session, then sends 8 MiB chunks with `Content-Range`, following `308 Resume Incomplete`. Transient failures (408, 429, 5xx, network errors) are retried up to 5 times with exponential backoff. A 4xx other than 429 stops immediately with Google's own message. A resumable session that never completes creates no video, so a failed upload leaves nothing half-published.

## Log

One tab-separated line per attempt, appended to `logs/youtube-upload.log` by default:

```
2026-12-18T10:03:03+05:30  result=ok  mode=upload  file=...  title=...  privacy_requested=unlisted  privacy_returned=unlisted  video_id=...  channel=MindLedger Facts (UC...)  ms=2190
```

`privacy_returned` is what the API actually reported, not what was asked for.
