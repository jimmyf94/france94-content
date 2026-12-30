-- Track only automatic Drive imports. The trusted poller records an ID returned
-- by dispatch, never a guess based on a workflow name or the latest run.
alter table public.drive_inbox_poll
  add column ingest_run_id bigint check (ingest_run_id > 0),
  add column ingest_wait_since timestamptz,
  add column ingest_alerted_at timestamptz,
  add column ingest_notice_after timestamptz;
grant update (ingest_run_id) on public.drive_inbox_poll to service_role;

create function public.track_ingest_dispatch() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  -- A legacy poller that only writes the time must never reuse an old run ID.
  if new.ingest_run_id is not distinct from old.ingest_run_id then
    new.ingest_run_id := null;
  end if;
  if old.ingest_wait_since is null or exists (
    select from public.pipeline_settings
    where singleton and last_run_started_at >= old.ingest_wait_since
  ) then
    new.ingest_wait_since := new.dispatched_at;
    new.ingest_alerted_at := null;
    new.ingest_notice_after := null;
  end if;
  return new;
end $$;
revoke all on function public.track_ingest_dispatch() from public, anon, authenticated;
create trigger track_ingest_dispatch before update of dispatched_at on public.drive_inbox_poll
  for each row when (new.dispatched_at is distinct from old.dispatched_at)
  execute function public.track_ingest_dispatch();

-- This runs independently of the GitHub workers and uses the existing private
-- France94 Pushover sender. Opening the link never triggers an import by GET.
create function public.watch_ingest_dispatch() returns void
language plpgsql security invoker set search_path = '' as $$
declare
  waiting timestamptz;
  result integer;
begin
  select p.ingest_wait_since into waiting
    from public.drive_inbox_poll p join public.pipeline_settings s using(singleton)
    where p.singleton and s.auto_ingest_enabled
      and p.ingest_wait_since <= now() - interval '15 minutes'
      and (s.last_run_started_at is null or s.last_run_started_at < p.ingest_wait_since)
      and p.ingest_alerted_at is null
      and (p.ingest_notice_after is null or p.ingest_notice_after <= now())
    for update of p skip locked;
  if not found then return; end if;

  result := workout_push.send(jsonb_build_object(
    'title', 'France94 Studio · Import delayed',
    'message', 'The Drive import has not started after ' ||
      floor(extract(epoch from now()-waiting)/60)::int ||
      ' minutes. Open Studio and tap Process Drive inbox to retry manually.',
    'url', 'https://content.france94.fr/content/review/settings?ingest=manual',
    'url_title', 'Open manual ingest in Studio'
  ));
  update public.drive_inbox_poll set
    ingest_alerted_at = case when result=200 then now() end,
    ingest_notice_after = case when result=429 then now()+interval '1 day'
      when result is distinct from 200 then now()+interval '10 minutes' end
  where singleton and ingest_wait_since=waiting;
end $$;
revoke all on function public.watch_ingest_dispatch() from public, anon, authenticated, service_role;
-- The inbox is checked on minutes 00, 05, ... . Offset the alert check by one minute.
select cron.schedule('france94-ingest-watchdog', '1-59/5 * * * *',
  'select public.watch_ingest_dispatch()');
