-- Regression checks for the booking RPC and its compatibility with the older insert path.
begin;

insert into auth.users (id, aud, role, is_anonymous) values
  ('72000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', false),
  ('72000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', true),
  ('72000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', true);
insert into public.shops (id, owner_id, code, name, week) values
  ('72100000-0000-4000-8000-000000000001', '72000000-0000-4000-8000-000000000001', 'BOOK01', 'Booking test',
   (select jsonb_agg('{"open":540,"close":1140}'::jsonb) from generate_series(1, 7)));
insert into public.staff (id, shop_id, name) values
  ('72200000-0000-4000-8000-000000000001', '72100000-0000-4000-8000-000000000001', 'Booking staff');
insert into public.services (shop_id, name, minutes, price_cents) values
  ('72100000-0000-4000-8000-000000000001', 'Taglio', 30, 1500);

create function public.booking_test_time(delta_days int, local_time time) returns timestamptz
language sql stable as $$
  select (((now() at time zone 'Europe/Rome')::date + delta_days) + local_time) at time zone 'Europe/Rome'
$$;

do $$ begin
  if has_function_privilege('anon', 'public.book_appointment(uuid,uuid,uuid,text,text,timestamptz,timestamptz)', 'execute')
    or has_table_privilege('authenticated', 'public.booking_requests', 'select,insert,update,delete')
    or has_table_privilege('authenticated', 'public.booking_customer_locks', 'select,insert,update,delete') then
    raise exception 'FAIL: booking request internals exposed';
  end if;
end $$;

select set_config('request.jwt.claims', '{"sub":"72000000-0000-4000-8000-000000000002","is_anonymous":true}', true);
set local role authenticated;
do $$
declare
  saved public.bookings;
  request_id constant uuid := '72300000-0000-4000-8000-000000000001';
  shop_id constant uuid := '72100000-0000-4000-8000-000000000001';
  staff_id constant uuid := '72200000-0000-4000-8000-000000000001';
  starts constant timestamptz := public.booking_test_time(1, '10:00');
  ends constant timestamptz := starts + interval '30 minutes';
begin
  select * into strict saved from public.book_appointment(request_id, shop_id, staff_id, 'Taglio', 'Test', starts, ends);
  if saved.id <> request_id or saved.customer_id is distinct from auth.uid() then
    raise exception 'FAIL: incorrect booking returned';
  end if;

  -- An older client reaches the same quota and slot rules through direct insert.
  insert into public.bookings (shop_id, staff_id, service_name, customer_name, starts_at, ends_at)
  values (shop_id, staff_id, 'Taglio', 'Legacy test', starts + interval '1 hour', ends + interval '1 hour');
  select * into strict saved from public.book_appointment(request_id, shop_id, staff_id, 'Taglio', 'Test', starts, ends);
  if saved.id <> request_id then raise exception 'FAIL: replay did not return the original booking'; end if;
  begin
    perform public.book_appointment('72300000-0000-4000-8000-000000000002', shop_id, staff_id,
      'Taglio', 'Limit test', starts + interval '2 hours', ends + interval '2 hours');
    raise exception 'FAIL: third daily booking accepted';
  exception when check_violation then
    if sqlerrm not like '%al giorno%' then raise; end if;
  end;
  begin
    perform public.book_appointment(request_id, shop_id, staff_id, 'Taglio', 'Different input', starts, ends);
    raise exception 'FAIL: request ID used with different details';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.book_appointment('72300000-0000-4000-8000-000000000003', shop_id, staff_id,
      'Taglio', 'Past', starts - interval '2 days', ends - interval '2 days');
    raise exception 'FAIL: RPC allowed a booking in the past';
  exception when check_violation then null;
  end;
end $$;
reset role;

do $$ begin
  if (select count(*) from public.booking_log where customer_id = '72000000-0000-4000-8000-000000000002') <> 2
    or (select count(*) from public.notifications where kind = 'new_booking' and booking_id = '72300000-0000-4000-8000-000000000001') <> 1
    or (select count(*) from public.booking_requests) <> 1 then
    raise exception 'FAIL: replay or failed request added an extra booking side effect';
  end if;
end $$;

select set_config('request.jwt.claims', '{"sub":"72000000-0000-4000-8000-000000000003","is_anonymous":true}', true);
set local role authenticated;
do $$ begin
  begin
    perform public.book_appointment('72300000-0000-4000-8000-000000000001', '72100000-0000-4000-8000-000000000001',
      '72200000-0000-4000-8000-000000000001', 'Taglio', 'Test', public.booking_test_time(1, '10:00'), public.booking_test_time(1, '10:30'));
    raise exception 'FAIL: another account read an existing booking by replaying it';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

select set_config('request.jwt.claims', '{"sub":"72000000-0000-4000-8000-000000000001","is_anonymous":false}', true);
set local role authenticated;
do $$
declare
  saved public.bookings;
begin
  delete from public.bookings where id = '72300000-0000-4000-8000-000000000001';
  select * into strict saved from public.book_appointment('72300000-0000-4000-8000-000000000004',
    '72100000-0000-4000-8000-000000000001', '72200000-0000-4000-8000-000000000001', 'Taglio', 'Walk-in',
    public.booking_test_time(2, '10:00'), public.booking_test_time(2, '10:30'));
  if saved.customer_id is not null then raise exception 'FAIL: walk-in used a customer account'; end if;
end $$;
reset role;

select set_config('request.jwt.claims', '{"sub":"72000000-0000-4000-8000-000000000002","is_anonymous":true}', true);
set local role authenticated;
do $$ begin
  begin
    perform public.book_appointment('72300000-0000-4000-8000-000000000001', '72100000-0000-4000-8000-000000000001',
      '72200000-0000-4000-8000-000000000001', 'Taglio', 'Test', public.booking_test_time(1, '10:00'), public.booking_test_time(1, '10:30'));
    raise exception 'FAIL: replay recreated a cancelled booking';
  exception when sqlstate 'PT409' then null;
  end;
end $$;
reset role;

rollback;
