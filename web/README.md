# FR94 post candidate review dashboard (v0.5)

Next.js App Router UI for reviewing `post_candidates` and previewing files copied into each candidate’s Google Drive review folder.

## Environment (single file)

All configuration lives in the **repository root** `.env` (see `.env.example`).

- Local: copy `.env.example` → `.env` and fill in values.
- **`next.config.ts` loads the repo-root `.env`** when you run the app from `web/`, so you do not need a second env file.
- **Vercel:** set the same variables in the project dashboard (Production + Preview). Use **Root Directory = `web`**. For Google OAuth, set `GOOGLE_OAUTH_CLIENT_SECRETS_JSON` to the full JSON from GCP (instead of committing `f94client.json`).
- **GitHub Actions (auto-ingest):** add the same keys as [repository secrets](https://docs.github.com/en/actions/security-for-github-actions/security-guides/using-secrets-in-github-actions) listed in `.github/workflows/auto-ingest.yml`.

When OAuth JSON lives at the repo root locally, `GOOGLE_OAUTH_CLIENT_SECRETS_PATH=f94client.json` is enough.

Apply Supabase migrations under `supabase/migrations/`, including:

- `20260517120000_post_candidates_review_audit.sql` — `reviewed_at`, `reviewed_by`
- `20260603120000_post_candidates_cover_thumbnail.sql` — `cover_thumbnail_url` (queue thumbnails)
- `20260604140000_content_assets_thumbnail.sql` — `thumbnail_path` / `thumbnail_status` + private `asset-thumbnails` bucket
- `20260513120000_pipeline_settings.sql` — auto-ingest toggle + last-run status

For **Regenerate Candidate** (v0.6), ensure `post_candidates` has regeneration columns (see SQL in prior README sections).

## How to run

From the repository root (after `npm install` at root so workspaces link):

```bash
npm run review:dev
```

Or from `web/`:

```bash
cd web && npm run dev
```

Default URL: [http://127.0.0.1:3040/content/review](http://127.0.0.1:3040/content/review)

## Deploy to Vercel (Hobby)

1. Import the GitHub repo in Vercel.
2. **Root Directory:** `web`
3. **Build command:** `npm run build` (default for Next.js)
4. **Environment variables:** copy from `.env.example` (same names as local). Required minimum: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `GOOGLE_REFRESH_TOKEN`, `GOOGLE_OAUTH_CLIENT_SECRETS_JSON`, `GEMINI_API_KEY`, and any vars your API routes use (Instagram, public media bucket, etc.).
5. Auth: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `ALLOWED_EMAILS` (Google OAuth via Supabase).

Heavy workers (auto-ingest pipeline, reel render, publishing prep) run **outside** Vercel — see auto-ingest below.

## Processing the Drive inbox

1. Set the inbox and destination IDs (`GOOGLE_DRIVE_FOLDER_ID` and `GOOGLE_DRIVE_PROCESSED_RAW_FOLDER_ID`) in the local environment, GitHub Actions secrets and Vercel. The Drive account needs permission to move files between them.
   Set `GH_DISPATCH_TOKEN` on Vercel with Actions write access to this repository. Set `GH_REPOSITORY` to `owner/repo` if Vercel Git metadata is unavailable. Deploy the Studio route and workflow before applying `supabase/migrations/20261216141500_drive_inbox_cron.sql` with pg_cron and pg_net enabled. Verify the production URL in the migration first.
2. Place photos, videos or audio directly in the inbox. Studio’s **Run ingest** button starts an immediate media-only run. With **Auto-ingest** enabled, Supabase Cron calls Studio every five minutes. Each POST uses a one-time ticket valid for 90 seconds. Studio checks Drive metadata and compares supported file IDs against the registry. One new asset starts the GitHub worker. Idle checks use no GitHub runner.
   The **Retry interval** applies to unfinished work when there are no new uploads. Batches that reached their time or pass limit resume on the next check. While idle, the check refreshes pipeline activity at most twice an hour without changing the last processing summary.
3. The worker analyzes new files, generates thumbnails and video clips, geocodes coordinates when available, and renames and moves the files. It converts HEIC/HEIF to JPEG as a verified Drive revision on the same ID. Files marked as duplicates remain in the inbox.
4. Check the last run summary in settings. Media runs are independent of the post review queue. Only a separate explicit request generates post suggestions. If overdue, inspect `france94-drive-inbox` in Supabase Cron. Join `public.drive_inbox_poll.request_id` to `net._http_response.id` for the latest HTTP result. A successful cron transaction only means the request was queued. Studio returns 200 for idle, 202 for dispatched, 401 for invalid tickets and 502 for check or dispatch errors. Turn off **Auto-ingest** to pause all scheduled requests.

To process media immediately using the root `.env`, run `npm run auto:ingest-tick`. This is a live run that can move and rename files. If Gemini rejects credentials or reaches its quota, the worker leaves the affected items queued. Resolve the provider error, then retry. Public Actions logs only show counts.

## Pushover import notifications

Apply `supabase/migrations/20261230190500_ingest_watchdog.sql` after the inbox migration and the training app’s private `workout_push.send(jsonb)` setup. The independent `france94-ingest-watchdog` cron checks every five minutes for an automatic import waiting at least 15 minutes. It sends one Pushover alert per delay, retrying failed deliveries. The link opens [manual ingest](https://content.france94.fr/content/review/settings?ingest=manual). Tap **Process Drive inbox** to request a media-only import. This uses the same GitHub queue. For a sustained outage, run the local importer above.

The Studio poller tracks the exact automatic run ID. It requests cancellation only for an unstarted, unassigned job, then waits for GitHub to confirm completion and checks for remaining work before retrying. Further recoveries are spaced at least an hour apart. It never cancels a manual job or guesses a run ID from the queue.

Register [France94 Studio in Pushover](https://pushover.net/apps/build). Set `PUSHOVER_APP_TOKEN` and `PUSHOVER_USER_KEY` in the repository's **Settings → Secrets and variables → Actions**. The root `.env` only configures local runs. Keep these values private.

To check delivery, open **Actions → auto-ingest → Run workflow** and enter `notification_test` in the stage field. This only sends a test notification. For a local test with Node 22.18+ run `node --env-file=.env --experimental-strip-types scripts/notify-ingest.ts test` from the repository root.

On iPhone, expand the notification and choose **Open in Google Drive** for a single file. Batches link to Processed, or to the inbox when no files moved. Open the message in Pushover for standard HTTPS links on the batch totals and individual titles. The notification lists media types, sizes, new and processed counts, and duplicates. Up to three items show the suggested title, activity, recommended format, duration, AI quality score out of 10 and town when available. These details may appear on the lock screen. Sharing permissions stay unchanged.

The worker only passes a boolean through Actions outputs. A temporary file on the same runner transfers the private message to the Pushover step and is removed when read. Empty checks and candidate-only runs stay silent. Import failures trigger an alert. If Drive checks fail, Studio requests an alert through Actions at most once per hour. If Studio or GitHub dispatch itself is down, check Supabase for the HTTP error. Delivery failures leave the ingestion result unchanged.

## Strava Stories

Open **Stories** in Studio or follow a private Pushover link. Review the crop and sound, then choose a publishing method.

- **Publish directly** shows the connected Instagram account. Confirm that specific preview to post it now with a native `@france94tri` tag. The [Instagram publishing API](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media) does not add link stickers or Story collaborators. If Instagram drops the tag, Studio reports the partial success and keeps the Story marked as posted.
- **Post with stickers** lets you share the file on iPhone or download it. In Instagram Stories, add the Mention sticker for `@france94tri` and the Link sticker for `https://france94.fr`. Copy buttons supply both values. **Mark as posted** only updates Studio. Sharing, downloading, dismissing and reopening never submit anything to Instagram.

Only an allowlisted owner with the `*` app role can submit a Story. Studio checks the server-side `INSTAGRAM_BUSINESS_ACCOUNT_ID` and `INSTAGRAM_GRAPH_ACCESS_TOKEN` before offering direct publishing and again at confirmation. A changed account or preview requires fresh review. The private file is signed for 15 minutes for Meta only after approval. Studio records the submission before contacting the publish endpoint and never retries it automatically. If a response is lost, use **Check status** to verify the existing container. Check the Instagram account before taking any manual action.

A deployment operator can check account access with a fresh single-use inbox ticket and the header `X-Inbox-Check: story-account`. This check only reads the profile and publishing permissions. It skips ingestion and dispatch. Regular scheduled checks omit this header and never contact Instagram.

**Story options.** Each workout has one draft. Studio renders the current Story and up to two eligible alternatives with the same overlay in private storage. Tap to play or expand an alternative. **Use Story** switches immediately to those rendered bytes and keeps the previous pick available while eligible. Only the primary Story sends an alert. The worker handles up to two alternatives per run for workouts in the past 48 hours. **Render missing previews** also works on older drafts. **Regenerate Story** rebuilds the selected Story and cycles through the beginning, middle and end of clips longer than 15 seconds. The selected preview is unavailable during regeneration. Posting always requires separate approval.

**Weekly Reels.** The fast grid takes priority when available before the challenge. Older weeks fall back to Classic. **Regenerate Reel** requests a new video cut, including for past weeks, with new source offsets and the same workout totals. Music selection belongs to a specific cut. Confirm the new edit and select music again before publishing.

Apply `20261220152000_story_options.sql` and `20261220153000_weekly_grid_remix.sql` after the Studio music migrations and the training app’s `20261220151500_training_week_grid.sql` before enabling the new controls. Both reuse the GitHub workers and the inbox poll.

The existing five-minute inbox poll checks for matches when no ingest dispatch is needed. It reads the Strava export registry for the configured Drive root. It skips uncertain dates, ineligible media, weekly exports and private workouts.

Apply `20261221190000_story_workout_timing.sql` after the Story options migration. Automatic drafts and Studio alternatives use the same matching rules.

- Prefer same-sport photos and videos captured during the workout or within 15 minutes either side. Keep other same-day, same-sport media as a last resort.
- Within that window, allow eligible travel, personal, recovery, route, other or unclassified media when this is the single closest workout. Skip ties and conflicting sport labels. Existing selections stay pinned while eligible. Library labels stay unchanged.
- Compare camera wall times with the workout’s local clock. For virtual rides, use Europe/Paris for offset-free photos because Strava can report the virtual course’s time zone. Compare timestamped files using UTC. All matches require the same capture day.

The 48-hour window applies to new matches and alerts. Existing drafts remain available while their source and overlay are eligible. Swimming and virtual rides use white overlays. Virtual ride artwork stays within the center 70% of the frame after trimming, leaving at least 162 px on each side of the stats grid. Outdoor cycling and running use Strava orange (#FC5200). When the desired color is missing, the worker recolors the artwork while preserving its transparency. No background fade is applied. It checks the Drive folder and file, center-crops to 1080 × 1920, and preserves up to the first 15 seconds of video with sound. Each workout gets one private draft. Changing overlay revisions refreshes an open recent draft without repeating a successful notification.

Apply `supabase/migrations/20261217090000_strava_story_drafts.sql`, `supabase/migrations/20261217093200_strava_story_orange.sql` and `supabase/migrations/20261217095000_strava_story_publish.sql` in order after the inbox migration and the training app's workout overlay tables. Deploy the Studio and `.github/workflows/strava-stories.yml` to the same branch. The workflow reuses the ingest Google, Supabase and Pushover secrets. It has no Instagram credentials. Turning off Auto-ingest pauses scheduled checks. To inspect pending work, query `select activity_date, discipline, media_type, status, attempts from public.strava_story_matches where due`. A manual run of **strava-stories** or `npm run prepare:stories` will render pending drafts and send real notifications. Failed runs retry with backoff. Media stays in the private `strava-stories` bucket and Studio issues ten-minute signed URLs.

## Access (Google sign-in)

Protected routes require a Supabase session from **Google OAuth**:

1. Supabase dashboard → Authentication → Providers → **Google** (Client ID + Secret from Google Cloud).
2. Google Cloud OAuth client → authorized redirect URI: `https://<project-ref>.supabase.co/auth/v1/callback`.
3. Supabase → Authentication → URL Configuration → add `http://localhost:3040/auth/callback` and your production `/auth/callback` URL.
4. Set `ALLOWED_EMAILS` (comma-separated) in `.env` — only those Google accounts can use the app.

Sign in at `/login`. Sign out from the review header (clears session).

## API routes

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/content-review/candidates` | List/filter candidates (Supabase). |
| PATCH | `/api/content-review/candidates/[id]` | Set `approved` / `rejected` / `needs_rewrite` + notes. |
| POST | `/api/content-review/candidates/[id]/regenerate` | Re-run planner LLM in place. |
| GET/PATCH | `/api/content-review/pipeline` | Auto-ingest toggle, threshold, last-run status. |
| GET | `/api/content-review/candidates/[id]/files` | List files in `review_drive_folder_id`. |
| GET | `/api/content-review/drive-file/[fileId]?candidateId=` | Stream file bytes after parent-folder check. |
| GET | `/api/content-review/drive-file/[fileId]/poster?candidateId=` | JPEG poster for a review-folder video file (viewport). |
| GET | `/api/content-review/candidates/[id]/cover-poster` | Queue cover JPEG for first video in folder (rate-limited; one job per candidate). |
| GET | `/api/content-assets/list` | Paginated processed assets with enriched thumb URLs. |
| GET | `/api/content-assets/[id]/preview` | Stream asset bytes from Drive (detail drawer). |
| GET | `/api/content-assets/[id]/poster` | JPEG poster for video assets (ffmpeg when Drive has no thumb). |
| GET | `/api/content-assets/[id]/thumbnail` | Stored JPEG from Supabase `asset-thumbnails` (canonical when `thumbnail_path` is set). |
| GET | `/api/content-assets/[id]/thumb` | Resized JPEG still for image assets (sharp when Drive has no thumb). |
| POST | `/api/auth/signout` | Clear Supabase session cookies. |

## Asset library thumbnails

- At **analyze** time, scripts upload a ~512px JPEG to the private `asset-thumbnails` bucket and set `content_assets.thumbnail_path`.
- Grid/table prefers `/api/content-assets/[id]/thumbnail`, then Drive `thumbnailLink`, then `/poster` (video) or `/thumb` (image) for assets not yet backfilled.
- Backfill existing processed assets from the repo root:

```bash
npm run backfill:thumbnails
```

Re-run until the script reports nothing to process; use `--retry-failed` to retry rows marked `thumbnail_status=failed`.

## Review viewport (candidates)

- **Videos** in the candidate viewport always embed the Google Drive preview iframe (`drive.google.com/file/d/.../preview`) so the first frame is visible without pressing play.
- **Images** use Drive thumb or the same-origin Drive proxy stream.
- Queue covers prefer stored asset thumbnails (via `source_drive_file_ids`), then Drive folder thumbs, then `/cover-poster`.

## Known limitations

- Drive thumbnail URLs may expire or return 403; images then retry via the proxy URL.
- Safari/mobile can be stricter about video ranges and codecs; Drive `webViewLink` remains the reliable fallback.
- Access is limited to emails in `ALLOWED_EMAILS`; API routes still use the service role for data (not per-user RLS).

## Weekly Reels

Studio checks the latest completed training week from Sunday at 19:10 Europe/Paris. The five-minute inbox poll gives imports and Stories priority. A delayed recap export or late footage can qualify until the following Sunday at 19:10. Turning off Auto-ingest pauses scheduled checks.

The worker uses only eligible original videos captured during that Monday–Sunday week. It skips photos, locked assets and footage with embedded Strava graphics. It cuts across distinct scenes, taking care to keep camera turns out of short excerpts. The worker prefers `_bilan_grid_motion_white.webm` for pre-challenge weeks and falls back to `_bilan_animation_white.webm`. The white overlay starts on the bass drop. The output is a vertical 1080 × 1920 MP4 at 30 fps. A late source can refresh an open draft without sending a duplicate review notification. Existing closed drafts retain their review checks.

The soundtrack is [Trap Electro Vibes by Alejandro Magaña](https://mixkit.co/free-stock-music/drum-and-bass/) under the [Mixkit Stock Music Free License](https://mixkit.co/license/modal/musicFree/). The camera audio is muted. The worker reads the private recording from `weekly_reel_music` in part order and verifies its SHA-256 checksum. The Drive backup is independent of the worker account. The cut points follow the measured beat and bass entry in that recording. To use different music, provision its bytes as base64 parts in the private table starting at part zero, update the checksum in `scripts/prepare-weekly-reels.ts` and recalibrate the timing in `scripts/lib/weekly-reel-plan.ts`. Keep the audio master out of the public repository.

Open **Weekly Reels** or the Pushover link to review the private MP4. Download or share the file and finish posting in Instagram yourself. Marking it shared only updates the review status. The worker has no Instagram credentials.

Apply `supabase/migrations/20261217151500_weekly_reels.sql`, `supabase/migrations/20261217161000_weekly_story_sequence.sql`, `supabase/migrations/20261217164000_weekly_video_cuts.sql` and `supabase/migrations/20261217171000_weekly_reel_music.sql` after the inbox, Story and workout week export tables. Deploy Studio and `.github/workflows/weekly-reels.yml` to the same branch. The workflow reuses the ingest Google, Supabase and Pushover secrets. To check for pending work, query `select week_start, status, attempts, notice_only from public.weekly_reel_queue`. Running `npm run prepare:weekly-reels` consumes a pending week and sends a real review notification. Retries reuse the existing draft and skip rendering when only notification delivery is pending.

## Studio music

Apply `supabase/migrations/20261217190000_studio_music.sql` after the weekly migrations. The private tables store provider IDs only. Favorites belong to the signed-in reviewer. A saved pick belongs to that reviewer, Reel and render attempt. A replacement cut starts without a pick.

* **Music** browses the connected account's [Instagram Audio API](https://developers.facebook.com/docs/instagram-platform/content-publishing/audio-api) trends, original sounds and keyword results. Use the existing Facebook Login or Unified Login credentials with `instagram_basic`, `instagram_content_publish` and a linked professional account. Availability can differ from Instagram's mobile catalogue.
* **Weekly Reels → Choose music → Match Reel** builds a style suggestion from the selected videos' activities and scene descriptions. Instagram keyword matches that also appear in trends are listed first. Epidemic Sound uses a longer description. Only fixed editorial phrases reach the providers. The app never sends footage for discovery.
* For Epidemic, set `EPIDEMIC_SOUND_API_KEY` on the web server and redeploy. The [Free plan](https://developers.epidemicsound.com/docs/plans/) is for development and testing only. Use a licensed production key for live use. Search and highlights use no credits. New stream requests use 100 credits on Free. Preview streams load only after a tap, with native HLS or hls.js. Epidemic selections are for auditioning and saving only. They are never downloaded, exported or published.
* Auditioning temporarily mutes the MP4. The weekly worker, timing, Pushover and default soundtrack remain independent. Download a silent MP4 to finish in the Instagram app, or select an Instagram track and use **Review for Instagram**. Only the owner can explicitly confirm a post to their connected account. Instagram chooses the excerpt. Review music rights separately for branded content and ads.
* The publish route makes a separate private, video-only copy, then attaches the approved Instagram audio ID. The original MP4 remains unchanged. A lost response after submission locks the draft to prevent duplicates. Check Instagram before reconciling an uncertain result. The scheduled worker never invokes this route.

Run the music tests from the project root using `TSX_TSCONFIG_PATH=web/tsconfig.json node --import tsx --test web/lib/music/*.test.ts`. The SQL regression in `supabase/tests/studio_music.sql` requires a disposable local database.
