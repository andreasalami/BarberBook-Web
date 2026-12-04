#!/bin/zsh
# Called by run-local.sh against its throwaway PostgreSQL socket.
set -euo pipefail

socket_dir=$1
run() { psql -h "$socket_dir" -d postgres -v ON_ERROR_STOP=1 -q "$@"; }
export BARBERBOOK_BOOKING_TEST_READY="$socket_dir/booking-client-ready"

run <<'SQL'
insert into auth.users (id, aud, role, is_anonymous) values
  ('73000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', false),
  ('73000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', true);
insert into public.shops (id, owner_id, code, name, week) values
  ('73100000-0000-4000-8000-000000000001', '73000000-0000-4000-8000-000000000001', 'RACE01', 'Quota test',
   (select jsonb_agg('{"open":540,"close":1140}'::jsonb) from generate_series(1, 7)));
insert into public.staff (id, shop_id, name) values
  ('73200000-0000-4000-8000-000000000001', '73100000-0000-4000-8000-000000000001', 'Test staff');
insert into public.services (shop_id, name, minutes, price_cents) values
  ('73100000-0000-4000-8000-000000000001', 'Taglio', 30, 1500);

create function public.concurrent_booking_test(p_hour int) returns void
language sql as $$
  insert into public.bookings (shop_id, staff_id, service_name, customer_name, starts_at, ends_at)
  select '73100000-0000-4000-8000-000000000001', '73200000-0000-4000-8000-000000000001', 'Taglio', 'Test',
    slot, slot + interval '30 minutes'
  from (select (((now() at time zone 'Europe/Rome')::date + 2) + make_time(p_hour, 0, 0)) at time zone 'Europe/Rome' as slot) t
$$;

begin;
select set_config('request.jwt.claims', '{"sub":"73000000-0000-4000-8000-000000000002","is_anonymous":true}', true);
set local role authenticated;
select public.concurrent_booking_test(10);
commit;
SQL

# The first transaction holds the customer's quota lock until the other client is waiting on it.
run >"$socket_dir/booking-client-a.log" 2>&1 <<'SQL' &
begin;
select set_config('request.jwt.claims', '{"sub":"73000000-0000-4000-8000-000000000002","is_anonymous":true}', true);
set local role authenticated;
select public.concurrent_booking_test(11);
reset role;
\! touch "$BARBERBOOK_BOOKING_TEST_READY"
do $$
declare deadline timestamptz := clock_timestamp() + interval '8 seconds';
begin
  loop
    perform pg_stat_clear_snapshot();
    exit when exists (select 1 from pg_stat_activity
      where application_name = 'barberbook-test-quota-competitor' and wait_event_type = 'Lock');
    if clock_timestamp() >= deadline then raise exception 'FAIL: competing booking did not wait on the quota lock'; end if;
    perform pg_sleep(0.025);
  end loop;
end $$;
commit;
SQL
first_client=$!

for check in {1..160}; do
  [[ -f "$BARBERBOOK_BOOKING_TEST_READY" ]] && break
  sleep 0.05
done
if [[ ! -f "$BARBERBOOK_BOOKING_TEST_READY" ]]; then
  cat "$socket_dir/booking-client-a.log" >&2
  exit 1
fi

if run >"$socket_dir/booking-client-b.log" 2>&1 <<'SQL'
set application_name = 'barberbook-test-quota-competitor';
set statement_timeout = '12s';
begin;
select set_config('request.jwt.claims', '{"sub":"73000000-0000-4000-8000-000000000002","is_anonymous":true}', true);
set local role authenticated;
select public.concurrent_booking_test(12);
commit;
SQL
then
  print -u2 'FAIL: the competing client exceeded the daily quota'
  exit 1
fi
if ! wait "$first_client" || ! grep -q 'al giorno in questo negozio' "$socket_dir/booking-client-b.log"; then
  cat "$socket_dir/booking-client-a.log" "$socket_dir/booking-client-b.log" >&2
  exit 1
fi
print 'Concurrent booking checks passed'
