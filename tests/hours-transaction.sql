begin;
set local statement_timeout='8s';
create schema hp_sandbox;
create function hp_sandbox.uid() returns uuid language sql as $$ select 'abcd1234-0000-0000-0000-000000000001'::uuid $$;
create table hp_sandbox.accounts(id uuid, email text,email_confirmed_at timestamptz);
insert into hp_sandbox.accounts values(hp_sandbox.uid(),null,null);
-- Keep a single browser identity with independent login IDs, including a
-- genuine pre-upgrade code verification before the wrapper is installed.
create table hp_sandbox.browser_sessions(id uuid primary key,user_id uuid,created_at timestamptz,not_after timestamptz);
create function hp_sandbox.sid(who text) returns uuid language sql immutable as $$
  select md5('hours-fixture-' || who)::uuid
$$;
create function hp_sandbox.jwt() returns jsonb language sql stable as $$
  select jsonb_build_object('session_id',current_setting('hp_sandbox.login',true))
$$;
insert into hp_sandbox.browser_sessions values (hp_sandbox.sid('a'),hp_sandbox.uid(),now()-interval '1 hour',null);
create table hp_sandbox.app_state(store_key text,data jsonb);
create table hp_sandbox.auth_codes(id serial,email text,code text,purpose text,created_at timestamptz default now(),expires_at timestamptz,consumed_at timestamptz,attempts int default 0);
create table hp_sandbox.auth_policy(id int primary key,week_start_day int,enabled boolean,
  privileged_hours integer,engineer_hours integer,initial_verification_required boolean,interval_unit text);
insert into hp_sandbox.auth_policy values(1,6,true,48,72,true,'hours');
create table hp_sandbox.staff_accounts(uid text primary key,record jsonb,removed_at timestamptz);
create table hp_sandbox.user_verification(user_id text,normalized_email text,
  last_periodic_email_verified_at timestamptz,verification_exempt boolean);
insert into hp_sandbox.app_state values ('larsaStaffV8','{"users":[
{"id":"a","access":"Super Admin","email":"a@invalid","name":"A"},
{"id":"b","email":"b@invalid","department":"Design","name":"B"},
{"id":"c","email":"c@invalid","department":"Design","name":"C"},
{"id":"d","access":"Super Admin","email":"d@invalid","department":"Design","name":"D"}],
"org":{"departments":[{"id":"dept","name":"Design","headIds":["d"]}],
"teams":[{"id":"t","departmentId":"dept","name":"Structures","leadIds":["c"],"memberIds":["b"]}]}}');
insert into hp_sandbox.staff_accounts(uid,record)
  select person->>'id',person||jsonb_build_object('password','fixture-only-verifier-'||(person->>'id'))
  from hp_sandbox.app_state s cross join lateral jsonb_array_elements(s.data->'users') person;
insert into hp_sandbox.user_verification
  select uid,record->>'email',now()-interval '1 hour',false from hp_sandbox.staff_accounts;
-- INSERT MIGRATION
do $$
declare
  old_proof text;
  period jsonb:='{"from":"2026-01-03","to":"2026-01-09"}';
begin
  insert into hp_sandbox.auth_codes(email,code,purpose,expires_at) values('a@invalid','123456','verify',now()+interval '1 day');
  old_proof:=public.performance_hours('a','verify','{"code":"123456"}')->>'proof';
  assert old_proof is not null and (public.performance_hours('a','read',period,old_proof)->>'admin')::boolean;
end $$;

-- INSERT STAFF SESSION
-- Old delegations must not carry over into the owner's private rollout.
insert into larsa_hours.access(person,reach,planner,reviewer) values ('d','company',true,true);
-- INSERT OWNER
create function hp_sandbox.as_staff(who text,action text,payload jsonb,proof text) returns jsonb language plpgsql as $$
begin
  perform set_config('hp_sandbox.login',hp_sandbox.sid(who)::text,true);
  return public.performance_hours(who,action,payload,proof);
end $$;
create function hp_sandbox.expect_rejected(who text,proof text,action text,payload jsonb,expected text) returns void language plpgsql as $$
begin
  perform hp_sandbox.as_staff(who,action,payload,proof);
  raise exception 'Unexpected % access for fixture account %',action,who;
exception when others then if sqlerrm<>expected then raise; end if;
end $$;
create function hp_sandbox.expect_denied(who text,proof text,expected text default 'HOURS_VERIFY') returns void language plpgsql as $$
begin
  perform hp_sandbox.as_staff(who,'read','{"from":"2026-01-03","to":"2026-01-09"}',proof);
  raise exception 'Read should have failed for fixture account %',who;
exception when others then if sqlerrm<>expected then raise; end if;
end $$;
do $$
declare
  upgraded text;
  period jsonb:='{"from":"2026-01-03","to":"2026-01-09"}';
begin
  upgraded:=hp_sandbox.as_staff('a','read',period,'')->>'sessionProof';
  assert length(upgraded)=64;
  perform hp_sandbox.expect_denied('a','');
  assert (hp_sandbox.as_staff('a','read',period,upgraded)->>'admin')::boolean;
end $$;

insert into hp_sandbox.browser_sessions
  select hp_sandbox.sid(uid),hp_sandbox.uid(),now()-interval '1 hour',now()+interval '1 day'
  from hp_sandbox.staff_accounts where uid<>'a';
create function hp_sandbox.test_login(who text,expected_email text default null) returns text language plpgsql as $$
declare
  login uuid:=hp_sandbox.sid(who);
  challenge jsonb;
  ticket text:=encode(sha256(convert_to(gen_random_uuid()::text,'UTF8')),'hex');
  accepted boolean;
begin
  challenge:=public.hours_login_start(p_browser=>hp_sandbox.uid(),p_person=>who,p_session=>login);
  assert challenge->>'email'=coalesce(expected_email,who||'@invalid');
  assert challenge->>'verifier'='fixture-only-verifier-'||who;
  accepted:=public.hours_login_finish(p_browser=>hp_sandbox.uid(),p_person=>who,p_session=>login,
    p_verifier=>challenge->>'verifier',p_digest=>encode(sha256(convert_to(ticket,'UTF8')),'hex'));
  assert accepted;
  return ticket;
end $$;
-- Both owner identifiers must match. Swap the two Super Admins' email
-- addresses, sign in independently and verify neither is now the owner.
do $$
declare
  original jsonb:=(select data from hp_sandbox.app_state);
begin
  update hp_sandbox.app_state set data=jsonb_set(jsonb_set(data,'{users,0,email}','"d@invalid"'),'{users,3,email}','"a@invalid"');
  update hp_sandbox.staff_accounts set record=jsonb_set(record,'{email}',case uid when 'a' then '"d@invalid"'::jsonb else '"a@invalid"'::jsonb end)
    where uid in ('a','d');
  perform hp_sandbox.expect_denied('a',hp_sandbox.test_login('a','d@invalid'),'HOURS_PRIVATE');
  perform hp_sandbox.expect_denied('d',hp_sandbox.test_login('d','a@invalid'),'HOURS_PRIVATE');
  update hp_sandbox.app_state set data=original;
  update hp_sandbox.staff_accounts set record=jsonb_set(record,'{email}',to_jsonb(uid||'@invalid')) where uid in ('a','d');
end $$;
do $$
declare
  admin_key text:=hp_sandbox.test_login('a'); employee_key text:=hp_sandbox.test_login('b');
  lead_key text:=hp_sandbox.test_login('c'); other_key text:=hp_sandbox.test_login('d');
  period jsonb:='{"from":"2026-01-03","to":"2026-01-09"}';
  job jsonb:='{"id":"aaaabbbb-0000-0000-0000-000000000001","person":"b","job":"26-101","milestone":"Foundation","planned":"2026-01-03","due":"2026-01-06","budget":20}';
  doc jsonb;
begin
  -- A valid sign-in alone cannot open Hours. This includes a team leader
  -- and a second Super Admin who is also the department head.
  assert hp_sandbox.as_staff('a','visibility','{}',admin_key) @> '{"enabled":true,"admin":true}';
  assert hp_sandbox.as_staff('a','permissions','{}',admin_key)->'grants'='[]'::jsonb;
  assert hp_sandbox.as_staff('b','visibility','{}',employee_key) @> '{"enabled":false,"admin":false}';
  assert hp_sandbox.as_staff('c','visibility','{}',lead_key) @> '{"enabled":false,"admin":false}';
  assert hp_sandbox.as_staff('d','visibility','{}',other_key) @> '{"enabled":false,"admin":false}';
  perform hp_sandbox.expect_denied('b',employee_key,'HOURS_PRIVATE');
  perform hp_sandbox.expect_denied('c',lead_key,'HOURS_PRIVATE');
  perform hp_sandbox.expect_denied('d',other_key,'HOURS_PRIVATE');
  perform hp_sandbox.expect_rejected('d',other_key,'grant','{"person":"d","reach":"company","planner":true}','HOURS_PRIVATE');
  perform hp_sandbox.expect_rejected('d',other_key,'assign',job,'HOURS_PRIVATE');
  perform hp_sandbox.expect_rejected('a',admin_key,'grant','{"person":"a","reach":"self"}','Owner access is permanent.');
  perform hp_sandbox.expect_rejected('a',admin_key,'revoke','{"person":"a"}','Owner access is permanent.');

  perform hp_sandbox.as_staff('a','capacity','{"person":"b","hours":24,"starts":"2026-01-03","single_week":false,"note":"Part time"}',admin_key);
  perform hp_sandbox.as_staff('a','capacity','{"person":"b","hours":0,"starts":"2026-01-10","single_week":true,"note":"Leave"}',admin_key);
  assert larsa_hours.paid('b','2026-01-03','2026-01-23')=48;
  perform hp_sandbox.as_staff('a','assign',job,admin_key);
  -- Neither an assignment nor a paid schedule grants access. The owner
  -- can enable the same open session without a second sign-in.
  perform hp_sandbox.expect_denied('b',employee_key,'HOURS_PRIVATE');
  perform hp_sandbox.expect_rejected('b',employee_key,'claim',job||'{"version":1,"submitted":"2026-01-05"}','HOURS_PRIVATE');
  perform hp_sandbox.as_staff('a','grant','{"person":"b","reach":"self"}',admin_key);
  perform hp_sandbox.as_staff('a','grant','{"person":"c","reach":"self"}',admin_key);
  perform hp_sandbox.as_staff('a','grant','{"person":"d","reach":"self"}',admin_key);
  assert hp_sandbox.as_staff('b','visibility','{}',employee_key) @> '{"enabled":true,"admin":false}';
  doc:=hp_sandbox.as_staff('a','permissions','{}',admin_key);
  assert jsonb_array_length(doc->'grants')=3;
  assert doc->'grants' @> '[{"person":"b","reach":"self","planner":false,"reviewer":false,"claimer":false}]';
  doc:=hp_sandbox.as_staff('c','read',period,lead_key);
  assert jsonb_array_length(doc->'jobs')=0 and jsonb_array_length(doc->'people')=1 and jsonb_array_length(doc->'teams')=0;
  doc:=hp_sandbox.as_staff('d','read',period,other_key);
  assert jsonb_array_length(doc->'jobs')=0 and jsonb_array_length(doc->'people')=1;
  assert doc @> '{"admin":false,"plan":false,"review":false,"claim":false}';
  assert doc->'grants'='[]'::jsonb and doc->'teams'='[]'::jsonb and doc->'capacity'='[]'::jsonb;
  perform hp_sandbox.expect_rejected('d',other_key,'capacity','{"person":"d","hours":1,"starts":"2026-01-03","single_week":false,"note":"New contract"}','Hours owner access required.');
  perform hp_sandbox.expect_rejected('d',other_key,'permissions','{}','Hours owner access required.');
  perform hp_sandbox.expect_rejected('d',other_key,'grant','{"person":"d","reach":"company"}','Hours owner access required.');
  perform hp_sandbox.expect_rejected('d',other_key,'revoke','{"person":"d"}','Hours owner access required.');
  perform hp_sandbox.expect_rejected('b',employee_key,'claim',job||'{"version":1,"submitted":"2026-01-05"}','Claim access required.');
  -- Only the selected scope can reveal another employee's jobs.
  perform hp_sandbox.as_staff('a','grant','{"person":"d","reach":"department"}',admin_key);
  doc:=hp_sandbox.as_staff('d','read',period,other_key);
  assert jsonb_array_length(doc->'people')=3 and jsonb_array_length(doc->'jobs')=1;
  assert jsonb_array_length(doc->'teams')=1 and not (doc->>'admin')::boolean;
  perform hp_sandbox.as_staff('a','grant','{"person":"d","reach":"self"}',admin_key);
  perform hp_sandbox.as_staff('a','grant','{"person":"c","reach":"team"}',admin_key);
  doc:=hp_sandbox.as_staff('c','read',period,lead_key);
  assert jsonb_array_length(doc->'people')=2 and jsonb_array_length(doc->'jobs')=1;
  perform hp_sandbox.as_staff('a','grant','{"person":"b","reach":"self","claimer":true}',admin_key);
  begin
    perform hp_sandbox.as_staff('d','read',period,employee_key); raise exception 'unexpected access';
  exception when others then if sqlerrm<>'HOURS_VERIFY' then raise; end if; end;
  perform hp_sandbox.as_staff('b','claim',job||'{"version":1,"submitted":"2026-01-05","credit":99,"rounds":1}',employee_key);
  begin
    perform hp_sandbox.as_staff('b','approve',job||'{"version":2}',employee_key); raise exception 'self approved';
  exception when others then if sqlerrm not like 'An independent%' then raise; end if; end;
  begin
    perform hp_sandbox.as_staff('c','return',job||'{"version":2,"note":"Fix"}',lead_key); raise exception 'lead without grant';
  exception when others then if sqlerrm not like 'An independent%' then raise; end if; end;
  perform hp_sandbox.as_staff('a','grant','{"person":"c","reach":"team","planner":false,"reviewer":true}',admin_key);
  perform hp_sandbox.as_staff('c','return',job||'{"version":2,"note":"Fix"}',lead_key);
  perform hp_sandbox.as_staff('b','claim',job||'{"version":3,"submitted":"2026-01-07"}',employee_key);
  perform hp_sandbox.as_staff('c','approve',job||'{"version":4,"finished":"2026-01-07","credit":20,"rounds":2}',lead_key);
  begin
    perform hp_sandbox.as_staff('c','approve',job||'{"version":4}',lead_key); raise exception 'double approve';
  exception when others then if sqlerrm not like 'This job changed%' then raise; end if; end;
  perform hp_sandbox.as_staff('c','redline',job||'{"version":5,"note":"Client update","redline":"scope"}',lead_key);
  doc:=hp_sandbox.as_staff('b','read',period,employee_key);
  assert (doc#>>'{jobs,0,credit}')::int=20 and jsonb_array_length(doc->'history')=6;
  assert (doc#>>'{groups,0,earned}')::numeric=20 and (doc#>>'{groups,0,errors}')::int=0;
  perform hp_sandbox.as_staff('c','redline',job||'{"version":6,"note":"Missed load","redline":"major"}',lead_key);
  assert (hp_sandbox.as_staff('b','read',period,employee_key)#>>'{groups,0,errors}')::int=1;
  perform hp_sandbox.as_staff('a','reopen',job||'{"version":7,"note":"Adjustment"}',admin_key);
  assert (hp_sandbox.as_staff('b','read',period,employee_key)#>>'{groups,0,earned}')::numeric=0;
  perform hp_sandbox.as_staff('a','intake',job||'{"team":"t","id":"aaaabbbb-0000-0000-0000-000000000010","budget":8}',admin_key);
  perform hp_sandbox.as_staff('a','grant','{"person":"b","reach":"self","planner":true,"reviewer":false}',admin_key);
  doc:=hp_sandbox.as_staff('b','read',period,employee_key);
  assert jsonb_array_length(doc->'intake')=0 and jsonb_array_length(doc->'teams')=0;
  insert into larsa_hours.history(actor,person,job_id,action,detail) values
    ('a','d',(job->>'id')::uuid,'assign','{}'),('b','b',(job->>'id')::uuid,'intake','{}');
  assert jsonb_array_length(hp_sandbox.as_staff('b','read',period,employee_key)->'history')=jsonb_array_length(doc->'history');
  job:=job||'{"id":"aaaabbbb-0000-0000-0000-000000000011","source":"aaaabbbb-0000-0000-0000-000000000010","milestone":"Detail","budget":5}';
  perform hp_sandbox.as_staff('a','assign',job,admin_key);
  assert (hp_sandbox.as_staff('c','read',period,lead_key)#>>'{intake,0,remaining}')::numeric=3;
  assert jsonb_array_length(hp_sandbox.as_staff('d','read',period,other_key)->'intake')=0;
  begin
    perform hp_sandbox.as_staff('a','assign',job||'{"person":"c","id":"aaaabbbb-0000-0000-0000-000000000012"}',admin_key);
    raise exception 'overbooked split';
  exception when others then if sqlerrm not like 'This exceeds%' then raise; end if; end;
  perform hp_sandbox.as_staff('a','cancel',job||'{"version":1,"note":"Reassign"}',admin_key);
  assert (hp_sandbox.as_staff('c','read',period,lead_key)#>>'{intake,0,remaining}')::numeric=8;

  -- Revoke a fully delegated account while its authenticated tab is open.
  perform hp_sandbox.as_staff('a','grant','{"person":"d","reach":"company","planner":true,"reviewer":true,"claimer":true}',admin_key);
  doc:=hp_sandbox.as_staff('d','read',period,other_key);
  assert jsonb_array_length(doc->'people')=4 and doc @> '{"admin":false,"plan":true,"review":true,"claim":true}';
  assert doc->'grants'='[]'::jsonb;
  perform hp_sandbox.expect_rejected('d',other_key,'grant','{"person":"b","reach":"company"}','Hours owner access required.');
  perform hp_sandbox.as_staff('a','revoke','{"person":"d"}',admin_key);
  assert hp_sandbox.as_staff('d','visibility','{}',other_key) @> '{"enabled":false,"admin":false}';
  perform hp_sandbox.expect_denied('d',other_key,'HOURS_PRIVATE');
  perform hp_sandbox.expect_rejected('d',other_key,'assign',job,'HOURS_PRIVATE');
  doc:=hp_sandbox.as_staff('a','permissions','{}',admin_key);
  assert jsonb_array_length(doc->'grants')=2 and not (doc->'grants' @> '[{"person":"d"}]');

  -- Close a week for routine entry, preserve private drafts, require late-entry reasons.
  perform hp_sandbox.expect_rejected('b',employee_key,'draft','{}','Claim access required.');
  perform hp_sandbox.as_staff('a','grant','{"person":"b","reach":"self","claimer":true}',admin_key);
  perform hp_sandbox.expect_rejected('b',employee_key,'close_week','{}','Hours owner access required.');
  perform hp_sandbox.as_staff('a','close_week','{"starts":"2026-01-03","note":"Reporting cutoff"}',admin_key);
  job:='{"draftKey":"adad0000-0000-0000-0000-000000000001","person":"a","id":"adad0000-0000-0000-0000-000000000002",
    "job":"W-1","milestone":"Connection design","planned":"2026-01-03","due":"2026-01-04","submitted":"2026-01-06",
    "spent":7.5,"budget":8,"credit":60,"rounds":7,"work_type":"Analysis","discipline":"Steel","client_code":"QA"}';
  perform hp_sandbox.as_staff('b','draft',job,employee_key);
  assert jsonb_array_length(hp_sandbox.as_staff('b','read',period,employee_key)->'drafts')=1;
  assert hp_sandbox.as_staff('a','read',period,admin_key)->'drafts'='[]';
  job:=job||jsonb_build_object('draft_id',job->>'draftKey');
  perform hp_sandbox.expect_rejected('b',employee_key,'entry',job,'Explain the entry for this closed week.');
  perform hp_sandbox.as_staff('b','entry',job||'{"late_reason":"Late evidence"}',employee_key);
  assert hp_sandbox.as_staff('b','read',period,employee_key)->'drafts'='[]';
  assert exists(select 1 from larsa_hours.jobs j where j.job='W-1' and j.person='b' and employee_entry and
    credit is null and rounds=0 and spent=7.5 and status='claimed');
  job:=job||'{"version":1,"credit":8,"rounds":1,"finished":"2026-01-06"}';
  perform hp_sandbox.expect_rejected('b',employee_key,'approve',job,'An independent authorized reviewer is required.');
  perform hp_sandbox.expect_rejected('c',lead_key,'approve',job,'Confirm the original deadline and explain changes.');
  -- Custom measures have no effect on earned credit, rounds or deadlines.
  perform hp_sandbox.expect_rejected('c',lead_key,'add_indicator','{}','Hours owner access required.');
  perform hp_sandbox.as_staff('a','add_indicator','{"name":"Coordination","id":"feee0000-0000-0000-0000-000000000001"}',admin_key);
  assert jsonb_array_length(hp_sandbox.as_staff('b','read',period,employee_key)->'indicators')=1;
  job:=job||'{"confirmed_due":"2026-01-05","note":"Confirmed deadline","ratings":{"feee0000-0000-0000-0000-000000000001":"good"}}';
  perform hp_sandbox.as_staff('c','approve',job,lead_key);
  assert exists(select 1 from larsa_hours.jobs j where j.job='W-1' and ratings->>'feee0000-0000-0000-0000-000000000001'='good');
  job:=job||'{"version":2,"note":"Coordination follow-up","ratings":{"feee0000-0000-0000-0000-000000000001":"watch"}}';
  perform hp_sandbox.expect_rejected('b',employee_key,'rate',job,'An independent authorized reviewer is required.');
  perform hp_sandbox.expect_rejected('c',lead_key,'rate',job||'{"ratings":{"fake":"good"}}','Use an active indicator and a valid rating.');
  perform hp_sandbox.expect_rejected('c',lead_key,'rate',job||'{"ratings":{"feee0000-0000-0000-0000-000000000001":"orange"}}','Use an active indicator and a valid rating.');
  perform hp_sandbox.as_staff('c','rate',job,lead_key);
  assert exists(select 1 from larsa_hours.jobs j where j.job='W-1' and ratings->>'feee0000-0000-0000-0000-000000000001'='watch' and rounds=1 and credit=8 and due='2026-01-05' and finished='2026-01-06');
  assert jsonb_array_length(hp_sandbox.as_staff('b','read',period,employee_key)->'coreIndicators')=3;
  perform hp_sandbox.expect_rejected('c',lead_key,'edit_indicator','{}','Hours owner access required.');
  perform hp_sandbox.expect_rejected('a',admin_key,'edit_indicator','{"id":"quality","name":"Review","revision":1,"categories":[{"id":"a","label":"Met","until":0,"color":"#00ffaa"},{"id":"b","label":"Late","color":"#cc3300"}]}','Use increasing whole numbers for the upper limits.');
  perform hp_sandbox.expect_rejected('a',admin_key,'edit_indicator','{"id":"client","name":"Review","revision":1,"categories":[{"id":"b","label":"Late","color":"#cc3300","codes":["scope"]}]}','Assign each client outcome exactly once.');
  perform hp_sandbox.expect_rejected('a',admin_key,'edit_indicator','{"id":"client","name":"Review","revision":1,"categories":[{"id":"b","label":"Late","color":"bad"}]}','Use unique category labels and valid colors.');
  perform hp_sandbox.as_staff('a','edit_indicator','{"id":"delivery","name":"Deadline","revision":1,"categories":[{"id":"a","label":"Met","until":0,"color":"#00ffaa"},{"id":"b","label":"Late","color":"#cc3300"}]}',admin_key);
  assert hp_sandbox.as_staff('b','read',period,employee_key)#>>'{coreIndicators,0,categories,0,label}'='Met';
  perform hp_sandbox.expect_rejected('a',admin_key,'edit_indicator','{"id":"delivery","name":"Deadline","revision":1,"categories":[{"id":"a","label":"Met","until":0,"color":"#00ffaa"},{"id":"b","label":"Late","color":"#cc3300"}]}','Indicator settings changed. Refresh before editing.');
  perform hp_sandbox.as_staff('a','edit_indicator','{"id":"feee0000-0000-0000-0000-000000000001","name":"Review","revision":1,"categories":[{"id":"new-choice","label":"Excellent","color":"#aabbcc"}]}',admin_key);
  assert hp_sandbox.as_staff('b','read',period,employee_key)#>'{indicators,0,retired}' @> '[{"id":"watch"}]'::jsonb;
  perform hp_sandbox.expect_rejected('c',lead_key,'rate',job||'{"version":3}','Use an active indicator and a valid rating.');
  perform hp_sandbox.as_staff('c','rate',job||'{"version":3,"ratings":{"feee0000-0000-0000-0000-000000000001":"new-choice"}}',lead_key);
  assert exists(select 1 from larsa_hours.jobs j where j.job='W-1' and ratings->>'feee0000-0000-0000-0000-000000000001'='new-choice' and credit=8 and rounds=1);
  perform hp_sandbox.as_staff('a','set_indicator','{"id":"quality","active":false}',admin_key);
  perform hp_sandbox.as_staff('a','set_indicator','{"id":"client","active":false}',admin_key);
  perform hp_sandbox.as_staff('a','set_indicator','{"id":"feee0000-0000-0000-0000-000000000001","active":false}',admin_key);
  perform hp_sandbox.expect_rejected('a',admin_key,'set_indicator','{"id":"delivery","active":false}','Keep at least one indicator active.');
  perform hp_sandbox.expect_rejected('c',lead_key,'rate',job||'{"version":4}','Use an active indicator and a valid rating.');
  perform hp_sandbox.as_staff('a','open_week','{"starts":"2026-01-03","note":"Corrections"}',admin_key);
  job:='{"job":"W-2","milestone":"Tower","planned":"2026-01-03","due":"2026-01-09","team":"t","budget":20,"id":"adad0000-0000-0000-0000-000000000003"}';
  perform hp_sandbox.as_staff('a','intake',job,admin_key);
  job:=job||jsonb_build_object('source',job->>'id')||'{"parts":[{"id":"adad0000-0000-0000-0000-000000000004","person":"b","milestone":"Frame","budget":12},{"id":"adad0000-0000-0000-0000-000000000005","person":"c","milestone":"Concrete","budget":9}]}';
  perform hp_sandbox.expect_rejected('a',admin_key,'distribute',job,'This exceeds the remaining job hours. Refresh the plan.');
  assert not exists(select 1 from larsa_hours.jobs j where j.job='W-2');
  perform hp_sandbox.as_staff('a','distribute',jsonb_set(job,'{parts,1,budget}','8'),admin_key);
  perform hp_sandbox.as_staff('b','claim','{"id":"adad0000-0000-0000-0000-000000000004","version":1,"requested":7,"submitted":"2026-01-07","spent":6.5}',employee_key);
  assert (select sum(budget) from larsa_hours.jobs j where j.job='W-2')=20;
  assert exists(select 1 from larsa_hours.jobs j where j.job='W-2' and person='b' and budget=5 and status='assigned');
  assert exists(select 1 from larsa_hours.jobs j where j.job='W-2' and person='b' and budget=7 and status='claimed');

  -- A valid credential on one login does not authorize another login of
  -- the same browser. Exchanging a second proof invalidates the first.
  perform set_config('hp_sandbox.login',hp_sandbox.sid('c')::text,true);
  begin
    perform public.performance_hours('b','read',period,employee_key);
    raise exception 'wrong login accepted';
  exception when others then if sqlerrm<>'HOURS_VERIFY' then raise; end if; end;
  other_key:=hp_sandbox.test_login('b');
  perform hp_sandbox.expect_denied('b',employee_key);
  employee_key:=other_key;
  perform hp_sandbox.as_staff('b','read',period,employee_key);
  assert public.hours_login_start(hp_sandbox.uid(),'b',hp_sandbox.sid('missing')) is null;
  assert not public.hours_login_finish(hp_sandbox.uid(),'b',hp_sandbox.sid('b'),'stale',repeat('a',64));
  assert not public.hours_login_finish(hp_sandbox.uid(),'b',hp_sandbox.sid('b'),'fixture-only-verifier-b','short');

  -- Policy checks are read-only and apply even when a previously accepted
  -- proof is presented again. The privileged and staff clocks differ.
  update hp_sandbox.user_verification set last_periodic_email_verified_at=now()-interval '60 hours';
  perform hp_sandbox.expect_denied('a',admin_key,'HOURS_POLICY');
  perform hp_sandbox.as_staff('b','read',period,employee_key);
  update hp_sandbox.user_verification set last_periodic_email_verified_at=null where user_id='b';
  perform hp_sandbox.expect_denied('b',employee_key,'HOURS_POLICY');
  update hp_sandbox.user_verification set verification_exempt=true where user_id='b';
  perform hp_sandbox.as_staff('b','read',period,employee_key);
  assert (select last_periodic_email_verified_at is null from hp_sandbox.user_verification where user_id='b');
  update hp_sandbox.auth_policy set interval_unit='business_days',engineer_hours=2;
  update hp_sandbox.user_verification set last_periodic_email_verified_at=now()-interval '14 days',verification_exempt=false;
  perform hp_sandbox.expect_denied('b',employee_key,'HOURS_POLICY');
  update hp_sandbox.auth_policy set enabled=false;
  perform hp_sandbox.as_staff('b','read',period,employee_key);
  update hp_sandbox.user_verification set last_periodic_email_verified_at=now();
  update hp_sandbox.auth_policy set enabled=true;

  update hp_sandbox.staff_accounts set record=record||'{"password":"new-fixture-verifier"}'::jsonb where uid='b';
  perform hp_sandbox.expect_denied('b',employee_key);
  update hp_sandbox.browser_sessions set not_after=now()-interval '1 second' where id=hp_sandbox.sid('c');
  perform hp_sandbox.expect_denied('c',lead_key);
  assert public.hours_login_start(hp_sandbox.uid(),'c',hp_sandbox.sid('c')) is null;
  perform hp_sandbox.as_staff('a','logout','{}',employee_key);
  perform hp_sandbox.as_staff('a','read',period,admin_key);
  perform hp_sandbox.as_staff('a','logout','{}',admin_key);
  perform hp_sandbox.expect_denied('a',admin_key);
end $$;
select 'passed' as hours_fixture;
rollback;
