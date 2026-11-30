-- Require a live session, recent owner sign-in and explicit consent for shop deletion.
-- Track the customer in derived notifications so account erasure covers that data too.
begin;

drop policy "delete own shop" on public.shops;

alter table public.notifications add column subject_customer_id uuid references auth.users on delete cascade;
create index notifications_subject_customer_idx on public.notifications (subject_customer_id)
  where subject_customer_id is not null;

update public.notifications n set subject_customer_id = b.customer_id
from public.bookings b where b.id = n.booking_id and b.customer_id is not null;

update public.notifications n set subject_customer_id = n.user_id
where n.subject_customer_id is null and n.kind in ('reminder', 'cancelled_by_shop');

update public.notifications n set subject_customer_id = r.account_id
from public.booking_requests r join auth.users u on u.id = r.account_id and u.is_anonymous
where n.subject_customer_id is null and r.id = n.booking_id;

-- Legacy messages with no surviving attribution can still mention a customer in the body.
-- Keep the notification event and remove the untraceable personal details.
update public.notifications set body = 'Apri BarberBook per consultare l’agenda.'
where subject_customer_id is null and kind in ('new_booking', 'cancelled_by_customer');

create or replace function public.queue_booking_notifications() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  b          public.bookings;
  shop       public.shops;
  staff_name text;
  what       text;
begin
  b := case when tg_op = 'INSERT' then new else old end;
  if tg_op = 'DELETE' then
    delete from public.notifications where booking_id = b.id and kind = 'reminder' and sent_at is null;
  end if;
  -- Past appointments (nightly cleanup) and owner walk-ins notify nobody.
  -- The shop is missing when the whole shop is being deleted.
  select * into shop from public.shops where id = b.shop_id;
  if b.customer_id is null or b.starts_at <= now() or shop.id is null
     or not exists (select 1 from auth.users u where u.id = b.customer_id) then
    return null;
  end if;
  select name into staff_name from public.staff where id = b.staff_id;
  what := b.service_name || coalesce(' con ' || staff_name, '') || ', ' || public.local_label(b.starts_at, shop.time_zone);

  if tg_op = 'INSERT' then
    if b.starts_at - interval '1 hour' > now() then
      insert into public.notifications (user_id, subject_customer_id, booking_id, kind, title, body, send_at)
      values (b.customer_id, b.customer_id, b.id, 'reminder', 'Tra un''ora da ' || shop.name, what, b.starts_at - interval '1 hour');
    end if;
    insert into public.notifications (user_id, subject_customer_id, booking_id, kind, title, body)
    values (shop.owner_id, b.customer_id, b.id, 'new_booking', 'Nuova prenotazione', b.customer_name || ' · ' || what);
  elsif auth.uid() = shop.owner_id then
    insert into public.notifications (user_id, subject_customer_id, booking_id, kind, title, body)
    values (b.customer_id, b.customer_id, b.id, 'cancelled_by_shop', 'Appuntamento annullato', shop.name || ' ha annullato: ' || what);
  elsif auth.uid() = b.customer_id then
    insert into public.notifications (user_id, subject_customer_id, booking_id, kind, title, body)
    values (shop.owner_id, b.customer_id, b.id, 'cancelled_by_customer', 'Prenotazione disdetta', b.customer_name || ' ha disdetto: ' || what);
  end if;
  return null;
end $$;


-- Only the Apple Edge Function uses this table. Its AES-GCM key lives in Edge Secrets.
create table public.apple_revocation_tokens (
  account_id uuid primary key references auth.users on delete cascade,
  version uuid not null,
  encrypted_token text not null,
  revoked_at timestamptz
);
alter table public.apple_revocation_tokens enable row level security;
revoke all on public.apple_revocation_tokens from public, anon, authenticated;
grant select, insert, update on public.apple_revocation_tokens to service_role;

create function public.check_account_deletion(p_account uuid, p_session uuid, p_with_shop boolean)
returns text language plpgsql volatile security definer set search_path = '' as $$
declare
  anonymous_account boolean;
  signed_in_at timestamptz;
begin
  -- Keep the identity and its dependent shop stable while a deletion is decided.
  select u.is_anonymous into anonymous_account from auth.users u where u.id = p_account for update;
  if not found then
    raise exception 'La sessione è scaduta. Accedi di nuovo.' using errcode = 'PT401';
  end if;
  select s.created_at into signed_in_at from auth.sessions s where s.id = p_session and s.user_id = p_account;
  if not found then
    raise exception 'La sessione è scaduta. Accedi di nuovo.' using errcode = 'PT401';
  end if;
  if p_with_shop is not true and exists (select 1 from public.shops s where s.owner_id = p_account) then
    raise exception 'Conferma esplicitamente l’eliminazione del negozio.' using errcode = '42501';
  end if;
  if anonymous_account is not true and (signed_in_at is null or signed_in_at < clock_timestamp() - interval '10 minutes') then
    raise exception 'Accedi di nuovo e conferma l’eliminazione.' using errcode = 'PT412';
  end if;
  if exists (select 1 from auth.identities i where i.user_id = p_account and i.provider = 'apple') then
    return 'apple';
  end if;
  return 'standard';
end $$;
revoke execute on function public.check_account_deletion(uuid, uuid, boolean) from public, anon, authenticated;

create function public.account_deletion_method(p_with_shop boolean)
returns text language sql volatile security definer set search_path = '' as $$
  select public.check_account_deletion(auth.uid(), nullif(auth.jwt() ->> 'session_id', '')::uuid, p_with_shop)
$$;
revoke execute on function public.account_deletion_method(boolean) from public, anon;
grant execute on function public.account_deletion_method(boolean) to authenticated;

create or replace function public.delete_me(p_with_shop boolean default false) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  -- A valid JWT may survive deletion for a short time, for example after a lost response.
  if auth.uid() is not null and not exists (select 1 from auth.users u where u.id = auth.uid()) then return; end if;
  if public.account_deletion_method(p_with_shop) = 'apple' then
    raise exception 'Serve revocare l’accesso con Apple prima di eliminare l’account.' using errcode = 'PT428';
  end if;
  delete from auth.users where id = auth.uid();
end $$;

-- PostgREST callers cannot assert that they revoked Apple credentials. Only the service
-- can record revocation and finalize, with the same account, session and consent again.
create function public.finish_apple_account_deletion(
  p_account uuid, p_session uuid, p_with_shop boolean, p_version uuid
) returns void language plpgsql volatile security definer set search_path = '' as $$
begin
  if public.check_account_deletion(p_account, p_session, p_with_shop) <> 'apple' then
    raise exception 'L’account non è associato ad Apple.' using errcode = '42501';
  end if;
  perform 1 from public.apple_revocation_tokens
  where account_id = p_account and version = p_version and revoked_at is not null
  for update;
  if not found then
    raise exception 'La revoca Apple non risulta completata.' using errcode = 'PT428';
  end if;
  delete from auth.users where id = p_account;
end $$;
revoke execute on function public.finish_apple_account_deletion(uuid, uuid, boolean, uuid)
  from public, anon, authenticated;
grant execute on function public.finish_apple_account_deletion(uuid, uuid, boolean, uuid) to service_role;

commit;
