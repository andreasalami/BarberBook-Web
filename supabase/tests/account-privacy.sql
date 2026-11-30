-- Active session, consent, Apple revocation and customer erasure regression checks.
begin;

insert into auth.users (id, aud, role, is_anonymous) values
  ('74000000-0000-4000-8000-000000000001', 'authenticated', 'authenticated', false),
  ('74000000-0000-4000-8000-000000000002', 'authenticated', 'authenticated', false),
  ('74000000-0000-4000-8000-000000000003', 'authenticated', 'authenticated', true);
insert into auth.sessions (id, user_id, created_at) values
  ('74300000-0000-4000-8000-000000000001', '74000000-0000-4000-8000-000000000001', now()),
  ('74300000-0000-4000-8000-000000000002', '74000000-0000-4000-8000-000000000001', now() - interval '1 day'),
  ('74300000-0000-4000-8000-000000000003', '74000000-0000-4000-8000-000000000002', now()),
  ('74300000-0000-4000-8000-000000000004', '74000000-0000-4000-8000-000000000003', now() - interval '2 days');
insert into auth.identities (user_id, provider) values ('74000000-0000-4000-8000-000000000002', 'apple');

insert into public.shops (id, owner_id, code, name, week) values
  ('74100000-0000-4000-8000-000000000001', '74000000-0000-4000-8000-000000000001', 'PRIV01', 'Privacy test',
   (select jsonb_agg('{"open":540,"close":1140}'::jsonb) from generate_series(1, 7))),
  ('74100000-0000-4000-8000-000000000002', '74000000-0000-4000-8000-000000000002', 'PRIV02', 'Apple owner',
   '[null,null,null,null,null,null,null]');
insert into public.staff (id, shop_id, name) values
  ('74200000-0000-4000-8000-000000000001', '74100000-0000-4000-8000-000000000001', 'Privacy staff');
insert into public.services (shop_id, name, minutes, price_cents) values
  ('74100000-0000-4000-8000-000000000001', 'Taglio', 30, 1500);

do $$ begin
  if has_table_privilege('authenticated','public.apple_revocation_tokens','select,insert,update')
     or has_function_privilege('authenticated','public.finish_apple_account_deletion(uuid,uuid,boolean,uuid)','execute')
     or not has_function_privilege('service_role','public.finish_apple_account_deletion(uuid,uuid,boolean,uuid)','execute') then
    raise exception 'FAIL: Apple credentials or finalization exposed';
  end if;
end $$;

select set_config('request.jwt.claims', '{"sub":"74000000-0000-4000-8000-000000000001","session_id":"74300000-0000-4000-8000-000000000002","is_anonymous":false}', true);
set local role authenticated;
do $$ begin
  begin
    perform public.delete_me(true);
    raise exception 'FAIL: stale session deleted a shop';
  exception when sqlstate 'PT412' then null;
  end;
  delete from public.shops where owner_id = auth.uid();
  if not exists (select 1 from public.shops where owner_id = auth.uid()) then
    raise exception 'FAIL: direct deletion bypassed confirmation';
  end if;
end $$;
reset role;

select set_config('request.jwt.claims', '{"sub":"74000000-0000-4000-8000-000000000001","session_id":"74300000-0000-4000-8000-000000000001","is_anonymous":false}', true);
set local role authenticated;
do $$ begin
  begin
    perform public.delete_me(null);
    raise exception 'FAIL: null passed as shop confirmation';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

select set_config('request.jwt.claims', '{"sub":"74000000-0000-4000-8000-000000000003","is_anonymous":true}', true);
set local role authenticated;
do $$ begin
  begin
    perform public.delete_me();
    raise exception 'FAIL: missing session allowed data erasure';
  exception when sqlstate 'PT401' then null;
  end;
end $$;
reset role;

select set_config('request.jwt.claims', '{"sub":"74000000-0000-4000-8000-000000000003","session_id":"74300000-0000-4000-8000-000000000004","is_anonymous":true}', true);
set local role authenticated;
select id from public.book_appointment('74400000-0000-4000-8000-000000000001', '74100000-0000-4000-8000-000000000001',
  '74200000-0000-4000-8000-000000000001', 'Taglio', 'Nome campione',
  (((now() at time zone 'Europe/Rome')::date + 1) + '10:00'::time) at time zone 'Europe/Rome',
  (((now() at time zone 'Europe/Rome')::date + 1) + '10:30'::time) at time zone 'Europe/Rome');
delete from public.bookings where id = '74400000-0000-4000-8000-000000000001';
reset role;
do $$ begin
  if (select count(*) from public.notifications where subject_customer_id = '74000000-0000-4000-8000-000000000003') <> 2 then
    raise exception 'FAIL: owner notifications were not attributed to the deleted booking customer';
  end if;
end $$;
set local role authenticated;
select public.delete_me();
select public.delete_me(); -- retries after a lost response are safe
reset role;
do $$ begin
  if exists (select 1 from public.notifications where booking_id = '74400000-0000-4000-8000-000000000001')
     or exists (select 1 from public.booking_requests where account_id = '74000000-0000-4000-8000-000000000003') then
    raise exception 'FAIL: derived customer data survived account erasure';
  end if;
end $$;

select set_config('request.jwt.claims', '{"sub":"74000000-0000-4000-8000-000000000002","session_id":"74300000-0000-4000-8000-000000000003","is_anonymous":false}', true);
set local role authenticated;
do $$ begin
  begin
    perform public.delete_me(true);
    raise exception 'FAIL: Apple account deleted directly';
  exception when sqlstate 'PT428' then null;
  end;
end $$;
reset role;

insert into public.apple_revocation_tokens (account_id, version, encrypted_token)
  values ('74000000-0000-4000-8000-000000000002', '74500000-0000-4000-8000-000000000001', 'encrypted-fixture');
set local role service_role;
do $$ begin
  begin
    perform public.finish_apple_account_deletion('74000000-0000-4000-8000-000000000002',
      '74300000-0000-4000-8000-000000000003', true, '74500000-0000-4000-8000-000000000001');
    raise exception 'FAIL: Apple account deleted without revocation';
  exception when sqlstate 'PT428' then null;
  end;
end $$;
reset role;
update public.apple_revocation_tokens set revoked_at = now();
set local role service_role;
select public.finish_apple_account_deletion('74000000-0000-4000-8000-000000000002',
  '74300000-0000-4000-8000-000000000003', true, '74500000-0000-4000-8000-000000000001');
reset role;
do $$ begin
  if exists (select 1 from public.apple_revocation_tokens) or exists (select 1 from public.shops where code = 'PRIV02') then
    raise exception 'FAIL: Apple account erasure retained credential or shop';
  end if;
end $$;

rollback;
