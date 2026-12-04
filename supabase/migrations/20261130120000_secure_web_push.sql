-- Harden the owner Web Push worker and keep delivery state for each browser.
begin;

alter table public.devices add column id uuid not null default gen_random_uuid() unique;

-- Accept browser subscription JSON for the production push services used by
-- Chrome, Firefox, Safari and Edge. The worker also checks the URL before sending.
create function public.valid_web_push_subscription(p_token text) returns boolean
language plpgsql immutable set search_path = '' as $$
declare
  subscription jsonb;
  endpoint text;
begin
  if p_token is null or octet_length(p_token) > 4096 then return false; end if;
  subscription := p_token::jsonb;
  endpoint := subscription ->> 'endpoint';
  return coalesce(
    jsonb_typeof(subscription -> 'endpoint') = 'string'
    and endpoint collate "C" ~ '^[!-~]+$'
    and strpos(endpoint, chr(92)) = 0
    and endpoint ~ '^https://(fcm[.]googleapis[.]com|updates[.]push[.]services[.]mozilla[.]com|([a-z0-9-]+[.])+push[.]apple[.]com|([a-z0-9-]+[.])+notify[.]windows[.]com)/[^#]+$'
    and jsonb_typeof(subscription #> '{keys,p256dh}') = 'string'
    and (subscription #>> '{keys,p256dh}') ~ '^[A-Za-z0-9_-]{87}=?$'
    and jsonb_typeof(subscription #> '{keys,auth}') = 'string'
    and (subscription #>> '{keys,auth}') ~ '^[A-Za-z0-9_-]{22}(==)?$',
    false);
exception when data_exception then
  return false;
end $$;
revoke execute on function public.valid_web_push_subscription(text) from public, anon, authenticated;

create or replace function public.register_device(p_token text, p_platform text, p_sandbox boolean default false)
returns void language plpgsql security definer set search_path = '' as $$
declare
  account_id uuid := auth.uid();
begin
  if not exists (
    select 1 from public.shops s join auth.users u on u.id = s.owner_id
    where s.owner_id = account_id and not u.is_anonymous
  ) then
    raise exception 'Solo i titolari di un negozio possono attivare le notifiche.' using errcode = '42501';
  end if;
  if p_platform = 'web' and not public.valid_web_push_subscription(p_token) then
    raise exception 'Sottoscrizione Web Push non valida o servizio non supportato.' using errcode = '23514';
  end if;
  insert into public.devices (token, user_id, platform, sandbox)
  values (p_token, account_id, p_platform, p_sandbox)
  on conflict (token) do update
    set user_id = excluded.user_id, platform = excluded.platform, sandbox = excluded.sandbox,
        updated_at = statement_timestamp();
end $$;

alter table public.notifications add column web_push_prepared_at timestamptz;
-- Preserve the old worker's successful and exhausted deliveries when upgrading.
update public.notifications set web_push_prepared_at = statement_timestamp()
where sent_at is null and attempts >= 5;
create index notifications_web_push_due_idx on public.notifications (send_at, id)
  where sent_at is null and web_push_prepared_at is null
    and kind in ('new_booking', 'cancelled_by_customer', 'summary');

create table public.web_push_deliveries (
  id bigint generated always as identity primary key,
  notification_id bigint not null references public.notifications on delete cascade,
  -- Keep the outcome when the browser is removed. The subscription lives only in devices.
  device_id uuid not null,
  available_at timestamptz not null default statement_timestamp(),
  lease_id uuid,
  attempts integer not null default 0 check (attempts between 0 and 5),
  state text not null default 'pending' check (state in ('pending', 'sent', 'failed', 'skipped')),
  last_error text,
  unique (notification_id, device_id)
);
alter table public.web_push_deliveries enable row level security;
revoke all on public.web_push_deliveries from public, anon, authenticated;
create index web_push_deliveries_due_idx on public.web_push_deliveries (available_at, id) where state = 'pending';

-- Disable the legacy sender when this migration commits. Its RPC could claim the same
-- notification repeatedly and has no concept of an individual browser delivery.
drop function public.claim_due_notifications(integer);

create function public.claim_web_push_deliveries() returns table (
  delivery_id bigint, lease_id uuid, kind text, title text, body text, token text, ttl integer
)
language plpgsql security definer set search_path = '' as $$
declare
  claimed_at timestamptz := statement_timestamp();
begin
  -- Prepare each due notification once. Customer reminders are handled by the clients.
  with due as (
    select n.id from public.notifications n
    where n.sent_at is null and n.web_push_prepared_at is null
      and n.kind in ('new_booking', 'cancelled_by_customer', 'summary') and n.send_at <= claimed_at
    order by n.send_at, n.id limit 64 for update skip locked
  ), prepared as (
    update public.notifications n set web_push_prepared_at = claimed_at
    from due where n.id = due.id
    returning n.id, n.user_id, n.send_at
  )
  insert into public.web_push_deliveries (notification_id, device_id)
  select n.id, d.id
  from prepared n
  join public.devices d on d.user_id = n.user_id and d.platform = 'web'
  join public.shops s on s.owner_id = n.user_id
  join auth.users u on u.id = n.user_id and not u.is_anonymous
  where n.send_at > claimed_at - interval '12 hours' and public.valid_web_push_subscription(d.token);

  -- Mark expired leases, expired notifications and obsolete devices once they become due.
  with terminal as (
    select p.id, case
      when d.id is null or s.id is null then 'device_unavailable'
      when n.send_at <= claimed_at - interval '12 hours' then 'expired'
      else coalesce(p.last_error, 'attempts_exhausted')
    end as reason, case
      when d.id is null or s.id is null or n.send_at <= claimed_at - interval '12 hours' then 'skipped'
      else 'failed'
    end as final_state
    from public.web_push_deliveries p
    join public.notifications n on n.id = p.notification_id
    left join public.devices d on d.id = p.device_id and d.user_id = n.user_id and d.platform = 'web'
    left join public.shops s on s.owner_id = n.user_id
    where p.state = 'pending' and p.available_at <= claimed_at
      and (d.id is null or s.id is null or p.attempts >= 5 or n.send_at <= claimed_at - interval '12 hours')
    order by p.available_at, p.id limit 64 for update of p skip locked
  )
  update public.web_push_deliveries p
    set state = terminal.final_state, lease_id = null, last_error = terminal.reason
  from terminal where p.id = terminal.id;

  -- The lease outlives the worker's timed HTTP requests. Only its holder can settle it.
  return query
  with eligible as (
    select p.id, n.kind, n.title, n.body, d.token, n.send_at
    from public.web_push_deliveries p
    join public.notifications n on n.id = p.notification_id
    join public.devices d on d.id = p.device_id and d.user_id = n.user_id and d.platform = 'web'
    join public.shops s on s.owner_id = n.user_id
    where p.state = 'pending' and p.available_at <= claimed_at and p.attempts < 5
      and n.send_at > claimed_at - interval '12 hours'
    order by p.available_at, p.id limit 16 for update of p skip locked
  )
  update public.web_push_deliveries p
    set lease_id = gen_random_uuid(), available_at = claimed_at + interval '2 minutes', attempts = p.attempts + 1
  from eligible e where p.id = e.id
  returning p.id, p.lease_id, e.kind, e.title, e.body, e.token,
    floor(extract(epoch from e.send_at + interval '12 hours' - claimed_at))::integer;
end $$;

create function public.finish_web_push_delivery(p_delivery_id bigint, p_lease_id uuid, p_result text, p_error text default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  delivery public.web_push_deliveries;
  finished_at timestamptz := statement_timestamp();
begin
  if p_result is null or p_result not in ('sent', 'gone', 'invalid', 'retry', 'failed') then
    raise exception 'Invalid Web Push delivery result' using errcode = '22023';
  end if;
  select p.* into delivery from public.web_push_deliveries p
  where p.id = p_delivery_id and p.lease_id = p_lease_id and p.available_at > finished_at and p.state = 'pending'
  for update;
  if not found then return false; end if;

  update public.web_push_deliveries
  set state = case
        when p_result = 'sent' then 'sent'
        when p_result in ('gone', 'invalid') then 'skipped'
        when p_result = 'retry' and delivery.attempts < 5 then 'pending'
        else 'failed' end,
      available_at = finished_at + make_interval(secs => 30 * (1 << delivery.attempts)),
      last_error = case when p_result <> 'sent' then coalesce(left(p_error, 48), p_result) end,
      lease_id = null
  where id = delivery.id;

  if p_result in ('gone', 'invalid') then
    delete from public.devices d using public.notifications n
    where n.id = delivery.notification_id and d.id = delivery.device_id
      and d.user_id = n.user_id and d.platform = 'web'
      and d.updated_at <= delivery.available_at - interval '2 minutes';
  end if;
  return true;
end $$;

revoke execute on function public.claim_web_push_deliveries(), public.finish_web_push_delivery(bigint, uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.claim_web_push_deliveries(), public.finish_web_push_delivery(bigint, uuid, text, text)
  to service_role;

-- Replace the existing job under the same scheduler role. With no environment-specific
-- configuration in Vault, the job makes no requests.
select cron.schedule('send-push', '* * * * *', $$
  select net.http_post(
    url := rtrim(project.decrypted_secret, '/') || '/functions/v1/send-push',
    headers := jsonb_build_object('Authorization', 'Bearer ' || secret.decrypted_secret, 'Content-Type', 'application/json'),
    body := '{}'::jsonb,
    timeout_milliseconds := 40000
  )
  from vault.decrypted_secrets project, vault.decrypted_secrets secret
  where project.name = 'barberbook_project_url' and secret.name = 'barberbook_push_cron_secret'
    and length(secret.decrypted_secret) >= 32 and btrim(project.decrypted_secret) <> ''
    and (
      exists (select 1 from public.notifications n
        where n.sent_at is null and n.web_push_prepared_at is null and n.send_at <= now()
          and n.kind in ('new_booking', 'cancelled_by_customer', 'summary'))
      or exists (select 1 from public.web_push_deliveries p where p.state = 'pending' and p.available_at <= now())
    )
$$);

commit;
