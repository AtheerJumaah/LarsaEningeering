-- Workspace management never invokes the financial archive / void procedure.
create schema if not exists larsa_accounting;
revoke all on schema larsa_accounting from public, anon, authenticated;
grant usage on schema larsa_accounting to authenticated;

create table larsa_accounting.removed_projects (id text primary key);
revoke all on larsa_accounting.removed_projects from public, anon, authenticated;

-- A project also has a directory entry shared with the older Accounting editor.
-- Filter deleted IDs on future directory writes, including writes from stale tabs.
create function larsa_accounting.filter_removed_projects() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_table_name='acct_projects' then
    if exists (select from larsa_accounting.removed_projects d where d.id=new.id) then
      raise exception 'This project was deleted. Refresh Projects.';
    end if;
  elsif jsonb_typeof(new.data->'projects')='array' and exists(select from larsa_accounting.removed_projects) then
    new.data:=jsonb_set(new.data,'{projects}',coalesce((
      select jsonb_agg(p order by n) from jsonb_array_elements(new.data->'projects') with ordinality as items(p,n)
      where not exists(select from larsa_accounting.removed_projects d where d.id=p->>'id')
    ),'[]'::jsonb));
  end if;
  return new;
end $$;
revoke all on function larsa_accounting.filter_removed_projects() from public,anon,authenticated;
create trigger accounting_removed_project before insert on public.acct_projects
  for each row execute function larsa_accounting.filter_removed_projects();
create trigger accounting_removed_directory before insert or update of data on public.app_state
  for each row when (new.store_key='larsa_enterprise_v3_new_account_20260630_v34_clean')
  execute function larsa_accounting.filter_removed_projects();

-- Internal implementation. Only the authenticated staff check below can call it.
create function larsa_accounting.apply_project_action(actor jsonb, act text, pid text, expected timestamptz)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  prior public.acct_projects;
  changed public.acct_projects;
  doc jsonb;
  linked boolean;
  directory_key constant text:='larsa_enterprise_v3_new_account_20260630_v34_clean';
begin
  if act is null or act not in ('access','archive','restore','delete') then raise exception 'Invalid project action'; end if;
  if act='access' then
    select * into prior from public.acct_projects where id=pid;
  else
    select * into prior from public.acct_projects where id=pid for update;
  end if;
  if prior.id is null or prior.archived_at is not null or expected is null or prior.updated_at is distinct from expected then
    raise exception 'This project has changed. Refresh Projects and try again.';
  end if;
  if act in ('delete','access') then
    if act='delete' then
      select data into doc from public.app_state where store_key=directory_key for update;
    else
      select data into doc from public.app_state where store_key=directory_key;
    end if;
    linked:= doc is null or jsonb_typeof(doc->'projects') is distinct from 'array'
      or exists(select from public.acct_approval_requests where project_id=pid)
      or exists(select from public.acct_archives where project_id=pid)
      or exists(select from public.acct_fee_ledger where project_id=pid)
      or exists(select from public.acct_progress_updates where project_id=pid)
      or exists(select from public.acct_receipts where project_id=pid)
      or exists(select from public.acct_refund_settlements where project_id=pid)
      or exists(select from public.acct_review_queue where project_id=pid)
      or exists(select from public.acct_transactions where project_id=pid)
      or exists(select from public.pay_commissions where project_id=pid)
      or exists(select from public.pay_items where project_id=pid)
      or exists(select from public.viewer_project_sections where project_id=pid)
      or exists (
        select from jsonb_each(doc) collection
        where collection.key in ('funding','materials','projectLabor','expenses','revenue','boqItems',
          'documents','reviewQueue','payroll','commissions','operating','clientAccounts','workforce','schedule','v21','v22','v24')
          and strpos(collection.value::text,to_jsonb(pid)::text)>0
      );
    if act='access' then return jsonb_build_object('ok',true,'can_delete',not linked); end if;
    if linked then raise exception 'This project has linked records. Archive it to keep its history.'; end if;
    insert into larsa_accounting.removed_projects values(pid);
    -- The directory trigger removes just this ID. No financial records are removed.
    update public.app_state set data=data where store_key=directory_key and data->'projects' @> jsonb_build_array(jsonb_build_object('id',pid));
    delete from public.acct_projects where id=pid;
    perform public.acct_log(actor,pid,'project',pid,'Project Deleted',null,null,to_jsonb(prior),null,null);
    return jsonb_build_object('ok',true,'deleted',pid);
  end if;
  if (act='archive') = (prior.workspace_archived_at is not null) then raise exception 'Refresh Projects to see the current status.'; end if;
  update public.acct_projects set workspace_archived_at=case when act='archive' then now() else null end
    where id=pid returning * into changed;
  perform public.acct_log(actor,pid,'project',pid,case when act='archive' then 'Project Archived' else 'Project Restored' end,
    null,null,to_jsonb(prior),to_jsonb(changed),null);
  return jsonb_build_object('ok',true,'project',to_jsonb(changed));
end $$;
revoke all on function larsa_accounting.apply_project_action(jsonb,text,text,timestamptz) from public,anon,authenticated;

-- The Supabase browser is anonymous. Bind the Larsa password sign-in to this
-- browser and login, then derive the role and email from the staff directory.
create function larsa_accounting.manage_project(p_person text,p_proof text,p_action text,p_project_id text,p_version timestamptz)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  device uuid:=auth.uid();
  login uuid:=nullif(auth.jwt()->>'session_id','')::uuid;
  staff jsonb;
  staff_email text;
begin
  if device is null or login is null or coalesce(p_proof,'')='' then
    raise exception 'Sign in with your Larsa password to manage projects.' using errcode='42501';
  end if;
  staff:=larsa_hours.active_staff(p_person);
  staff_email:=lower(trim(staff->>'email'));
  if staff is null or not exists(
      select from larsa_hours.sessions h join auth.sessions a on a.id=h.login_id and a.user_id=h.browser
      where h.browser=device and h.login_id=login and h.person=p_person and h.email=staff_email
        and not h.legacy and h.expires>now() and (a.not_after is null or a.not_after>now())
        and h.credential=sha256(convert_to(staff->>'password','UTF8'))
        and h.digest=sha256(convert_to(p_proof,'UTF8'))
    ) or larsa_hours.permitted(staff) is not true then
    raise exception 'Sign in again with your Larsa password to manage projects.' using errcode='42501';
  end if;
  if staff->>'access' is distinct from 'Super Admin' or public.acct_is_platform_admin(staff_email) is not true then
    raise exception 'Only a platform Super Admin can manage the project archive or delete projects.' using errcode='42501';
  end if;
  return larsa_accounting.apply_project_action(
    jsonb_build_object('email',staff_email,'name',staff->>'name','role','Owner / Super Admin'),p_action,p_project_id,p_version);
end $$;
revoke all on function larsa_accounting.manage_project(text,text,text,text,timestamptz) from public,anon,authenticated;
grant execute on function larsa_accounting.manage_project(text,text,text,text,timestamptz) to authenticated;

create function public.acct_manage_workspace_project(p_person text,p_proof text,p_action text,p_project_id text,p_version timestamptz)
returns jsonb language sql security invoker set search_path='' as $$
  select larsa_accounting.manage_project(p_person,p_proof,p_action,p_project_id,p_version);
$$;
revoke all on function public.acct_manage_workspace_project(text,text,text,text,timestamptz) from public,anon,authenticated;
grant execute on function public.acct_manage_workspace_project(text,text,text,text,timestamptz) to authenticated;
revoke execute on function public.acct_set_workspace_project_archive(text,boolean) from public,anon,authenticated;
notify pgrst, 'reload schema';
