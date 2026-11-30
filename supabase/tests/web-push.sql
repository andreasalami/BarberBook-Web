-- Run after the secure Web Push migration. Synthetic subscriptions never contact a provider.
begin;

insert into auth.users (id, aud, role, is_anonymous) values
  ('71000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', false),
  ('71000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', true),
  ('71000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', false);
insert into public.shops (owner_id, code, name, week) values
  ('71000000-0000-4000-8000-000000000001', 'PUSH01', 'Push test', '[null,null,null,null,null,null,null]');

select set_config('barberbook.test.google', jsonb_build_object(
  'endpoint', 'https://fcm.googleapis.com/fcm/send/test-google',
  'keys', jsonb_build_object('p256dh', repeat('A', 87), 'auth', repeat('A', 22))
)::text, true);
select set_config('barberbook.test.apple', replace(current_setting('barberbook.test.google'),
  'fcm.googleapis.com/fcm/send/test-google', 'web.push.apple.com/test-apple'), true);

do $$ begin
  if has_function_privilege('anon', 'public.claim_web_push_deliveries()', 'execute')
    or has_function_privilege('authenticated', 'public.claim_web_push_deliveries()', 'execute')
    or has_function_privilege('authenticated', 'public.finish_web_push_delivery(bigint,uuid,text,text)', 'execute')
    or not has_function_privilege('service_role', 'public.claim_web_push_deliveries()', 'execute')
    or not has_function_privilege('service_role', 'public.finish_web_push_delivery(bigint,uuid,text,text)', 'execute') then
    raise exception 'FAIL: Web Push queue RPC grants';
  end if;
  if not public.valid_web_push_subscription(current_setting('barberbook.test.apple'))
    or not public.valid_web_push_subscription(replace(current_setting('barberbook.test.google'),
      'fcm.googleapis.com/fcm/send/test-google', 'updates.push.services.mozilla.com/wpush/v2/test'))
    or not public.valid_web_push_subscription(replace(current_setting('barberbook.test.google'),
      'fcm.googleapis.com/fcm/send/test-google', 'wns2.notify.windows.com/w/?token=test')) then
    raise exception 'FAIL: supported push provider rejected';
  end if;
end $$;

select set_config('request.jwt.claims', '{"sub":"71000000-0000-4000-8000-000000000002","is_anonymous":true}', true);
set local role authenticated;
do $$ begin
  begin
    perform public.register_device(current_setting('barberbook.test.google'), 'web');
    raise exception 'FAIL: anonymous customer registered a device';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

select set_config('request.jwt.claims', '{"sub":"71000000-0000-4000-8000-000000000003","is_anonymous":false}', true);
set local role authenticated;
do $$ begin
  begin
    perform public.register_device(current_setting('barberbook.test.google'), 'web');
    raise exception 'FAIL: an account without a shop registered a device';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

select set_config('request.jwt.claims', '{"sub":"71000000-0000-4000-8000-000000000001","is_anonymous":false}', true);
set local role authenticated;
do $$ begin
  begin
    perform public.register_device(replace(current_setting('barberbook.test.google'),
      'fcm.googleapis.com', 'push.example.invalid'), 'web');
    raise exception 'FAIL: unapproved push service accepted';
  exception when check_violation then null;
  end;
  perform public.register_device(current_setting('barberbook.test.google'), 'web');
  perform public.register_device(current_setting('barberbook.test.apple'), 'web');
end $$;
reset role;

insert into public.notifications (user_id, kind, title, body, send_at) values
  ('71000000-0000-4000-8000-000000000001', 'summary', 'push delivery test', 'Test', now()),
  ('71000000-0000-4000-8000-000000000001', 'reminder', 'push reminder test', 'Test', now()),
  ('71000000-0000-4000-8000-000000000001', 'new_booking', 'expired push test', 'Test', now() - interval '13 hours');

do $$
declare
  google record;
  apple record;
  again record;
  eligible integer;
begin
  -- Collect both deliveries together. A new worker runs before the first worker reports its results.
  create temporary table leased_pushes on commit drop as
    select * from public.claim_web_push_deliveries() where title = 'push delivery test';
  select count(*) into eligible from leased_pushes;
  if eligible <> 2 then raise exception 'FAIL: expected two device deliveries, got %', eligible; end if;
  select * into strict google from leased_pushes where token = current_setting('barberbook.test.google');
  select * into strict apple from leased_pushes where token = current_setting('barberbook.test.apple');
  if exists (select 1 from public.claim_web_push_deliveries() where title like '%push%test') then
    raise exception 'FAIL: duplicate lease or an unsupported notification was claimed';
  end if;
  if google.ttl not between 43100 and 43200 or apple.ttl not between 43100 and 43200 then
    raise exception 'FAIL: invalid initial push TTL';
  end if;

  if public.finish_web_push_delivery(google.delivery_id, apple.lease_id, 'sent') then
    raise exception 'FAIL: settlement accepted a different worker lease';
  end if;
  if not public.finish_web_push_delivery(google.delivery_id, google.lease_id, 'sent')
    or not public.finish_web_push_delivery(apple.delivery_id, apple.lease_id, 'retry', 'provider_http_503') then
    raise exception 'FAIL: worker could not settle a valid lease';
  end if;
  if exists (select 1 from public.claim_web_push_deliveries() where title = 'push delivery test') then
    raise exception 'FAIL: retry ignored the delay';
  end if;
  update public.web_push_deliveries set available_at = now() where id = apple.delivery_id;
  select * into strict again from public.claim_web_push_deliveries() where title = 'push delivery test';
  if again.delivery_id <> apple.delivery_id or again.lease_id = apple.lease_id then
    raise exception 'FAIL: retried a successful device or reused a lease';
  end if;

  -- An interrupted worker leaves a lease. Once it expires a new worker owns the attempt.
  update public.web_push_deliveries set available_at = now() where id = apple.delivery_id;
  select * into strict again from public.claim_web_push_deliveries() where title = 'push delivery test';
  if public.finish_web_push_delivery(apple.delivery_id, apple.lease_id, 'sent')
    or not public.finish_web_push_delivery(again.delivery_id, again.lease_id, 'gone', 'provider_http_410') then
    raise exception 'FAIL: expired lease accepted or gone device could not be settled';
  end if;
  if exists (select 1 from public.devices where token = apple.token)
    or not exists (select 1 from public.web_push_deliveries where id = apple.delivery_id and state = 'skipped')
    or not exists (select 1 from public.web_push_deliveries where id = google.delivery_id and state = 'sent' and attempts = 1) then
    raise exception 'FAIL: incorrect per-device results';
  end if;

  insert into public.notifications (user_id, kind, title, body)
    values ('71000000-0000-4000-8000-000000000001', 'summary', 'push exhaustion test', 'Test');
  select * into strict again from public.claim_web_push_deliveries() where title = 'push exhaustion test';
  update public.web_push_deliveries set attempts = 5, available_at = now() where id = again.delivery_id;
  if exists (select 1 from public.claim_web_push_deliveries() where title = 'push exhaustion test') then
    raise exception 'FAIL: an exhausted or interrupted delivery was reclaimed';
  end if;
  if not exists (select 1 from public.web_push_deliveries where id = again.delivery_id and state = 'failed') then
    raise exception 'FAIL: an exhausted or interrupted delivery did not become terminal';
  end if;
end $$;

rollback;
