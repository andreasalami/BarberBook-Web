-- Serialize the quotas for every customer, including writes by older clients.
-- A booking request can be retried with the same ID even after a lost response.
begin;

create table public.booking_customer_locks (
  customer_id uuid primary key references auth.users on delete cascade
);
alter table public.booking_customer_locks enable row level security;
revoke all on public.booking_customer_locks from public, anon, authenticated;

create or replace function public.check_booking() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  tz          text;
  week        jsonb;
  hours       jsonb;
  local_start timestamp;
  local_end   timestamp;
  checked_at  timestamptz;
begin
  select s.time_zone, s.week into tz, week from public.shops s where s.id = new.shop_id;
  local_start := new.starts_at at time zone tz;
  local_end   := new.ends_at at time zone tz;
  if public.owns(new.shop_id) then
    new.customer_id := null; -- walk-in or phone booking: no customer account
  elsif coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false) = false then
    raise exception 'Gli account dei negozi non prenotano come clienti. Prenota dalla sezione Cliente.' using errcode = '23514';
  elsif new.customer_id is distinct from auth.uid() then -- booking for someone else, or passed off as a walk-in
    raise exception 'Operazione non permessa con questo account.' using errcode = '42501';
  else
    -- A write also forces a serialization error for stale higher-isolation snapshots.
    -- Under READ COMMITTED the following counts see the preceding booking commit.
    insert into public.booking_customer_locks (customer_id) values (new.customer_id)
    on conflict (customer_id) do update set customer_id = excluded.customer_id;
    checked_at := clock_timestamp();

    if exists (select 1 from public.blocked_customers where shop_id = new.shop_id and customer_id = new.customer_id) then
      raise exception 'Questo negozio non accetta più prenotazioni da questo telefono.' using errcode = '23514';
    end if;
    if (select count(*) from public.bookings
        where customer_id = new.customer_id and shop_id = new.shop_id and ends_at > checked_at) >= 4 then
      raise exception 'Hai già 4 prenotazioni in questo negozio. Disdicine una per prenotare ancora.' using errcode = '23514';
    end if;
    if (select count(*) from public.bookings
        where customer_id = new.customer_id and shop_id = new.shop_id
          and (starts_at at time zone tz)::date = local_start::date) >= 2 then
      raise exception 'Puoi avere al massimo 2 appuntamenti al giorno in questo negozio.' using errcode = '23514';
    end if;
    if (select count(*) from public.booking_log
        where customer_id = new.customer_id and created_at > checked_at - interval '1 hour') >= 6 then
      raise exception 'Troppe prenotazioni in poco tempo. Riprova tra un''ora.' using errcode = '23514';
    end if;
    insert into public.booking_log (customer_id, created_at) values (new.customer_id, checked_at); -- rolled back if the insert fails later
  end if;
  if extract(minute from local_start)::int % 30 <> 0 or extract(second from local_start) <> 0 then
    raise exception 'Gli appuntamenti iniziano ogni mezz''ora.' using errcode = '23514';
  end if;
  if not exists (select 1 from public.services where shop_id = new.shop_id and name = new.service_name
                 and new.ends_at - new.starts_at = make_interval(mins => minutes)) then
    raise exception 'Il servizio è cambiato. Controlla la scelta e riprova.' using errcode = '23514';
  end if;
  hours := week -> extract(dow from local_start)::int;
  if jsonb_typeof(hours) is distinct from 'object' or local_end::date <> local_start::date
     or extract(hour from local_start) * 60 + extract(minute from local_start) < (hours ->> 'open')::int
     or extract(hour from local_end) * 60 + extract(minute from local_end) > (hours ->> 'close')::int then
    raise exception 'Il negozio è chiuso in questo orario.' using errcode = '23514';
  end if;
  return new;
end $$;
revoke execute on function public.check_booking() from public, anon, authenticated;

-- The ID also identifies the stored booking. Keeping the receipt through cancellation
-- prevents a late retry from recreating a deleted appointment.
create table public.booking_requests (
  id uuid primary key,
  account_id uuid not null references auth.users on delete cascade,
  expires_at timestamptz not null
);
create index booking_requests_account_idx on public.booking_requests (account_id);
create index booking_requests_expiry_idx on public.booking_requests (expires_at);
alter table public.booking_requests enable row level security;
revoke all on public.booking_requests from public, anon, authenticated;

create function public.book_appointment(
  p_request_id uuid, p_shop_id uuid, p_staff_id uuid, p_service_name text, p_customer_name text,
  p_starts_at timestamptz, p_ends_at timestamptz
) returns setof public.bookings
language plpgsql volatile security definer set search_path = '' as $$
declare
  caller_id uuid := auth.uid();
  saved public.bookings;
begin
  if caller_id is null then
    raise exception 'Devi avere una sessione attiva per prenotare.' using errcode = '42501';
  end if;
  if p_request_id is null or isfinite(p_starts_at) is distinct from true or isfinite(p_ends_at) is distinct from true then
    raise exception 'Richiesta di prenotazione non valida.' using errcode = '22023';
  end if;

  insert into public.booking_requests (id, account_id, expires_at)
  values (p_request_id, caller_id, p_starts_at + interval '30 days')
  on conflict (id) do nothing;

  if found then
    -- This function bypasses RLS. Reapply its future-start condition here and leave
    -- role separation, ownership, booking quotas and slot checks to check_booking.
    if p_starts_at <= clock_timestamp() then
      raise exception 'Questo orario è già passato. Scegline un altro.' using errcode = '23514';
    end if;
    insert into public.bookings (id, shop_id, staff_id, customer_id, service_name, customer_name, starts_at, ends_at)
    values (p_request_id, p_shop_id, p_staff_id, caller_id, p_service_name, p_customer_name, p_starts_at, p_ends_at)
    returning * into saved;
  else
    if not exists (select 1 from public.booking_requests r where r.id = p_request_id and r.account_id = caller_id) then
      raise exception 'Operazione non permessa con questo account.' using errcode = '42501';
    end if;
    select b.* into saved from public.bookings b where b.id = p_request_id;
    if not found then
      raise exception 'La prenotazione di questo tentativo è stata annullata.' using errcode = 'PT409';
    end if;
    if saved.customer_id is distinct from caller_id and not public.owns(saved.shop_id) then
      raise exception 'Operazione non permessa con questo account.' using errcode = '42501';
    end if;
    if row(saved.shop_id, saved.staff_id, saved.service_name, saved.customer_name, saved.starts_at, saved.ends_at)
        is distinct from row(p_shop_id, p_staff_id, p_service_name, p_customer_name, p_starts_at, p_ends_at) then
      raise exception 'Il tentativo appartiene a una prenotazione diversa.' using errcode = '22023';
    end if;
  end if;
  return next saved;
end $$;

revoke execute on function public.book_appointment(uuid, uuid, uuid, text, text, timestamptz, timestamptz) from public, anon;
grant execute on function public.book_appointment(uuid, uuid, uuid, text, text, timestamptz, timestamptz) to authenticated;

select cron.schedule('delete-old-booking-requests', '57 3 * * *',
  $$delete from public.booking_requests where expires_at < now()$$);

commit;
