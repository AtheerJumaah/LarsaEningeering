begin;
set local statement_timeout='8s';
create schema hp_sandbox;
create function hp_sandbox.uid() returns uuid language sql as $$ select 'abcd1234-0000-0000-0000-000000000001'::uuid $$;
create table hp_sandbox.accounts(id uuid, email text,email_confirmed_at timestamptz);
insert into hp_sandbox.accounts values(hp_sandbox.uid(),null,null);
create table hp_sandbox.app_state(store_key text,data jsonb);
create table hp_sandbox.auth_codes(id serial,email text,code text,purpose text,created_at timestamptz default now(),expires_at timestamptz,consumed_at timestamptz,attempts int default 0);
create table hp_sandbox.auth_policy(week_start_day int);
insert into hp_sandbox.auth_policy values(6);
insert into hp_sandbox.app_state values ('larsaStaffV8','{"users":[
{"id":"a","access":"Super Admin","email":"a@invalid","name":"A"},
{"id":"b","email":"b@invalid","department":"Design","name":"B"},
{"id":"c","email":"c@invalid","department":"Design","name":"C"},
{"id":"d","email":"d@invalid","department":"Design","name":"D"}],
"org":{"departments":[],"teams":[{"id":"t","name":"Structures","leadIds":["c"],"memberIds":["b"]}]}}');
-- INSERT MIGRATION
create function hp_sandbox.test_login(who text) returns text language plpgsql as $$
begin
  insert into hp_sandbox.auth_codes(email,code,purpose,expires_at) values(who||'@invalid','123456','verify',now()+interval '1 day');
  return public.performance_hours(who,'verify','{"code":"123456"}')->>'proof';
end $$;
do $$
declare
  admin_key text:=hp_sandbox.test_login('a'); employee_key text:=hp_sandbox.test_login('b');
  lead_key text:=hp_sandbox.test_login('c'); other_key text:=hp_sandbox.test_login('d');
  period jsonb:='{"from":"2026-01-03","to":"2026-01-09"}';
  job jsonb:='{"id":"aaaabbbb-0000-0000-0000-000000000001","person":"b","job":"26-101","milestone":"Foundation","planned":"2026-01-03","due":"2026-01-06","budget":20}';
  doc jsonb;
begin
  perform public.performance_hours('a','capacity','{"person":"b","hours":24,"starts":"2026-01-03","single_week":false,"note":"Part time"}',admin_key);
  perform public.performance_hours('a','capacity','{"person":"b","hours":0,"starts":"2026-01-10","single_week":true,"note":"Leave"}',admin_key);
  assert larsa_hours.paid('b','2026-01-03','2026-01-23')=48;
  perform public.performance_hours('a','assign',job,admin_key);
  doc:=public.performance_hours('d','read',period,other_key);
  assert jsonb_array_length(doc->'jobs')=0 and jsonb_array_length(doc->'people')=1;
  begin
    perform public.performance_hours('d','read',period,employee_key); raise exception 'unexpected access';
  exception when others then if sqlerrm<>'HOURS_VERIFY' then raise; end if; end;
  perform public.performance_hours('b','claim',job||'{"version":1,"submitted":"2026-01-05","credit":99,"rounds":1}',employee_key);
  begin
    perform public.performance_hours('b','approve',job||'{"version":2}',employee_key); raise exception 'self approved';
  exception when others then if sqlerrm not like 'An independent%' then raise; end if; end;
  begin
    perform public.performance_hours('c','return',job||'{"version":2,"note":"Fix"}',lead_key); raise exception 'lead without grant';
  exception when others then if sqlerrm not like 'An independent%' then raise; end if; end;
  perform public.performance_hours('a','grant','{"person":"c","reach":"team","planner":false,"reviewer":true}',admin_key);
  perform public.performance_hours('c','return',job||'{"version":2,"note":"Fix"}',lead_key);
  perform public.performance_hours('b','claim',job||'{"version":3,"submitted":"2026-01-07"}',employee_key);
  perform public.performance_hours('c','approve',job||'{"version":4,"finished":"2026-01-07","credit":20,"rounds":2}',lead_key);
  begin
    perform public.performance_hours('c','approve',job||'{"version":4}',lead_key); raise exception 'double approve';
  exception when others then if sqlerrm not like 'This job changed%' then raise; end if; end;
  perform public.performance_hours('c','redline',job||'{"version":5,"note":"Client update","redline":"scope"}',lead_key);
  doc:=public.performance_hours('b','read',period,employee_key);
  assert (doc#>>'{jobs,0,credit}')::int=20 and jsonb_array_length(doc->'history')=6;
  assert (doc#>>'{groups,0,earned}')::numeric=20 and (doc#>>'{groups,0,errors}')::int=0;
  perform public.performance_hours('c','redline',job||'{"version":6,"note":"Missed load","redline":"major"}',lead_key);
  assert (public.performance_hours('b','read',period,employee_key)#>>'{groups,0,errors}')::int=1;
  perform public.performance_hours('a','reopen',job||'{"version":7,"note":"Adjustment"}',admin_key);
  assert (public.performance_hours('b','read',period,employee_key)#>>'{groups,0,earned}')::numeric=0;
  perform public.performance_hours('a','intake',job||'{"team":"t","id":"aaaabbbb-0000-0000-0000-000000000010","budget":8}',admin_key);
  perform public.performance_hours('a','grant','{"person":"b","reach":"self","planner":true,"reviewer":false}',admin_key);
  doc:=public.performance_hours('b','read',period,employee_key);
  assert jsonb_array_length(doc->'intake')=0 and jsonb_array_length(doc->'teams')=0;
  insert into larsa_hours.history(actor,person,job_id,action,detail) values
    ('a','d',(job->>'id')::uuid,'assign','{}'),('b','b',(job->>'id')::uuid,'intake','{}');
  assert jsonb_array_length(public.performance_hours('b','read',period,employee_key)->'history')=jsonb_array_length(doc->'history');
  job:=job||'{"id":"aaaabbbb-0000-0000-0000-000000000011","source":"aaaabbbb-0000-0000-0000-000000000010","milestone":"Detail","budget":5}';
  perform public.performance_hours('a','assign',job,admin_key);
  assert (public.performance_hours('c','read',period,lead_key)#>>'{intake,0,remaining}')::numeric=3;
  assert jsonb_array_length(public.performance_hours('d','read',period,other_key)->'intake')=0;
  begin
    perform public.performance_hours('a','assign',job||'{"person":"c","id":"aaaabbbb-0000-0000-0000-000000000012"}',admin_key);
    raise exception 'overbooked split';
  exception when others then if sqlerrm not like 'This exceeds%' then raise; end if; end;
  perform public.performance_hours('a','cancel',job||'{"version":1,"note":"Reassign"}',admin_key);
  assert (public.performance_hours('c','read',period,lead_key)#>>'{intake,0,remaining}')::numeric=8;
end $$;
select 'passed' as hours_fixture;
rollback;
