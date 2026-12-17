-- Service-only metadata. A claim locks this render against worker refreshes
-- and concurrent reviews. After submission, only a confirmed outcome unlocks it.
alter table public.strava_story_drafts
  add column ig_publish_token uuid,
  add column ig_started_at timestamptz,
  add column ig_approved_by uuid,
  add column ig_username text,
  add column ig_account_id text,
  add column ig_container_id text,
  add column ig_submit_at timestamptz,
  add column ig_media_id text,
  add column ig_published_at timestamptz,
  add column ig_tag_failed boolean,
  add constraint story_submission_has_container check (
    ig_submit_at is null or (ig_container_id is not null and ig_publish_token is not null)
  ),
  add constraint story_published_is_shared check (
    ig_published_at is null or (status='shared' and ig_submit_at is not null)
  );
