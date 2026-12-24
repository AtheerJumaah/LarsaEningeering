-- Only ordinary Larsa sign-in can issue new staff sessions. The generic
-- Supabase browser login and a client-supplied employee ID are insufficient.
alter table larsa_hours.sessions
  add column login_id uuid,
  add column credential bytea,
  add column legacy boolean not null default false;
create table larsa_hours.login_limits (
  person text primary key,
  window_start timestamptz not null,
  attempts integer not null
);
revoke all on larsa_hours.login_limits from public,anon,authenticated;

create function larsa_hours.active_staff(who text) returns jsonb
language sql stable security definer set search_path='' as $$
  select a.record from public.staff_accounts a
  where a.uid=who and a.removed_at is null and a.record->>'id'=who
    and nullif(trim(a.record->>'email'),'') is not null
    and coalesce(a.record->>'enabled','true')='true'
    and coalesce(a.record->>'offboarded','false')='false'
    and coalesce(a.record->>'recycled','false')='false'
    and coalesce(a.record->>'pendingApproval','false')='false'
    and coalesce(a.record->>'mustResetPassword','false')='false'
    and coalesce(a.record->>'access','') not in ('Client','Viewer')
    and nullif(a.record->>'password','') is not null
$$;
revoke all on function larsa_hours.active_staff(text) from public,anon,authenticated;

-- Carry over only previously verified Hours sessions on their original,
-- uniquely matching, still active Supabase login. No other device can upgrade.
update larsa_hours.sessions h set login_id=s.id, legacy=true,
  credential=sha256(convert_to(larsa_hours.active_staff(h.person)->>'password','UTF8'))
from auth.sessions s
where h.browser=s.user_id and h.expires>now() and s.created_at<=h.expires-interval '8 hours'
  and (s.not_after is null or s.not_after>now())
  and not exists(select 1 from auth.sessions z where z.user_id=s.user_id and z.id<>s.id)
  and not exists(select 1 from larsa_hours.sessions o where o.browser=h.browser and o.expires>now() and o.person<>h.person)
  and h.email=lower(trim(larsa_hours.active_staff(h.person)->>'email'));

-- These two service-only operations are called from staff-session. Neither
-- accepts a browser's assertion that a password has been checked.
create function public.hours_login_start(p_browser uuid,p_person text,p_session uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  staff jsonb:=larsa_hours.active_staff(p_person);
  tries int;
begin
  if staff is null or not exists(select 1 from auth.sessions where user_id=p_browser and id=p_session
      and (not_after is null or not_after>now())) then return null; end if;
  insert into larsa_hours.login_limits as l values(p_person,now(),1)
  on conflict(person) do update set
    window_start=case when l.window_start<now()-interval '5 minutes' then now() else l.window_start end,
    attempts=case when l.window_start<now()-interval '5 minutes' then 1 else least(l.attempts+1,13) end
    returning attempts into tries;
  if tries>12 then return null; end if;
  return jsonb_build_object('verifier',staff->>'password','email',lower(trim(staff->>'email')));
end $$;
revoke all on function public.hours_login_start(uuid,text,uuid) from public,anon,authenticated;
grant execute on function public.hours_login_start(uuid,text,uuid) to service_role;

create function public.hours_login_finish(p_browser uuid,p_person text,p_session uuid,p_verifier text,p_digest text)
returns boolean language plpgsql security definer set search_path='' as $$
declare
  staff jsonb:=larsa_hours.active_staff(p_person);
  ends timestamptz;
begin
  if staff is null or p_verifier is distinct from staff->>'password'
    or coalesce(p_digest,'') !~ '^[0-9a-f]{64}$' then return false; end if;
  select coalesce(not_after,'infinity') into ends from auth.sessions
    where user_id=p_browser and id=p_session and (not_after is null or not_after>now());
  if not found then return false; end if;
  delete from larsa_hours.login_limits where person=p_person;
  delete from larsa_hours.sessions where login_id=p_session or expires<=now();
  insert into larsa_hours.sessions(browser,person,email,digest,expires,login_id,credential)
    values(p_browser,p_person,lower(trim(staff->>'email')),decode(p_digest,'hex'),ends,p_session,
      sha256(convert_to(p_verifier,'UTF8')));
  return true;
end $$;
revoke all on function public.hours_login_finish(uuid,text,uuid,text,text) from public,anon,authenticated;
grant execute on function public.hours_login_finish(uuid,text,uuid,text,text) to service_role;

-- Mirror the platform's email policy, including exemptions and Baghdad
-- business days. Checking the policy never sends mail or refreshes a stamp.
create function larsa_hours.permitted(staff jsonb) returns boolean
language plpgsql stable security definer set search_path='' as $$
declare
  policy public.auth_policy%rowtype;
  stamp timestamptz; exempt boolean; duration int; elapsed int;
begin
  if staff is null then return false; end if;
  select * into policy from public.auth_policy where id=1;
  if not found then return false; end if;
  if not policy.enabled then return true; end if;
  select max(last_periodic_email_verified_at),bool_or(verification_exempt) into stamp,exempt
    from public.user_verification
    where user_id=staff->>'id' or normalized_email=lower(trim(staff->>'email'));
  if exempt then return true; end if;
  duration:=case when concat_ws(' ',staff->>'access',staff->>'role') ~* '(admin|account|finance)'
    then policy.privileged_hours else policy.engineer_hours end;
  if stamp is null then return not policy.initial_verification_required and coalesce(duration,0)=0; end if;
  if coalesce(duration,0)=0 then return true; end if;
  if policy.interval_unit='business_days' then
    select count(*) into elapsed from generate_series(
      (stamp at time zone 'Asia/Baghdad')::date+1,
      (now() at time zone 'Asia/Baghdad')::date,interval '1 day') d
      where extract(dow from d) not in (5,6);
    return elapsed<duration;
  end if;
  return now()<stamp+duration*(case when policy.interval_unit='days' then interval '1 day' else interval '1 hour' end);
end $$;
revoke all on function larsa_hours.permitted(jsonb) from public,anon,authenticated;

-- Reuse the existing scoped command handler, including every role check,
-- approval restriction and budget constraint. Only the entry point changes.
alter function public.performance_hours(text,text,jsonb,text) set schema larsa_hours;
revoke all on function larsa_hours.performance_hours(text,text,jsonb,text) from public,anon,authenticated;
create function public.performance_hours(p_person text,p_action text,p_input jsonb default '{}',p_proof text default '')
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  device uuid:=auth.uid();
  login uuid:=nullif(auth.jwt()->>'session_id','')::uuid;
  staff jsonb;
  ticket text:=coalesce(p_proof,'');
  session_row larsa_hours.sessions%rowtype;
  result jsonb;
  upgrading boolean:=false;
begin
  if device is null or login is null then raise exception 'HOURS_VERIFY'; end if;
  if p_action='logout' then
    delete from larsa_hours.sessions where browser=device and login_id=login and person=p_person
      and (legacy or digest=sha256(convert_to(ticket,'UTF8')));
    return jsonb_build_object('ok',true);
  end if;
  if p_action='verify' then raise exception 'Refresh Larsa Control to use your current sign-in.'; end if;
  staff:=larsa_hours.active_staff(p_person);
  if staff is null or not exists(select 1 from auth.sessions where id=login and user_id=device
    and (not_after is null or not_after>now())) then raise exception 'HOURS_VERIFY'; end if;
  select * into session_row from larsa_hours.sessions where browser=device and login_id=login and person=p_person
    and email=lower(trim(staff->>'email')) and expires>now()
    and credential=sha256(convert_to(staff->>'password','UTF8'))
    and (digest=sha256(convert_to(ticket,'UTF8')) or (legacy and ticket='' and p_action='read'));
  if not found then raise exception 'HOURS_VERIFY'; end if;
  if not larsa_hours.permitted(staff) then raise exception 'HOURS_POLICY'; end if;
  if session_row.legacy and ticket='' then
    ticket:=replace(gen_random_uuid()::text||gen_random_uuid()::text,'-','');
    update larsa_hours.sessions set digest=sha256(convert_to(ticket,'UTF8')),legacy=false,
      expires=(select coalesce(not_after,'infinity') from auth.sessions where id=login and user_id=device)
      where digest=session_row.digest and legacy;
    if not found then raise exception 'HOURS_VERIFY'; end if;
    upgrading:=true;
  end if;
  result:=larsa_hours.performance_hours(p_person,p_action,p_input,ticket);
  if upgrading then result:=result||jsonb_build_object('sessionProof',ticket); end if;
  return result;
end $$;
revoke all on function public.performance_hours(text,text,jsonb,text) from public,anon;
grant execute on function public.performance_hours(text,text,jsonb,text) to authenticated;
