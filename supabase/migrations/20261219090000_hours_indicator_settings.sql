-- The three derived measures and owner-defined reviewer scales share one editor.
-- Stable category IDs keep previous decisions readable after relabeling or removal.
alter table larsa_hours.indicators
  add column source text unique check(source in ('delivery','quality','client')),
  add column revision integer not null default 1,
  add column categories jsonb not null default '[{"id":"good","label":"Good","color":"#8CDEB6"},{"id":"info","label":"Standard","color":"#9FC7FC"},{"id":"watch","label":"Needs attention","color":"#FFDB70"},{"id":"risk","label":"Poor","color":"#FF9292"}]',
  add column retired jsonb not null default '[]';
insert into larsa_hours.indicators (id,source,name,categories) values
  (gen_random_uuid(),'delivery','Delivery time','[{"id":"early","label":"Early","color":"#8CDEB6","until":-1},{"id":"ontime","label":"On time","color":"#8CDEB6","until":0},{"id":"late","label":"1d late","color":"#FFDB70","until":1},{"id":"verylate","label":"2d late","color":"#FF9292","until":2},{"id":"delayed","label":"3d+ late","color":"#FF9292"}]'),
  (gen_random_uuid(),'quality','Work quality','[{"id":"first","label":"First pass","color":"#8CDEB6","until":1},{"id":"second","label":"Round 2","color":"#9FC7FC","until":2},{"id":"third","label":"Round 3","color":"#FFDB70","until":3},{"id":"fourth","label":"Round 4","color":"#FF9292","until":4},{"id":"many","label":"5+ rounds","color":"#FF9292"}]'),
  (gen_random_uuid(),'client','Client feedback','[{"id":"none","label":"No error","color":"#8CDEB6","codes":["none"]},{"id":"scope","label":"Scope change","color":"#9FC7FC","codes":["scope"]},{"id":"minor","label":"Minor","color":"#FFDB70","codes":["minor"]},{"id":"major","label":"Major","color":"#FF9292","codes":["major"]},{"id":"critical","label":"Critical","color":"#FF9292","codes":["critical"]},{"id":"cleared","label":"Cleared","color":"#8CDEB6","codes":["cleared"]}]');

create function larsa_hours.validate_categories(kind text, choices jsonb, retired jsonb)
returns void language plpgsql set search_path='' as $$
declare
  c jsonb; idx integer:=0; ids text[]:='{}'; labels text[]:='{}'; outcomes text[]:='{}';
  edge integer:=case when kind='quality' then 0 else -3651 end;
  feedback text; tag text;
begin
  if jsonb_typeof(choices) is distinct from 'array' or jsonb_array_length(choices) not between 1 and 50 or
      length(choices::text)>32000 then raise exception 'Use 1 to 50 categories.'; end if;
  for c in select value from jsonb_array_elements(choices) loop
    idx:=idx+1;
    tag:=c->>'label';
    if jsonb_typeof(c) is distinct from 'object' or jsonb_typeof(c->'id') is distinct from 'string'
       or coalesce(c->>'id','') !~ '^[a-z0-9-]{1,64}$' or (c->>'id')=any(ids)
       or exists(select 1 from jsonb_array_elements(retired) x where x->>'id'=c->>'id')
       or jsonb_typeof(c->'label') is distinct from 'string' or length(trim(tag)) not between 1 and 40
       or trim(regexp_replace(tag,'[[:space:]]+',' ','g'))<>tag or lower(tag)=any(labels)
       or coalesce(c->>'color','') !~ '^#[0-9a-fA-F]{6}$' then
      raise exception 'Use unique category labels and valid colors.';
    end if;
    ids:=array_append(ids,c->>'id'); labels:=array_append(labels,lower(tag));
    if kind in ('delivery','quality') and idx<jsonb_array_length(choices) then
      if jsonb_typeof(c->'until') is distinct from 'number' or coalesce(c->>'until','') !~ '^-?[0-9]{1,4}$'
         or (c->>'until')::int<=edge or (c->>'until')::int>(case when kind='quality' then 99 else 3650 end) then
        raise exception 'Use increasing whole numbers for the upper limits.';
      end if;
      edge:=(c->>'until')::int;
    elsif c?'until' then raise exception 'Unexpected category limit.';
    end if;
    if kind='client' then
      if jsonb_typeof(c->'codes') is distinct from 'array' or jsonb_array_length(c->'codes')=0 then
        raise exception 'Assign at least one feedback outcome to each category.';
      end if;
      for feedback in select value from jsonb_array_elements_text(c->'codes') loop
        if feedback is null or feedback not in ('none','scope','minor','major','critical','cleared') or feedback=any(outcomes)
          then raise exception 'Assign each client outcome exactly once.'; end if;
        outcomes:=array_append(outcomes,feedback);
      end loop;
    elsif c?'codes' then raise exception 'Unexpected feedback mapping.';
    end if;
    if c-array['id','label','color','until','codes']::text[]<>'{}'::jsonb then raise exception 'Invalid category fields.'; end if;
  end loop;
  if kind='client' and cardinality(outcomes)<>6 then raise exception 'Assign each client outcome exactly once.'; end if;
end $$;
revoke all on function larsa_hours.validate_categories(text,jsonb,jsonb) from public,anon,authenticated;

create or replace function larsa_hours.performance_hours(p_person text, p_action text, p_input jsonb default '{}', p_proof text default '')
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  browser_id uuid := auth.uid();
  metric larsa_hours.indicators%rowtype; rating_values jsonb; metric_name text;
  part jsonb; remaining_job larsa_hours.jobs%rowtype;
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
    return jsonb_build_object('enabled',elevated or rights.person is not null,'admin',elevated,
      'claim',elevated or coalesce(rights.claimer,false),'review',elevated or coalesce(rights.reviewer,false),
      'capacity',elevated or coalesce(rights.reach<>'self',false));
  end if;
  if not elevated and rights.person is null then raise exception 'HOURS_PRIVATE'; end if;
  if p_action in ('grant','revoke','permissions','capacity') and not elevated then
    raise exception 'Hours owner access required.';
  end if;
  if p_action in ('add_indicator','set_indicator','edit_indicator') then
    if not elevated then raise exception 'Hours owner access required.'; end if;
    -- Serialize scale edits so two tabs cannot turn off the last indicator together.
    lock table larsa_hours.indicators in share row exclusive mode;
    if p_action<>'add_indicator' then
      select * into metric from larsa_hours.indicators i where coalesce(i.source,i.id::text)=p_input->>'id' for update;
      if not found then raise exception 'Indicator unavailable.'; end if;
      if (p_action='edit_indicator' or p_input?'revision') and metric.revision is distinct from (p_input->>'revision')::int then
        raise exception 'Indicator settings changed. Refresh before editing.';
      end if;
    end if;
    if p_action in ('edit_indicator','add_indicator') then
      metric_name:=trim(regexp_replace(coalesce(p_input->>'name',''),'[[:space:]]+',' ','g'));
      if jsonb_typeof(p_input->'name') is distinct from 'string' or length(metric_name) not between 1 and 40 or
        exists(select 1 from larsa_hours.indicators x where lower(x.name)=lower(metric_name) and x.id is distinct from metric.id) then
        raise exception 'Choose a distinct indicator name of up to 40 characters.';
      end if;
    end if;
    if p_action='add_indicator' then
      key_id:=(p_input->>'id')::uuid;
      insert into larsa_hours.indicators(id,name) values(key_id,metric_name) returning * into metric;
    elsif p_action='set_indicator' then
      if jsonb_typeof(p_input->'active') is distinct from 'boolean' then raise exception 'Choose an indicator status.'; end if;
      if not (p_input->>'active')::boolean and not exists(select 1 from larsa_hours.indicators i where i.active and i.id<>metric.id) then
        raise exception 'Keep at least one indicator active.';
      end if;
      update larsa_hours.indicators set active=(p_input->>'active')::boolean,revision=revision+1 where id=metric.id returning * into metric;
    else
      perform larsa_hours.validate_categories(metric.source,p_input->'categories',metric.retired);
      if metric.source is null then
        select metric.retired||coalesce(jsonb_agg(c),'[]'::jsonb) into rating_values
          from jsonb_array_elements(metric.categories) c where not exists(
          select 1 from jsonb_array_elements(p_input->'categories') n where n->>'id'=c->>'id');
      else rating_values:='[]'; end if;
      update larsa_hours.indicators set name=metric_name, categories=p_input->'categories', retired=rating_values,
        revision=revision+1 where id=metric.id returning * into metric;
    end if;
    insert into larsa_hours.history(actor,person,action,detail) values(p_person,p_person,p_action,to_jsonb(metric));
    return jsonb_build_object('ok',true);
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
  if p_action in ('claim','entry','draft','discard') and not (elevated or rights.claimer) then raise exception 'Claim access required.'; end if;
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
      'coreIndicators',(select jsonb_agg(to_jsonb(i)||jsonb_build_object('id',i.source)
        order by case i.source when 'delivery' then 1 when 'quality' then 2 else 3 end) from larsa_hours.indicators i where i.source is not null),
      'indicators',coalesce((select jsonb_agg(i order by i.created_at,i.name) from larsa_hours.indicators i where i.source is null),'[]'),
      'jobs',coalesce((select jsonb_agg(j order by j.due,j.job) from picked j),'[]'),
      -- A compact annual breakdown for the authorized roster. Empty years
      -- are distinguished from observed years in the comparison.
      'annual',coalesce((select jsonb_agg(a) from (
        select j.person,extract(year from j.finished)::int yr,sum(j.credit) earned,count(*) done,
          count(*) filter(where j.finished<=j.due) timely,count(*) filter(where j.rounds=1) first_pass,
          count(*) filter(where j.redline in ('minor','major','critical')) errors
        from larsa_hours.jobs j where j.person=any(visible) and j.status='approved'
          and j.finished between make_date(extract(year from local_today)::int-3,1,1) and local_today
        group by j.person,extract(year from j.finished)::int
      ) a),'[]'),
      'history',coalesce((select jsonb_agg(jsonb_build_object('id',h.job_id,'at',h.at,'action',h.action,'actor',
        coalesce((select u->>'name' from jsonb_array_elements(staff) u where u->>'id'=h.actor),'Former employee'),
        'detail',h.detail) order by h.seq) from larsa_hours.history h join larsa_hours.jobs j on j.id=h.job_id and j.person=h.person and j.person=any(visible)
          and (exists(select 1 from picked k where k.id=j.id) or (h.at at time zone 'Asia/Baghdad')::date between d1 and d2)
          and h.action not in ('intake','withdraw')),'[]'),
      'grants','[]'::jsonb,
      'drafts',case when elevated or rights.claimer then coalesce((select jsonb_agg(d order by updated_at desc)
        from larsa_hours.drafts d where d.person=p_person),'[]') else '[]'::jsonb end,
      'locks',coalesce((select jsonb_agg(jsonb_build_object('starts',starts,'reason',cw.reason) order by starts desc)
        from larsa_hours.closed_weeks cw),'[]'),
      'capacity',coalesce((select jsonb_agg(jsonb_build_object('person',c.person,'starts',c.starts,
        'single_week',c.single_week,'hours',c.hours) order by c.starts desc) from larsa_hours.capacity c where c.person=any(visible)),'[]')
    ) into result;
    return result;
  end if;
  if length(reason)>800 then raise exception 'Use up to 800 characters.'; end if;
  if p_action in ('close_week','open_week') then
    if not elevated then raise exception 'Hours owner access required.'; end if;
    dt:=(p_input->>'starts')::date;
    if extract(dow from dt) is distinct from day0::numeric or reason='' then
      raise exception 'Choose a reporting week and enter a reason.';
    end if;
    if p_action='close_week' then
      insert into larsa_hours.closed_weeks(starts,reason,actor) values(dt,reason,p_person);
    else
      delete from larsa_hours.closed_weeks where starts=dt;
      if not found then raise exception 'Week already open.'; end if;
    end if;
    insert into larsa_hours.history(actor,person,action,detail) values(p_person,p_person,p_action,
      jsonb_build_object('starts',dt,'note',reason));
    return jsonb_build_object('ok',true);
  end if;
  if p_action='distribute' then
    -- Each row runs the same scope, membership and remaining-budget checks.
    -- A failed row rolls back the entire allocation.
    if not (elevated or coalesce(rights.planner,false)) then raise exception 'Planning access required.'; end if;
    if coalesce(jsonb_array_length(p_input->'parts'),0) not between 1 and 40 then
      raise exception 'Enter between 1 and 40 allocations.';
    end if;
    for part in select value from jsonb_array_elements(p_input->'parts') loop
      perform larsa_hours.performance_hours(p_person,'assign',
        (p_input-'parts') || jsonb_build_object('id',part->>'id','person',part->>'person',
         'milestone',part->>'milestone','budget',part->'budget'),p_proof);
    end loop;
    return jsonb_build_object('ok',true);
  end if;
  if p_action in ('draft','discard','entry','claim') then
    key_id:=nullif(p_input->>'draft_id','')::uuid;
    if key_id is not null then
      perform 1 from larsa_hours.drafts where person=p_person and id=key_id for update;
      if not found then raise exception 'This draft is no longer available.'; end if;
    end if;
    if p_action='draft' then
      if pg_column_size(p_input)>16000 or nullif(trim(p_input->>'job'),'') is null then
        raise exception 'Enter a job number and keep the entry concise.';
      end if;
      if key_id is null then
        insert into larsa_hours.drafts(id,person,body) values((p_input->>'draftKey')::uuid,p_person,p_input);
      else
        update larsa_hours.drafts set body=p_input,updated_at=now() where person=p_person and id=key_id;
      end if;
      return jsonb_build_object('ok',true);
    end if;
    delete from larsa_hours.drafts where person=p_person and id=key_id;
    if p_action='discard' then return jsonb_build_object('ok',true); end if;
    dt:=(p_input->>'submitted')::date;
    if exists(select 1 from larsa_hours.closed_weeks where dt between starts and starts+6)
      and nullif(trim(p_input->>'late_reason'),'') is null then
      raise exception 'Explain the entry for this closed week.';
    end if;
    if p_action='entry' then
      -- Engineer-reported work stays outside booked capacity until independent review.
      d1:=(p_input->>'planned')::date; d2:=(p_input->>'due')::date;
      amount:=(p_input->>'budget')::numeric;
      if coalesce(length(trim(p_input->>'job')),0) not between 1 and 60
        or coalesce(length(trim(p_input->>'milestone')),0) not between 1 and 160
        or amount is null or mod(amount,0.25)<>0 or nullif(p_input->>'spent','') is null
        or dt is null or dt>local_today or dt<d1 or d2<d1 or not isfinite(d1) or not isfinite(d2) then
        raise exception 'Check the job, dates, hours spent and requested hours.';
      end if;
      insert into larsa_hours.jobs(id,person,job,milestone,budget,planned,due,submitted,status,
        employee_entry,spent,work_type,discipline,client_code,evidence,late_reason)
      values((p_input->>'id')::uuid,p_person,trim(p_input->>'job'),trim(p_input->>'milestone'),
        amount,d1,d2,dt,'claimed',true,(p_input->>'spent')::numeric,p_input->>'work_type',
        p_input->>'discipline',p_input->>'client_code',reason,p_input->>'late_reason') returning * into item;
      insert into larsa_hours.history(actor,person,job_id,action,detail)
        values(p_person,p_person,item.id,'entry',to_jsonb(item));
      return jsonb_build_object('ok',true);
    end if;
  end if;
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
  if p_action in ('claim','return','approve','redline','cancel','revise','reopen','rate') then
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
        insert into larsa_hours.jobs(id,person,job,milestone,planned,due,budget,note,source,client_code,work_type,discipline)
          values(key_id,target,trim(p_input->>'job'),trim(p_input->>'milestone'),d1,dt,amount,reason,item.source,p_input->>'client_code',p_input->>'work_type',p_input->>'discipline') returning * into item;
      else
        update larsa_hours.jobs set job=trim(p_input->>'job'),milestone=trim(p_input->>'milestone'),
          planned=d1,due=dt,budget=amount,note=reason,client_code=p_input->>'client_code',
          work_type=p_input->>'work_type',discipline=p_input->>'discipline',version=version+1 where id=key_id returning * into item;
      end if;
    end if;
  elsif p_action='claim' then
    dt:=(p_input->>'submitted')::date;
    if target<>p_person or item.status not in ('assigned','returned') or dt is null or not isfinite(dt)
      or dt>local_today or dt<item.planned or dt<item.submitted then
      raise exception 'Claim your open work using a valid completion date.';
    end if;
    amount:=coalesce((p_input->>'requested')::numeric,item.budget);
    if amount<=0 or amount>item.budget or mod(amount,0.25)<>0 then raise exception 'Claim up to the assigned budget.'; end if;
    if amount<item.budget then
      if item.rounds>0 or item.employee_entry then raise exception 'Resubmit the full corrected milestone.'; end if;
      insert into larsa_hours.jobs(id,person,job,milestone,planned,due,budget,note,source,client_code,work_type,discipline)
        values(gen_random_uuid(),target,item.job,left(item.milestone,124)||' · Remaining '||left(item.id::text,8),
          item.planned,item.due,item.budget-amount,item.note,item.source,item.client_code,item.work_type,item.discipline)
        returning * into remaining_job;
      insert into larsa_hours.history(actor,person,job_id,action,detail)
        values(p_person,target,remaining_job.id,'split',to_jsonb(remaining_job));
    end if;
    update larsa_hours.jobs set submitted=dt,status='claimed',budget=amount,
      spent=nullif(p_input->>'spent','')::numeric,late_reason=p_input->>'late_reason',
      client_code=coalesce(p_input->>'client_code',client_code),work_type=coalesce(p_input->>'work_type',work_type),
      discipline=coalesce(p_input->>'discipline',discipline),evidence=reason,version=version+1
      where id=key_id returning * into item;
  elsif p_action in ('approve','return','redline','reopen','rate') then
    if target=p_person or not (elevated or coalesce(rights.reviewer,false)) then
      raise exception 'An independent authorized reviewer is required.';
    end if;
    if p_action in ('approve','rate') then
      rating_values:=coalesce(p_input->'ratings','{}'::jsonb);
      if jsonb_typeof(rating_values) is distinct from 'object' or pg_column_size(rating_values)>64000 then
        raise exception 'Check the indicator ratings.';
      end if;
      for part in select jsonb_build_object('id',r.key,'tone',r.value) from jsonb_each(rating_values) r loop
        perform 1 from larsa_hours.indicators i where i.source is null and i.id::text=part->>'id' and i.active
          and jsonb_typeof(part->'tone')='string' and (part->>'tone'='' or exists(
            select 1 from jsonb_array_elements(i.categories) c where c->>'id'=part->>'tone')) for share;
        if not found then
          raise exception 'Use an active indicator and a valid rating.';
        end if;
      end loop;
      select coalesce(jsonb_object_agg(r.key,r.value),'{}') into rating_values
        from jsonb_each(item.ratings||rating_values) r where r.value<>'""'::jsonb;
    end if;
    if p_action='rate' then
      if item.status<>'approved' or reason='' or item.ratings=rating_values then
        raise exception 'Change a rating on approved work and give a reason.';
      end if;
      update larsa_hours.jobs set ratings=rating_values,version=version+1 where id=key_id returning * into item;
      detail:=to_jsonb(item)||jsonb_build_object('note',reason);
    elsif p_action='redline' then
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
      d2:=case when item.employee_entry then (p_input->>'confirmed_due')::date else item.due end;
      if d2 is null or not isfinite(d2) or d2<item.planned or (d2<>item.due and reason='') then
        raise exception 'Confirm the original deadline and explain changes.';
      end if;
      update larsa_hours.jobs set status='approved',ratings=rating_values,due=d2,credit=amount,finished=dt,rounds=(p_input->>'rounds')::int,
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
