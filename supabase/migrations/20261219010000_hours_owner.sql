-- Only the pinned Larsa Control account manages this private rollout.
-- An ordinary platform role never confers access. Preserve earlier rows
-- without enabling them until the owner explicitly grants access again.
alter table larsa_hours.access
  add column claimer boolean not null default false,
  add column enabled boolean not null default false;

create or replace function larsa_hours.performance_hours(p_person text, p_action text, p_input jsonb default '{}', p_proof text default '')
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  browser_id uuid := auth.uid();
  directory jsonb; staff jsonb; me jsonb; mail text;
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
      and coalesce(u->>'recycled','false')='false'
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
  if not exists(select 1 from larsa_hours.sessions where browser=browser_id and person=p_person
    and email=mail and digest=sha256(convert_to(p_proof,'UTF8')) and expires>now()) then
    raise exception 'HOURS_VERIFY';
  end if;
  elevated := p_person='u1' and mail='ajumaah@larsaeng.com';
  select * into rights from larsa_hours.access where person=p_person and enabled for share;
  if p_action='visibility' then
    return jsonb_build_object('enabled',elevated or rights.person is not null,'admin',elevated);
  end if;
  if not elevated and rights.person is null then raise exception 'HOURS_PRIVATE'; end if;
  if p_action in ('grant','revoke','permissions','capacity') and not elevated then
    raise exception 'Hours owner access required.';
  end if;
  if p_action='permissions' then
    return jsonb_build_object('grants',coalesce((select jsonb_agg(a order by person) from larsa_hours.access a where enabled),'[]'));
  end if;
  if p_action in ('grant','revoke') then
    if target=p_person then raise exception 'Owner access is permanent.'; end if;
    if p_action='revoke' then
      -- An offboarded employee must also be removable.
      delete from larsa_hours.access where person=target returning * into rights;
      if not found then raise exception 'Access already removed.'; end if;
    else
      if not exists(select 1 from jsonb_array_elements(staff) u where u->>'id'=target) then
        raise exception 'Choose an active employee.';
      end if;
      insert into larsa_hours.access(person,reach,planner,reviewer,claimer,enabled)
        values(target,p_input->>'reach',coalesce((p_input->>'planner')::boolean,false),
          coalesce((p_input->>'reviewer')::boolean,false),coalesce((p_input->>'claimer')::boolean,false),true)
        on conflict(person) do update set reach=excluded.reach, planner=excluded.planner,
          reviewer=excluded.reviewer, claimer=excluded.claimer, enabled=true returning * into rights;
    end if;
    insert into larsa_hours.history(actor,person,action,detail) values(p_person,target,p_action,to_jsonb(rights));
    return jsonb_build_object('ok',true);
  end if;
  if p_action='claim' and not (elevated or rights.claimer) then raise exception 'Claim access required.'; end if;
  select coalesce(week_start_day,6) into day0 from public.auth_policy limit 1;
  day0 := coalesce(day0,6);
  -- Lead and head titles never expand the scope chosen in User Setup.
  select array_agg(t->>'id') into allowed_teams from jsonb_array_elements(directory->'org'->'teams') t
    where elevated or rights.reach='company'
      or (rights.reach='team' and ((t->'leadIds') ? p_person or (t->'memberIds') ? p_person))
      or (rights.reach='department' and exists(select 1 from jsonb_array_elements(directory->'org'->'departments') d
        where d->>'id'=t->>'departmentId' and d->>'name'=nullif(me->>'department','')));
  select array_agg(u->>'id') into visible from jsonb_array_elements(staff) u where
    elevated or u->>'id'=p_person or rights.reach='company'
    or (rights.reach='department' and nullif(me->>'department','')=u->>'department')
    or (rights.reach='team' and exists(select 1 from jsonb_array_elements(directory->'org'->'teams') t
      where t->>'id'=any(allowed_teams) and ((t->'memberIds') ? (u->>'id') or (t->'leadIds') ? (u->>'id'))));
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
      'admin',elevated,'claim',elevated or coalesce(rights.claimer,false),'plan',elevated or coalesce(rights.planner,false),'review',elevated or coalesce(rights.reviewer,false),
      'firstDay',day0,'people',(select jsonb_agg(jsonb_build_object('id',u->>'id','name',u->>'name','department',u->>'department','paid',r.paid)
        order by u->>'name') from jsonb_array_elements(staff) u join roster r on r.uid=u->>'id' where r.uid=any(visible)),
      'groups',coalesce((select jsonb_agg(b order by code) from benchmarks b),'[]'),
      'jobs',coalesce((select jsonb_agg(j order by j.due,j.job) from picked j),'[]'),
      'history',coalesce((select jsonb_agg(jsonb_build_object('id',h.job_id,'at',h.at,'action',h.action,'actor',
        coalesce((select u->>'name' from jsonb_array_elements(staff) u where u->>'id'=h.actor),'Former employee'),
        'detail',h.detail) order by h.seq) from larsa_hours.history h join picked j on j.id=h.job_id and j.person=h.person
          and h.action not in ('intake','withdraw')),'[]'),
      'grants','[]'::jsonb,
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
  if p_action='capacity' then
      dt:=(p_input->>'starts')::date;
      amount:=(p_input->>'hours')::numeric;
      if extract(dow from dt) is distinct from day0::numeric or length(reason)=0 or mod(amount,0.25)<>0 then
        raise exception 'Choose a week start, quarter-hour schedule and reason.';
      end if;
      insert into larsa_hours.capacity values(target,dt,(p_input->>'single_week')::boolean,amount,reason)
        on conflict(person,starts,single_week) do update set hours=excluded.hours,reason=excluded.reason;
      detail:=jsonb_build_object('starts',dt,'hours',amount,'note',reason,'single_week',p_input->'single_week');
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
revoke all on function larsa_hours.performance_hours(text,text,jsonb,text) from public,anon,authenticated;
