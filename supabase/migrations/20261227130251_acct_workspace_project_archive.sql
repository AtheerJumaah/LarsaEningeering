alter table public.acct_projects add column if not exists workspace_archived_at timestamptz;
create or replace function public.acct_set_workspace_project_archive(p_project_id text, p_archive boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_email text := lower(coalesce(auth.jwt()->>'email',''));
  v_before public.acct_projects;
  v_after public.acct_projects;
begin
  if auth.uid() is null or not public.acct_is_platform_admin(v_email) then
    raise exception 'Only a platform super admin may archive or restore a project' using errcode='42501';
  end if;
  if p_archive is null then raise exception 'Archive state is required'; end if;
  select * into v_before from public.acct_projects where id=p_project_id for update;
  if not found or v_before.archived_at is not null then raise exception 'Project unavailable'; end if;
  if (v_before.workspace_archived_at is not null) = p_archive then return jsonb_build_object('ok',true,'project',to_jsonb(v_before)); end if;
  update public.acct_projects set workspace_archived_at=case when p_archive then now() else null end where id=p_project_id returning * into v_after;
  perform public.acct_log(jsonb_build_object('email',v_email,'role','Owner / Super Admin'),p_project_id,'project',p_project_id,case when p_archive then 'Project Archived' else 'Project Restored' end,null,null,to_jsonb(v_before),to_jsonb(v_after),null);
  return jsonb_build_object('ok',true,'project',to_jsonb(v_after));
end;
$$;
revoke all on function public.acct_set_workspace_project_archive(text,boolean) from public, anon, authenticated;
grant execute on function public.acct_set_workspace_project_archive(text,boolean) to authenticated;

