-- Requires pg_cron and pg_net. Only the server can redeem a poll ticket.
create table public.drive_inbox_poll (
  singleton boolean primary key default true check (singleton),
  ticket_hash text,
  issued_at timestamptz not null,
  request_id bigint not null,
  dispatched_at timestamptz,
  alerted_at timestamptz
);
alter table public.drive_inbox_poll enable row level security;
revoke all on public.drive_inbox_poll from public, anon, authenticated, service_role;
grant select, update (ticket_hash, dispatched_at, alerted_at) on public.drive_inbox_poll to service_role;

-- A single transaction commits the HTTP request and the corresponding ticket.
-- pg_net starts the request after commit. No permanent credentials leave the DB.
select cron.schedule('france94-drive-inbox', '*/5 * * * *', $job$
  with ticket as materialized (
    select gen_random_uuid()::text as token
    from public.pipeline_settings where singleton and auto_ingest_enabled
  )
  insert into public.drive_inbox_poll (ticket_hash, issued_at, request_id)
  select encode(sha256(convert_to(token, 'UTF8')), 'hex'), now(),
    net.http_post(
      url := 'https://content.france94.fr/api/cron/drive-inbox',
      headers := jsonb_build_object('Content-Type', 'application/json', 'X-Inbox-Ticket', token),
      body := '{}'::jsonb,
      timeout_milliseconds := 55000
    )
  from ticket
  on conflict (singleton) do update set
    ticket_hash = excluded.ticket_hash, issued_at = excluded.issued_at, request_id = excluded.request_id;
$job$);
