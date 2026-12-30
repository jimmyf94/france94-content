-- Run only against an empty, disposable PG17 cluster as its owner:
-- createdb ingest_watchdog_test && psql -X -d ingest_watchdog_test -f supabase/tests/ingest_watchdog.sql
\set ON_ERROR_STOP on
begin;
do $$ begin
  if current_database() <> 'ingest_watchdog_test' or to_regclass('public.drive_inbox_poll') is not null then
    raise exception 'Requires a disposable, empty ingest_watchdog_test database';
  end if;
end $$;
set local plpgsql.check_asserts = on;
create role anon;
create role authenticated;
create role service_role bypassrls;
create table public.drive_inbox_poll (singleton boolean primary key, dispatched_at timestamptz);
create table public.pipeline_settings (
  singleton boolean primary key, auto_ingest_enabled boolean, last_run_started_at timestamptz, last_run_status text
);
insert into public.drive_inbox_poll values (true,null);
insert into public.pipeline_settings values (true,true,now()-interval '2 hours','ok');
create schema cron;
create function cron.schedule(text,text,text) returns bigint language sql as $$ select 1::bigint $$;
create schema workout_push;
create table workout_push.attempts (payload jsonb);
set local fixture.push_status = '200';
create function workout_push.send(jsonb) returns integer language plpgsql as $$
begin
  insert into workout_push.attempts values ($1);
  return current_setting('fixture.push_status')::integer;
end $$;
\ir ../migrations/20261230190500_ingest_watchdog.sql

savepoint guards;
do $$ begin
  assert not has_function_privilege('anon','public.watch_ingest_dispatch()','execute');
  assert not has_function_privilege('authenticated','public.watch_ingest_dispatch()','execute');
  update public.drive_inbox_poll set dispatched_at=now()-interval '14 minutes 59 seconds';
  perform public.watch_ingest_dispatch();
  assert not exists (select from workout_push.attempts), 'too early to alert';
  update public.drive_inbox_poll set ingest_wait_since=now()-interval '15 minutes';
  perform public.watch_ingest_dispatch();
  assert (select count(*)=1 from workout_push.attempts), 'alert at 15 minutes';
end $$;
rollback to guards;

do $$ begin
  update public.drive_inbox_poll set dispatched_at=now()-interval '30 minutes';
  update public.pipeline_settings set auto_ingest_enabled=false;
  perform public.watch_ingest_dispatch();
  assert not exists (select from workout_push.attempts), 'disabled automation must stay quiet';
end $$;
rollback to guards;

do $$ begin
  update public.drive_inbox_poll set dispatched_at=now()-interval '30 minutes';
  update public.pipeline_settings set last_run_started_at=now()-interval '29 minutes',last_run_status='running';
  perform public.watch_ingest_dispatch();
  assert not exists (select from workout_push.attempts), 'an active worker is not stalled in the queue';
end $$;
rollback to guards;

-- A re-dispatch must neither restart the waiting clock nor erase an alert.
set local fixture.push_status = '503';
do $$ begin
  update public.drive_inbox_poll set dispatched_at=now()-interval '55 minutes';
  update public.drive_inbox_poll set dispatched_at=now()-interval '40 minutes';
  assert (select ingest_wait_since=now()-interval '55 minutes' from public.drive_inbox_poll);
  perform public.watch_ingest_dispatch();
  assert (select ingest_alerted_at is null and ingest_notice_after>now() from public.drive_inbox_poll);
  perform public.watch_ingest_dispatch();
  assert (select count(*)=1 from workout_push.attempts), 'a rejected push must respect the retry delay';
end $$;
set local fixture.push_status = '200';
do $$ begin
  update public.drive_inbox_poll set ingest_notice_after=now()-interval '1 second';
  perform public.watch_ingest_dispatch();
  assert (select ingest_alerted_at is not null from public.drive_inbox_poll);
  update public.drive_inbox_poll set dispatched_at=now()-interval '35 minutes';
  perform public.watch_ingest_dispatch();
  assert (select count(*)=2 from workout_push.attempts), 'one accepted push per incident';
  assert (select bool_and(payload->>'url' is not distinct from 'https://content.france94.fr/content/review/settings?ingest=manual')
          from workout_push.attempts), 'link to the manual Drive inbox action';

  update public.pipeline_settings set last_run_started_at=now()-interval '30 minutes',last_run_status='ok';
  update public.drive_inbox_poll set dispatched_at=now()-interval '20 minutes';
  assert (select ingest_wait_since=dispatched_at and ingest_alerted_at is null from public.drive_inbox_poll),
    'a worker started between dispatches, so the next wait is independent';
  perform public.watch_ingest_dispatch();
  assert (select count(*)=3 from workout_push.attempts), 'a later stalled import gets a fresh notification';
end $$;
rollback;
