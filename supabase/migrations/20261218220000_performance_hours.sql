-- Isolated hours ledger. No grants on the base tables, no changes to points,
-- attendance, schedules or payroll. Dates are business dates, not UTC instants.
create schema larsa_hours;
revoke all on schema larsa_hours from public, anon, authenticated;
create table larsa_hours.access (
  person text primary key, reach text not null check (reach in ('self','team','department','company')),
  planner boolean not null, reviewer boolean not null
);
create table larsa_hours.capacity (
  person text not null, starts date not null, single_week boolean not null,
  hours numeric not null check (hours between 0 and 168), reason text not null,
  primary key(person,starts,single_week)
);
create table larsa_hours.jobs (
  id uuid primary key, person text not null, job text not null, milestone text not null,
  planned date not null, due date not null, budget numeric not null check (budget>0 and budget<=168),
  status text not null default 'assigned' check(status in ('assigned','claimed','returned','approved','cancelled')),
  version integer not null default 1, submitted date, finished date, credit numeric,
  rounds int not null default 0, redline text, note text, evidence text,
  check (credit between 0 and budget), check (rounds between 0 and 100),
  check ((status='approved')=(credit is not null and finished is not null))
);
create unique index hours_unique_milestone on larsa_hours.jobs(person,lower(job),lower(milestone),planned)
  where status <> 'cancelled';
create index hours_by_date on larsa_hours.jobs(person,finished);
create table larsa_hours.history (
  seq bigint generated always as identity primary key, at timestamptz not null default clock_timestamp(),
  actor text not null, person text not null, job_id uuid, action text not null, detail jsonb not null
);
create index hours_by_job on larsa_hours.history(job_id,seq);
create table larsa_hours.sessions (
  browser uuid not null, person text not null, email text not null, digest bytea primary key,
  expires timestamptz not null
);
revoke all on all tables in schema larsa_hours from public, anon, authenticated;

-- Calendar proration at month boundaries. A one-week exception overrides the
-- contract, including a zero-hour week. A full week always sums to its budget.
create function larsa_hours.paid(who text, d1 date, d2 date) returns numeric
language sql stable set search_path='' as $$
  select sum(coalesce((select c.hours from larsa_hours.capacity c
    where c.person=who and c.starts<=d1+i and (not c.single_week or d1+i<c.starts+7)
    order by c.single_week desc,c.starts desc limit 1),40))/7
  from generate_series(0,d2-d1) i
$$;

-- A sold job may be divided into multiple assignments. The unallocated
-- remainder is computed from the non-cancelled assignments under a row lock.
create table larsa_hours.demand (
  id uuid primary key, team text not null, job text not null, milestone text not null,
  planned date not null, due date not null, budget numeric not null check(budget>0 and budget<=100000),
  cancelled boolean not null default false, creator text not null
);
create unique index hours_intake on larsa_hours.demand(team,lower(job),lower(milestone),planned) where not cancelled;
alter table larsa_hours.jobs add column source uuid references larsa_hours.demand;
create index hours_source on larsa_hours.jobs(source);
revoke all on larsa_hours.demand from public,anon,authenticated;

-- Anonymous Supabase sessions represent devices. Require an in-memory,
-- staff-specific proof before returning any data or accepting any command.
create function public.performance_hours(p_person text, p_action text, p_input jsonb default '{}', p_proof text default '')
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  browser_id uuid := auth.uid();
  directory jsonb; staff jsonb; me jsonb; mail text; ticket text;
  challenge public.auth_codes%rowtype;
  elevated boolean; rights larsa_hours.access%rowtype; visible text[];
  target text := p_input->>'person'; item larsa_hours.jobs%rowtype;
  reason text := trim(coalesce(p_input->>'note','')); amount numeric;
  d1 date; d2 date; day0 int; dt date; result jsonb;
  local_today date := (now() at time zone 'Asia/Baghdad')::date;
  detail jsonb; key_id uuid; allowed_teams text[]; sold larsa_hours.demand%rowtype;
begin
  if browser_id is null then raise exception 'Sign in to continue.'; end if;
  select s.data into directory from public.app_state s where s.store_key='larsaStaffV8';
  select jsonb_agg(u) into staff from jsonb_array_elements(directory->'users') u
    where coalesce(u->>'enabled','true')='true' and coalesce(u->>'offboarded','false')='false'
      and coalesce(u->>'pendingApproval','false')='false' and coalesce(u->>'access','') not in ('Client','Viewer');
  select u into strict me from jsonb_array_elements(staff) u where u->>'id'=p_person;
  mail := lower(trim(me->>'email'));
  if nullif(mail,'') is null or (select count(*) from jsonb_array_elements(staff) u where lower(trim(u->>'email'))=mail)<>1 then
    raise exception 'An active, unique staff email is required.';
  end if;
  if not exists (select 1 from auth.users u where u.id=browser_id and
    (u.email is null or u.email='' or (lower(u.email)=mail and u.email_confirmed_at is not null))) then
    raise exception 'Staff session mismatch.';
  end if;
  if p_action='verify' then
    select * into challenge from public.auth_codes where email=mail and purpose='verify'
      order by created_at desc,id desc limit 1 for update;
    if not found or challenge.consumed_at is not null or challenge.expires_at is null or
      challenge.expires_at<=clock_timestamp() or coalesce(challenge.attempts,0)>=5 then
      return jsonb_build_object('error','Request a new verification code.');
    end if;
    if coalesce(p_input->>'code','') !~ '^[0-9]{6}$' or challenge.code is distinct from (p_input->>'code') then
      update public.auth_codes set attempts=coalesce(attempts,0)+1 where id=challenge.id;
      return jsonb_build_object('error','That code was not accepted.');
    end if;
    update public.auth_codes set consumed_at=clock_timestamp() where id=challenge.id;
    ticket := gen_random_uuid()::text || gen_random_uuid()::text;
    delete from larsa_hours.sessions where expires <= now() or (browser=browser_id and person=p_person);
    insert into larsa_hours.sessions values(browser_id,p_person,mail,sha256(convert_to(ticket,'UTF8')),now()+interval '8 hours');
    return jsonb_build_object('proof',ticket);
  end if;
  if not exists(select 1 from larsa_hours.sessions where browser=browser_id and person=p_person
    and email=mail and digest=sha256(convert_to(p_proof,'UTF8')) and expires>now()) then
    raise exception 'HOURS_VERIFY';
  end if;
  elevated := coalesce(me->>'access'='Super Admin',false);
  select * into rights from larsa_hours.access where person=p_person;
  select coalesce(week_start_day,6) into day0 from public.auth_policy limit 1;
  day0 := coalesce(day0,6);
  -- Team leads and department heads see capacity in their own organization.
  -- Assignment and review require separate grants even for a lead.
  with teams as (select t from jsonb_array_elements(directory->'org'->'teams') t),
  depts as (select d from jsonb_array_elements(directory->'org'->'departments') d)
  select array_agg(u->>'id') into visible from jsonb_array_elements(staff) u where
    elevated or u->>'id'=p_person or rights.reach='company'
    or (rights.reach='department' and nullif(me->>'department','')=u->>'department')
    or exists(select 1 from teams where ((t->'memberIds') ? (u->>'id') or (t->'leadIds') ? (u->>'id'))
      and ((t->'leadIds') ? p_person or (rights.reach='team' and (t->'memberIds') ? p_person)
      or exists(select 1 from depts where d->>'id'=t->>'departmentId' and (d->'headIds') ? p_person)))
    or exists(select 1 from depts where d->>'name'=u->>'department' and (d->'headIds') ? p_person);
  select array_agg(t->>'id') into allowed_teams from jsonb_array_elements(directory->'org'->'teams') t
    where elevated or rights.reach='company' or (t->'leadIds') ? p_person
      or ((t->'memberIds') ? p_person and rights.reach='team')
      or exists(select 1 from jsonb_array_elements(directory->'org'->'departments') d
        where d->>'id'=t->>'departmentId' and ((d->'headIds') ? p_person or
          (rights.reach='department' and d->>'name'=me->>'department')));
  if p_action='read' then
    d1:=(p_input->>'from')::date; d2:=(p_input->>'to')::date;
    if d1 is null or d2 is null or d2<d1 or d2-d1>365 or not isfinite(d1) or not isfinite(d2) then
      raise exception 'Choose a period of up to one year.';
    end if;
    with roster as materialized (
      select u->>'id' uid, nullif(u->>'department','') dept, larsa_hours.paid(u->>'id',d1,d2) paid
      from jsonb_array_elements(staff) u
    ), scores as (
      select r.*,coalesce(sum(j.credit),0) earned,count(j.id) done,
        count(j.id) filter(where j.finished<=j.due) timely,
        count(j.id) filter(where j.rounds=1) first_pass,
        count(j.id) filter(where j.redline in ('minor','major','critical')) errors
      from roster r left join larsa_hours.jobs j on j.person=r.uid and j.status='approved' and j.finished between d1 and d2
      group by r.uid,r.dept,r.paid
    ), cohorts as (
      select 'company' code,'Company' label,s.* from scores s
      union all select 'dept:'||dept,'Department · '||dept,s.* from scores s where dept is not null
      union all select 'team:'||(t->>'id'),'Team · '||(t->>'name'),s.* from scores s
        join lateral jsonb_array_elements(directory->'org'->'teams') t on
        (t->'memberIds') ? s.uid or (t->'leadIds') ? s.uid
    ), benchmarks as (
      select code,label,count(*) people,sum(paid) paid,sum(earned) earned,sum(done) done,sum(timely) timely,
        sum(first_pass) first_pass,sum(errors) errors,
        array_agg(uid) filter(where uid=any(visible)) ids
        from cohorts group by code,label having count(*)>=3 or bool_and(uid=any(visible))
    ), picked as materialized (
      select * from larsa_hours.jobs where person=any(visible) and
        (planned between d1 and d2 or finished between d1 and d2 or submitted between d1 and d2
          or (status in ('assigned','returned','claimed') and planned<=d2))
    )
    select jsonb_build_object(
      'teams',coalesce((select jsonb_agg(jsonb_build_object('id',t->>'id','name',t->>'name',
        'department',(select d->>'name' from jsonb_array_elements(directory->'org'->'departments') d where d->>'id'=t->>'departmentId'),
        'ids',(select jsonb_agg(u->>'id') from jsonb_array_elements(staff) u where u->>'id'=any(visible)
          and ((t->'memberIds') ? (u->>'id') or (t->'leadIds') ? (u->>'id')))))
        from jsonb_array_elements(directory->'org'->'teams') t where t->>'id'=any(allowed_teams)),'[]'),
      'intake',coalesce((select jsonb_agg(to_jsonb(q)||jsonb_build_object('remaining',q.budget-
          coalesce((select sum(x.budget) from larsa_hours.jobs x where x.source=q.id and x.status<>'cancelled'),0))
          order by q.due) from larsa_hours.demand q where q.team=any(allowed_teams) and not q.cancelled and q.planned between d1 and d2),'[]'),
      'admin',elevated,'plan',elevated or coalesce(rights.planner,false),'review',elevated or coalesce(rights.reviewer,false),
      'firstDay',day0,'people',(select jsonb_agg(jsonb_build_object('id',u->>'id','name',u->>'name','department',u->>'department','paid',r.paid)
        order by u->>'name') from jsonb_array_elements(staff) u join roster r on r.uid=u->>'id' where r.uid=any(visible)),
      'groups',coalesce((select jsonb_agg(b order by code) from benchmarks b),'[]'),
      'jobs',coalesce((select jsonb_agg(j order by j.due,j.job) from picked j),'[]'),
      'history',coalesce((select jsonb_agg(jsonb_build_object('id',h.job_id,'at',h.at,'action',h.action,'actor',
        coalesce((select u->>'name' from jsonb_array_elements(staff) u where u->>'id'=h.actor),'Former employee'),
        'detail',h.detail) order by h.seq) from larsa_hours.history h join picked j on j.id=h.job_id and j.person=h.person
          and h.action not in ('intake','withdraw')),'[]'),
      'grants',case when elevated then coalesce((select jsonb_agg(a) from larsa_hours.access a),'[]') else '[]'::jsonb end,
      'capacity',coalesce((select jsonb_agg(jsonb_build_object('person',c.person,'starts',c.starts,
        'single_week',c.single_week,'hours',c.hours) order by c.starts desc) from larsa_hours.capacity c where c.person=any(visible)),'[]')
    ) into result;
    return result;
  end if;
  if length(reason)>800 then raise exception 'Use up to 800 characters.'; end if;
  if p_action in ('intake','withdraw') then
    if not (elevated or coalesce(rights.planner,false)) then raise exception 'Planning access required.'; end if;
    key_id:=(p_input->>'id')::uuid;
    if p_action='withdraw' then
      select * into sold from larsa_hours.demand where id=key_id for update;
      if not found or not coalesce(sold.team=any(allowed_teams),false) or reason='' or
         exists(select 1 from larsa_hours.jobs where source=key_id and status<>'cancelled') then
        raise exception 'Only unallocated work in your scope may be withdrawn with a reason.';
      end if;
      update larsa_hours.demand set cancelled=true where id=key_id returning * into sold;
    else
      amount:=(p_input->>'budget')::numeric; d1:=(p_input->>'planned')::date; dt:=(p_input->>'due')::date;
      if not coalesce((p_input->>'team')=any(allowed_teams),false) or mod(amount,0.25)<>0 or
        coalesce(length(trim(p_input->>'job')),0) not between 1 and 60 or
        coalesce(length(trim(p_input->>'milestone')),0) not between 1 and 160 or
        dt<d1 or not isfinite(dt) or not isfinite(d1) then raise exception 'Check job, team, dates and hours.'; end if;
      insert into larsa_hours.demand(id,team,job,milestone,planned,due,budget,creator)
        values(key_id,p_input->>'team',trim(p_input->>'job'),trim(p_input->>'milestone'),d1,dt,amount,p_person)
        returning * into sold;
    end if;
    insert into larsa_hours.history(actor,person,job_id,action,detail) values(p_person,p_person,key_id,p_action,to_jsonb(sold)||jsonb_build_object('note',reason));
    return jsonb_build_object('ok',true);
  end if;
  if p_action in ('claim','return','approve','redline','cancel','revise','reopen') then
    key_id:=(p_input->>'id')::uuid;
    select * into item from larsa_hours.jobs where id=key_id for update;
    if not found or item.version is distinct from (p_input->>'version')::integer then
      raise exception 'This job changed. Refresh before continuing.';
    end if;
    target:=item.person;
  end if;
  if target is null or not (target=any(visible)) then raise exception 'Outside your scope.'; end if;
  if p_action in ('grant','capacity') then
    if not elevated then raise exception 'Only a Super Admin can change these settings.'; end if;
    if p_action='grant' then
      insert into larsa_hours.access values(target,p_input->>'reach',(p_input->>'planner')::boolean,(p_input->>'reviewer')::boolean)
        on conflict(person) do update set reach=excluded.reach,planner=excluded.planner,reviewer=excluded.reviewer;
      select to_jsonb(a) into detail from larsa_hours.access a where person=target;
    else
      dt:=(p_input->>'starts')::date;
      amount:=(p_input->>'hours')::numeric;
      if extract(dow from dt) is distinct from day0::numeric or length(reason)=0 or mod(amount,0.25)<>0 then
        raise exception 'Choose a week start, quarter-hour schedule and reason.';
      end if;
      insert into larsa_hours.capacity values(target,dt,(p_input->>'single_week')::boolean,amount,reason)
        on conflict(person,starts,single_week) do update set hours=excluded.hours,reason=excluded.reason;
      detail:=jsonb_build_object('starts',dt,'hours',amount,'note',reason,'single_week',p_input->'single_week');
    end if;
  elsif p_action in ('assign','cancel','revise') then
    if not (elevated or coalesce(rights.planner,false)) or (target=p_person and not elevated) then
      raise exception 'Assignment authority required.';
    end if;
    if p_action<>'assign' and (item.status not in ('assigned','returned') or reason='') then
      raise exception 'Only open work may be changed. Give a reason.';
    end if;
    if p_action='cancel' then
      update larsa_hours.jobs set status='cancelled',note=reason,version=version+1 where id=key_id returning * into item;
    else
      amount:=(p_input->>'budget')::numeric;
      dt:=(p_input->>'due')::date; d1:=(p_input->>'planned')::date;
      if coalesce(length(trim(p_input->>'job')),0) not between 1 and 60 or
         coalesce(length(trim(p_input->>'milestone')),0) not between 1 and 160 or
         mod(amount,0.25)<>0 or dt<d1 or not isfinite(dt) or not isfinite(d1) then
        raise exception 'Check the job, deliverable, quarter-hour budget and dates.';
      end if;
      if p_action='assign' then
        key_id:=(p_input->>'id')::uuid;
        item.source:=(p_input->>'source')::uuid;
      end if;
      if item.source is not null then
        select * into sold from larsa_hours.demand where id=item.source for update;
        if not found or sold.cancelled or not coalesce(sold.team=any(allowed_teams),false)
          or not exists (select 1 from jsonb_array_elements(directory->'org'->'teams') t where
            t->>'id'=sold.team and ((t->'memberIds') ? target or (t->'leadIds') ? target))
          or d1<>sold.planned or dt<>sold.due or trim(p_input->>'job')<>sold.job then
          raise exception 'Assign to this team with the original job and dates.';
        end if;
        if amount+coalesce((select sum(budget) from larsa_hours.jobs where source=sold.id and status<>'cancelled' and id<>key_id),0)>sold.budget then
          raise exception 'This exceeds the remaining job hours. Refresh the plan.';
        end if;
      end if;
      if p_action='assign' then
        insert into larsa_hours.jobs(id,person,job,milestone,planned,due,budget,note,source)
          values(key_id,target,trim(p_input->>'job'),trim(p_input->>'milestone'),d1,dt,amount,reason,item.source) returning * into item;
      else
        update larsa_hours.jobs set job=trim(p_input->>'job'),milestone=trim(p_input->>'milestone'),
          planned=d1,due=dt,budget=amount,note=reason,version=version+1 where id=key_id returning * into item;
      end if;
    end if;
  elsif p_action='claim' then
    dt:=(p_input->>'submitted')::date;
    if target<>p_person or item.status not in ('assigned','returned') or dt is null or not isfinite(dt)
      or dt>local_today or dt<item.planned or dt<item.submitted then
      raise exception 'Claim your open work using a valid completion date.';
    end if;
    update larsa_hours.jobs set submitted=dt,status='claimed',evidence=reason,version=version+1
      where id=key_id returning * into item;
  elsif p_action in ('approve','return','redline','reopen') then
    if target=p_person or not (elevated or coalesce(rights.reviewer,false)) then
      raise exception 'An independent authorized reviewer is required.';
    end if;
    if p_action='redline' then
      if item.status<>'approved' or reason='' or coalesce(p_input->>'redline','') not in ('scope','minor','major','critical','cleared') then
        raise exception 'Classify the client feedback and explain the decision.';
      end if;
      update larsa_hours.jobs set redline=p_input->>'redline',note=reason,version=version+1 where id=key_id returning * into item;
    elsif p_action='reopen' then
      if not elevated or item.status<>'approved' or reason='' then raise exception 'Only an administrator can reopen an approval with a reason.'; end if;
      update larsa_hours.jobs set status='claimed',finished=null,credit=null,rounds=greatest(0,rounds-1),note=reason,version=version+1 where id=key_id returning * into item;
    elsif item.status<>'claimed' then raise exception 'Review requires a submitted claim.';
    elsif p_action='return' then
      if reason='' then raise exception 'Explain what needs correcting.'; end if;
      update larsa_hours.jobs set status='returned',rounds=rounds+1,note=reason,version=version+1 where id=key_id returning * into item;
    else
      dt:=(p_input->>'finished')::date;
      amount:=(p_input->>'credit')::numeric;
      if dt is null or dt<item.planned or dt>local_today or amount is null or mod(amount,0.25)<>0 or
        (p_input->>'rounds')::int is null or (p_input->>'rounds')::int<=item.rounds or
        ((dt<>item.submitted or amount<>item.budget or (p_input->>'rounds')::int<>item.rounds+1) and reason='') then
        raise exception 'Confirm completion, hours and check count. Explain any adjustment.';
      end if;
      update larsa_hours.jobs set status='approved',credit=amount,finished=dt,rounds=(p_input->>'rounds')::int,
        note=reason,version=version+1 where id=key_id returning * into item;
    end if;
  else raise exception 'Unknown hours action.';
  end if;
  insert into larsa_hours.history(actor,person,job_id,action,detail)
    values(p_person,target,key_id,p_action,coalesce(detail,to_jsonb(item)));
  return jsonb_build_object('ok',true);
end;
$$;
revoke all on function public.performance_hours(text,text,jsonb,text) from public,anon;
grant execute on function public.performance_hours(text,text,jsonb,text) to authenticated;
