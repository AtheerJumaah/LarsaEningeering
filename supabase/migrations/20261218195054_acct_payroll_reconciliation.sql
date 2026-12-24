-- Payroll settlement and single-employee draft sync.
-- The payroll RPCs share a lock on the parent run. Statements use the
-- original-currency obligation, even when cash is transferred at a new rate.
-- The original payment, exchange rate and reversal trail remain intact.

alter table public.pay_periods
  add column if not exists legacy_id text,
  add column if not exists employee_email text,
  add column if not exists details jsonb;

create unique index if not exists pay_periods_legacy_id_idx
  on public.pay_periods(legacy_id) where legacy_id is not null;

-- Draft editing uses updated_at as its concurrency token, including when
-- multiple changes happen within a single transaction.
create or replace function public.pay_stamp_period()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at := greatest(clock_timestamp(), old.updated_at + interval '1 microsecond');
  return new;
end;
$$;
revoke all on function public.pay_stamp_period() from public, anon, authenticated;

create or replace trigger pay_periods_touch before update on public.pay_periods
for each row execute function public.pay_stamp_period();

-- Employer contributions are a company expense with no employee entitlement.
alter table public.pay_items drop constraint if exists pay_items_item_type_check;
alter table public.pay_items add constraint pay_items_item_type_check
  check (item_type in ('base_salary','commission','bonus','allowance','deduction',
                       'advance','advance_repayment','reimbursement','employer_cost'));

create or replace function public.pay_item_sign(p_type text)
returns int
language sql immutable
set search_path = ''
as $$
  select case when p_type = 'employer_cost' then 0
              when p_type in ('deduction','advance_repayment') then -1 else 1 end;
$$;

create or replace function public.pay_item_is_cost(p_type text)
returns boolean
language sql immutable
set search_path = ''
as $$
  select p_type in ('base_salary','commission','bonus','allowance','reimbursement','employer_cost');
$$;

create or replace function public.pay_staff_email(actor jsonb)
returns text
language plpgsql stable
set search_path = ''
as $$
declare
  e text := lower(trim(coalesce(actor->>'email','')));
  account_id uuid := auth.uid();
  bound_email text;
  staff_access text;
  expected_role text;
  matches integer;
begin
  perform public.acct_block_if_viewer();
  if e = '' or position('@' in e) = 0 or e <> lower(actor->>'email') then
    raise exception 'ACCT_ACTOR: a valid actor email is required';
  end if;
  -- Staff use a separate application login. Check the active directory
  -- before allowing the claimed accounting role to supply default grants.
  -- An email already bound to the database session must also match.
  if account_id is not null then
    select nullif(lower(trim(u.email)),'') into bound_email
      from auth.users u where u.id = account_id;
    if not found or (bound_email is not null and bound_email <> e) then
      raise exception 'ACCT_FORBIDDEN: payroll session does not match the account';
    end if;
    select count(*), min(person->>'access') into matches, staff_access
      from public.app_state s
      cross join lateral jsonb_array_elements(s.data->'users') as u(person)
     where s.store_key = 'larsaStaffV8'
       and lower(trim(person->>'email')) = e
       and coalesce(person->>'enabled','true') = 'true'
       and coalesce(person->>'offboarded','false') <> 'true'
       and coalesce(person->>'pendingApproval','false') <> 'true';
    expected_role := case staff_access
      when 'Super Admin' then 'Owner / Super Admin'
      when 'Admin' then 'Admin'
      when 'Manager' then 'Management'
      when 'Admin HR' then 'Payroll Accountant'
      when 'Accountant' then 'Accountant'
      when 'Team Leader' then 'Project Manager'
      when 'Construction Engineer' then 'Construction Engineer'
      when 'Client' then 'Client Viewer'
      when 'Intern' then 'Viewer'
      when 'Trainee' then 'Viewer'
      when 'Viewer' then 'Viewer'
      else 'Engineer' end;
    if matches <> 1 or (actor->>'role') is distinct from expected_role then
      raise exception 'ACCT_FORBIDDEN: verify your current staff account and payroll role';
    end if;
  elsif current_setting('role',true) in ('anon','authenticated') then
    raise exception 'ACCT_FORBIDDEN: sign in before using payroll';
  end if;
  return e;
end;
$$;

revoke all on function public.pay_staff_email(jsonb) from public, anon, authenticated;

-- An anonymous Supabase user identifies a browser, not the staff member
-- using it. Bind a fresh, in-memory proof to this user and mailbox. A
-- normal confirmed email session can instead use its verified identity.
create table public.pay_session_proofs (
  user_id uuid not null references auth.users(id) on delete cascade,
  email text not null,
  proof_hash bytea not null,
  expires_at timestamptz not null,
  primary key (user_id, email, proof_hash)
);
alter table public.pay_session_proofs enable row level security;
revoke all on table public.pay_session_proofs from public, anon, authenticated;
create index pay_session_expiry_idx on public.pay_session_proofs(expires_at);

create or replace function public.pay_verify_access(actor jsonb, p_code text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  e text := public.pay_staff_email(actor);
  uid uuid := auth.uid();
  challenge public.auth_codes%rowtype;
  proof text;
begin
  if uid is null then raise exception 'ACCT_FORBIDDEN: staff sign-in required'; end if;
  -- Lock the newest challenge, including used codes, so an older code
  -- cannot become usable again after a newer one was accepted.
  select * into challenge from public.auth_codes
    where email=e and purpose='verify'
    order by created_at desc, id desc limit 1 for update;
  if not found or challenge.consumed_at is not null or challenge.expires_at is null
      or challenge.expires_at <= clock_timestamp() or coalesce(challenge.attempts,0) >= 5 then
    return jsonb_build_object('ok',false,'error','Request a new code and try again.');
  end if;
  if trim(coalesce(p_code,'')) !~ '^[0-9]{6}$' or challenge.code is distinct from trim(p_code) then
    update public.auth_codes set attempts=coalesce(attempts,0)+1 where id=challenge.id;
    -- Return normally. Raising here would undo the failed attempt.
    return jsonb_build_object('ok',false,'error','That code was not accepted.');
  end if;
  update public.auth_codes set consumed_at=clock_timestamp() where id=challenge.id;
  delete from public.pay_session_proofs where expires_at <= clock_timestamp();
  proof := gen_random_uuid()::text || gen_random_uuid()::text;
  insert into public.pay_session_proofs(user_id,email,proof_hash,expires_at)
    values(uid,e,sha256(convert_to(proof,'UTF8')),clock_timestamp()+interval '1 hour');
  return jsonb_build_object('ok',true,'proof',proof);
end;
$$;
revoke all on function public.pay_verify_access(jsonb,text) from public, anon, authenticated;
grant execute on function public.pay_verify_access(jsonb,text) to authenticated;

create or replace function public.pay_actor_email(actor jsonb)
returns text language plpgsql stable set search_path = '' as $$
declare
  e text := public.pay_staff_email(actor);
  uid uuid := auth.uid();
begin
  if uid is not null and not exists (
    select 1 from auth.users u where u.id=uid and lower(trim(u.email))=e
      and u.email_confirmed_at is not null
  ) and not exists (
    select 1 from public.pay_session_proofs p
    where p.user_id=uid and p.email=e and p.expires_at > statement_timestamp()
      and p.proof_hash=sha256(convert_to(actor->>'pay_proof','UTF8'))
  ) then
    raise exception 'ACCT_VERIFY: Confirm your email to access payroll.';
  end if;
  return e;
end;
$$;
revoke all on function public.pay_actor_email(jsonb) from public, anon, authenticated;

-- Aggregate before joining. No person's payment can compensate for another
-- person's shortfall, and IQD and USD balances are never offset.
-- A partial payment extinguishes the same proportion of the original
-- liability at its recorded value. Round once per person/currency, so even
-- a split final cent or an out-of-order reversal settles exactly.
create or replace function public.pay_balances(p_period_id uuid, p_employee_email text default null)
returns table (
  employee_email text, currency text, net numeric, paid numeric,
  settled_iqd numeric, settled_usd numeric, cash_iqd numeric, last_paid_on date
)
language sql stable set search_path = '' as $$
  with obligations as (
    select i.employee_email, i.original_currency,
      sum(public.pay_item_sign(i.item_type) * i.original_amount) as net,
      sum(public.pay_item_sign(i.item_type) * i.amount_iqd) as net_iqd,
      sum(public.pay_item_sign(i.item_type) * i.amount_usd) as net_usd
    from public.pay_items i
    where i.period_id = p_period_id and i.deleted_at is null and i.status = 'approved'
      and (p_employee_email is null or i.employee_email = p_employee_email)
    group by i.employee_email, i.original_currency
  ), payments as (
    select pp.employee_email, pp.original_currency,
      sum(pp.original_amount) as paid, sum(pp.amount_iqd) as cash_iqd,
      max(pp.paid_on) as last_paid_on
    from public.pay_payments pp
    where pp.period_id = p_period_id and pp.status = 'paid'
      and (p_employee_email is null or pp.employee_email = p_employee_email)
    group by pp.employee_email, pp.original_currency
  )
  select employee_email, original_currency, coalesce(o.net,0), coalesce(p.paid,0),
    case when o.net > 0 then round(o.net_iqd * least(o.net,coalesce(p.paid,0)) / o.net,2) else 0 end,
    case when o.net > 0 then round(o.net_usd * least(o.net,coalesce(p.paid,0)) / o.net,2) else 0 end,
    coalesce(p.cash_iqd,0), p.last_paid_on
  from obligations o full join payments p using (employee_email,original_currency);
$$;
revoke all on function public.pay_balances(uuid,text) from public, anon, authenticated;

create or replace function public.pay_settlement(p_period_id uuid, p_employee_email text default null)
returns table (
  status text, paid_iqd numeric, paid_usd numeric, cash_paid_iqd numeric,
  fx_difference_iqd numeric, last_paid_on date
)
language sql stable set search_path = '' as $$
  select case when not coalesce(bool_or(b.paid > 0), false) then 'approved'
              when bool_and(b.net = b.paid) then 'paid'
              else 'partially_paid' end,
         coalesce(sum(b.settled_iqd),0), coalesce(sum(b.settled_usd),0),
         coalesce(sum(b.cash_iqd),0), coalesce(sum(b.cash_iqd - b.settled_iqd),0),
         max(b.last_paid_on)
    from public.pay_balances(p_period_id, p_employee_email) b;
$$;
revoke all on function public.pay_settlement(uuid,text) from public, anon, authenticated;

create or replace function public.pay_period_recompute(p_period_id uuid)
returns text
language plpgsql
security definer set search_path = ''
as $$
declare
  st text;
begin
  select status into st from public.pay_periods where id = p_period_id for update;
  if st in ('approved','scheduled','partially_paid','paid') then
    select status into st from public.pay_settlement(p_period_id);
    update public.pay_periods set status = st where id = p_period_id;
    -- A scheduled commission follows its own beneficiary's settlement.
    update public.pay_commissions c
       set status = case when s.status = 'paid' then 'paid' else 'scheduled' end,
           paid_at = case when s.status = 'paid' then coalesce(c.paid_at,now()) end
      from (select distinct i.employee_email from public.pay_items i
             where i.period_id = p_period_id and i.commission_id is not null
               and i.deleted_at is null and i.status = 'approved') i
      cross join lateral public.pay_settlement(p_period_id, i.employee_email) s
     where c.period_id = p_period_id and c.employee_email = i.employee_email
       and c.status in ('scheduled','paid');
  end if;
  return st;
end;
$$;
revoke all on function public.pay_period_recompute(uuid) from public, anon, authenticated;

-- The same row lock serializes direct entry, historical links, commission
-- scheduling, submission and approval. Sync-owned drafts use a private item
-- writer so no second editor can append components independently.
create or replace function public.pay_insert_item(actor jsonb, payload jsonb, p_from_sync boolean)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  a_email text := public.pay_actor_email(actor);
  per public.pay_periods;
  emp public.pay_employees;
  i_type text := lower(coalesce(payload->>'item_type',''));
  cur  text := upper(coalesce(payload->>'currency', payload->>'original_currency', ''));
  amt  numeric(18,2) := coalesce((payload->>'amount')::numeric, (payload->>'original_amount')::numeric);
  rate_res jsonb;
  rate numeric(14,6);
  a_iqd numeric(18,2);
  a_usd numeric(18,2);
  row_item public.pay_items;
begin
  perform public.acct_check_perm(actor, 'payroll_manage');

  select * into per from public.pay_periods where id = (payload->>'period_id')::uuid for update;
  if per.id is null then raise exception 'ACCT_TXN: unknown payroll period'; end if;
  if nullif(payload->>'commission_id','') is not null then
    raise exception 'ACCT_APPROVAL: schedule the approved commission directly';
  end if;
  if per.legacy_id is not null and not p_from_sync then
    raise exception 'ACCT_IMMUTABLE: edit this payroll draft in the payroll editor';
  end if;
  if per.status not in ('draft','pending_review') then
    raise exception 'ACCT_IMMUTABLE: payroll period % is % — reopen or correct it through an adjustment', per.period_no, per.status;
  end if;

  select * into emp from public.pay_employees where email = lower(coalesce(payload->>'employee_email',''));
  if emp.id is null then raise exception 'ACCT_TXN: unknown employee "%"', payload->>'employee_email'; end if;

  if i_type not in ('base_salary','commission','bonus','allowance','deduction','advance','advance_repayment','reimbursement','employer_cost') then
    raise exception 'ACCT_TXN: unsupported payroll item type "%"', i_type;
  end if;
  if cur = '' then cur := per.currency; end if;
  if cur not in ('USD','IQD') then raise exception 'ACCT_TXN: unsupported payroll currency'; end if;
  if nullif(payload->>'exchange_rate','')::numeric = 'NaN'::numeric
      or nullif(payload->>'exchange_rate','')::numeric <= 0 then
    raise exception 'ACCT_TXN: invalid exchange rate';
  end if;
  if amt is null or amt < 0 or amt = 'NaN'::numeric then
    raise exception 'ACCT_TXN: amount must be zero or a positive number — the item type decides the sign';
  end if;

  rate_res := public.pay_resolve_rate(nullif(payload->>'project_id',''), nullif(payload->>'exchange_rate','')::numeric);
  rate := (rate_res->>'rate')::numeric;
  if cur = 'IQD' then
    a_iqd := round(amt, 2); a_usd := round(amt / rate, 2);
  else
    a_usd := round(amt, 2); a_iqd := round(amt * rate, 2);
  end if;

  insert into public.pay_items
    (period_id, employee_id, employee_email, item_type, description, source_ref, commission_id,
     original_amount, original_currency, exchange_rate, rate_date, rate_source, rate_note,
     amount_iqd, amount_usd, project_id, status, meta, is_sample, created_by)
  values
    (per.id, emp.id, emp.email, i_type, nullif(payload->>'description',''), nullif(payload->>'source_ref',''),
     null, -- only pay_schedule_commission can attach an approved commission
     amt, cur, rate, coalesce(nullif(payload->>'rate_date','')::date, per.pay_date, per.period_end),
     rate_res->>'source', nullif(payload->>'rate_note',''),
     a_iqd, a_usd, nullif(payload->>'project_id',''), 'draft',
     coalesce(payload->'meta', '{}'::jsonb), per.is_sample, a_email)
  returning * into row_item;

  perform public.acct_log(actor, row_item.project_id, 'pay_item', row_item.id::text, 'Payroll Item Added',
    null, null, null, to_jsonb(row_item), per.period_no || ' · ' || emp.email || ' · ' || i_type);

  return jsonb_build_object('ok', true, 'item', to_jsonb(row_item));
end;
$$;

revoke all on function public.pay_insert_item(jsonb,jsonb,boolean) from public, anon, authenticated;

create or replace function public.pay_add_item(actor jsonb, payload jsonb)
returns jsonb
language sql security definer set search_path = ''
as $$
  select public.pay_insert_item(actor,payload,false);
$$;

create or replace function public.pay_link_transaction(actor jsonb, p_txn_id uuid, p_employee_email text, p_period_id uuid, p_note text default null)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  a_email text := public.pay_actor_email(actor);
  t public.acct_transactions;
  emp public.pay_employees;
  per public.pay_periods;
  row_item public.pay_items;
begin
  perform public.acct_check_perm(actor, 'payroll_manage');
  select * into t from public.acct_transactions where id = p_txn_id for update;
  if t.id is null then raise exception 'ACCT_TXN: unknown transaction'; end if;
  if exists (select 1 from public.pay_items where txn_id = p_txn_id) then
    raise exception 'ACCT_IMMUTABLE: % is already linked to a payroll item', t.txn_no;
  end if;
  select * into emp from public.pay_employees where email = lower(coalesce(p_employee_email,''));
  if emp.id is null then raise exception 'ACCT_TXN: unknown employee "%"', p_employee_email; end if;
  select * into per from public.pay_periods where id = p_period_id for update;
  if per.id is null then raise exception 'ACCT_TXN: unknown payroll period'; end if;

  if per.status not in ('draft','pending_review') or per.legacy_id is not null then
    raise exception 'ACCT_IMMUTABLE: link historical salary to an open manual draft';
  end if;
  if t.kind <> 'expense' or t.deleted_at is not null or not (t.status = any(public.acct_actual_statuses(t.kind))) then
    raise exception 'ACCT_APPROVAL: only a counted salary expense can be linked';
  end if;

  -- The payroll item carries the ORIGINAL transaction's amounts and rate.
  -- Historical payroll is never recalculated at today's salary or rate.
  insert into public.pay_items
    (period_id, employee_id, employee_email, item_type, description, source_ref,
     original_amount, original_currency, exchange_rate, rate_date, rate_source, rate_note,
     amount_iqd, amount_usd, txn_id, posted_at, project_id, status, meta, is_sample, created_by)
  values
    (per.id, emp.id, emp.email, 'base_salary',
     coalesce(t.description, 'Mapped salary expense'), t.txn_no,
     t.original_amount, t.original_currency, t.exchange_rate, t.rate_date,
     case when t.rate_source in ('platform_default','project_default','transaction_override','legacy_migrated')
          then t.rate_source else 'legacy_migrated' end,
     'Mapped from ' || t.txn_no, t.amount_iqd, t.amount_usd, t.id, now(), t.project_id,
     'draft',
     jsonb_build_object('mapped_from_txn', t.txn_no, 'mapped_by', a_email), t.is_sample, a_email)
  returning * into row_item;

  update public.pay_mapping_queue
     set status = 'linked', resolved_by = a_email, resolved_at = now(), resolution_note = p_note
   where txn_id = p_txn_id;

  perform public.acct_log(actor, t.project_id, 'pay_item', row_item.id::text, 'Historical Payroll Mapped',
    p_note, null, to_jsonb(t), to_jsonb(row_item), t.txn_no || ' → ' || emp.email);

  return jsonb_build_object('ok', true, 'item', to_jsonb(row_item));
end;
$$;

create or replace function public.pay_submit_period(actor jsonb, p_period_id uuid, p_note text default null)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  a_email text := public.pay_actor_email(actor);
  per public.pay_periods;
  before_row public.pay_periods;
begin
  perform public.acct_check_perm(actor, 'payroll_manage');
  select * into before_row from public.pay_periods where id = p_period_id for update;
  if before_row.id is null then raise exception 'ACCT_TXN: unknown payroll period'; end if;
  if before_row.status not in ('draft','pending_review') then
    raise exception 'ACCT_IMMUTABLE: payroll period % is already %', before_row.period_no, before_row.status;
  end if;

  if not exists (select 1 from public.pay_items where period_id = p_period_id
      and deleted_at is null and status = 'draft' and original_amount > 0 and item_type <> 'employer_cost') then
    raise exception 'ACCT_TXN: an empty payroll run cannot be submitted';
  end if;
  if exists (
    select 1 from public.pay_items where period_id = p_period_id and deleted_at is null and status = 'draft'
    group by employee_email, original_currency
    having sum(public.pay_item_sign(item_type) * original_amount) < 0
        or sum(public.pay_item_sign(item_type) * amount_iqd) < 0
        or (sum(public.pay_item_sign(item_type) * original_amount) = 0
            and sum(public.pay_item_sign(item_type) * amount_iqd) <> 0)
  ) then
    raise exception 'ACCT_TXN: review payroll deductions and exchange rates for each pay currency';
  end if;

  update public.pay_periods
     set status = 'pending_approval', submitted_at = now(), submitted_by = a_email,
         note = coalesce(p_note, note), approved_at = null, approved_by = null, decision_reason = null
   where id = p_period_id
  returning * into per;

  update public.pay_items set status = 'pending_approval'
   where period_id = p_period_id and deleted_at is null and status = 'draft';

  perform public.acct_log(actor, null, 'pay_period', per.id::text, 'Payroll Submitted For Approval',
    p_note, null, to_jsonb(before_row) - 'details', to_jsonb(per) - 'details', per.period_no);

  return jsonb_build_object('ok', true, 'period', to_jsonb(per) - 'details');
end;
$$;

create or replace function public.pay_decide_period(actor jsonb, p_period_id uuid, p_decision text, p_reason text default null)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  a_email text := public.pay_actor_email(actor);
  before_row public.pay_periods;
  per public.pay_periods;
  it record;
  pid text;
  posted int := 0;
  txn_res jsonb;
  beneficiary boolean;
begin
  perform public.acct_check_perm(actor, 'payroll_approve');
  select * into before_row from public.pay_periods where id = p_period_id for update;
  if before_row.id is null then raise exception 'ACCT_TXN: unknown payroll period'; end if;
  if before_row.status <> 'pending_approval' then
    raise exception 'ACCT_APPROVAL: payroll period % is % — only a submitted run can be decided', before_row.period_no, before_row.status;
  end if;

  if lower(coalesce(p_decision,'')) not in ('approve','reject') then
    raise exception 'ACCT_APPROVAL: decision must be approve or reject';
  end if;

  -- You cannot approve what you prepared.
  if lower(coalesce(before_row.submitted_by,'')) = a_email
     or lower(coalesce(before_row.created_by_email,'')) = a_email
     or exists (select 1 from public.pay_items where period_id = p_period_id
                and deleted_at is null and status = 'pending_approval' and created_by = a_email) then
    if not public.acct_has_perm(actor, 'self_approve') then
      raise exception 'ACCT_APPROVAL: you submitted % — a different authorised user must approve it', before_row.period_no;
    end if;
  end if;

  -- You cannot approve a run that pays you.
  select exists (select 1 from public.pay_items
                  where period_id = p_period_id and deleted_at is null
                    and status = 'pending_approval' and lower(employee_email) = a_email) into beneficiary;
  if beneficiary and not public.acct_has_perm(actor, 'self_approve') then
    raise exception 'ACCT_APPROVAL: % includes your own pay — a different authorised user must approve it', before_row.period_no;
  end if;

  if lower(coalesce(p_decision,'')) = 'reject' then
    update public.pay_periods
       set status = 'rejected', approved_at = now(), approved_by = a_email, decision_reason = p_reason
     where id = p_period_id returning * into per;
    update public.pay_items set status = 'rejected' where period_id = p_period_id and deleted_at is null and status = 'pending_approval';
    update public.pay_commissions set status = 'approved', period_id = null, item_id = null
     where period_id = p_period_id and status = 'scheduled';
    perform public.acct_log(actor, null, 'pay_period', per.id::text, 'Payroll Rejected',
      p_reason, null, to_jsonb(before_row) - 'details', to_jsonb(per) - 'details', per.period_no);
    return jsonb_build_object('ok', true, 'period', to_jsonb(per) - 'details', 'posted', 0);
  end if;

  update public.pay_periods
     set status = 'approved', approved_at = now(), approved_by = a_email, decision_reason = p_reason
   where id = p_period_id returning * into per;
  update public.pay_items set status = 'approved' where period_id = p_period_id and deleted_at is null and status = 'pending_approval';

  if not found then raise exception 'ACCT_APPROVAL: there are no submitted items to approve'; end if;

  -- ---- one entry, not two ----
  -- Every costed item becomes exactly one accounting expense. Items that
  -- already carry a txn_id are skipped, so approving twice, replaying a
  -- request or re-running a migration cannot double-count a salary.
  pid := public.pay_company_project();
  perform set_config('acct.internal_op', '1', true);
  for it in
    select * from public.pay_items
     where period_id = p_period_id and deleted_at is null
       and status = 'approved' and txn_id is null
       and public.pay_item_is_cost(item_type)
       and original_amount > 0
  loop
    txn_res := public.acct_post_transaction(actor, jsonb_build_object(
      'kind', 'expense',
      'project_id', coalesce(it.project_id, pid),
      'category', case when it.item_type = 'reimbursement' then 'Reimbursement' else 'Payroll' end,
      'description', coalesce(it.description, initcap(replace(it.item_type,'_',' '))) || ' — ' || it.employee_email || ' (' || per.period_no || ')',
      'amount', it.original_amount,
      'currency', it.original_currency,
      'exchange_rate', it.exchange_rate,
      'rate_date', it.rate_date,
      'rate_note', 'Payroll snapshot ' || per.period_no,
      'status', 'approved',
      'date', coalesce(per.pay_date, per.period_end),
      'payment_source', 'Larsa Operating',
      'is_sample', per.is_sample,
      'external_ref', 'PAYITEM-' || it.id::text,
      'meta', jsonb_build_object(
        'cost_bearer', 'larsa',
        'payroll_item_id', it.id,
        'payroll_period', per.period_no,
        'payroll_period_id', per.id,
        'payroll_legacy_id', per.legacy_id,
        'payroll_region', per.region,
        'commission_id', it.commission_id,
        'payroll_item_type', it.item_type,
        'employee_email', it.employee_email)));

    update public.pay_items
       set txn_id = (txn_res#>>'{txn,id}')::uuid, posted_at = now()
     where id = it.id;
    posted := posted + 1;
  end loop;
  perform set_config('acct.internal_op', '', true);

  update public.pay_commissions
     set status = 'scheduled'
   where period_id = p_period_id and status in ('approved','pending_review','estimated');

  perform public.acct_log(actor, null, 'pay_period', per.id::text, 'Payroll Approved',
    p_reason, null, to_jsonb(before_row) - 'details', to_jsonb(per) - 'details',
    per.period_no || ' · ' || posted::text || ' ledger entries posted');

  return jsonb_build_object('ok', true, 'period', to_jsonb(per) - 'details', 'posted', posted);
end;
$$;

-- Clients with an editor snapshot must decide exactly the version reviewed.
-- Preserve the existing four-argument call for legacy clients.
create or replace function public.pay_decide_period(
  actor jsonb, p_period_id uuid, p_decision text, p_reason text, p_expected_updated_at timestamptz
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  current_stamp timestamptz;
begin
  perform public.pay_actor_email(actor);
  perform public.acct_check_perm(actor,'payroll_approve');
  select updated_at into current_stamp from public.pay_periods where id = p_period_id for update;
  if current_stamp is null or p_expected_updated_at is distinct from current_stamp then
    raise exception 'ACCT_IMMUTABLE: this payroll changed. Refresh before deciding';
  end if;
  return public.pay_decide_period(actor,p_period_id,p_decision,p_reason);
end;
$$;
revoke all on function public.pay_decide_period(jsonb,uuid,text,text,timestamptz) from public, anon, authenticated;
grant execute on function public.pay_decide_period(jsonb,uuid,text,text,timestamptz) to authenticated;

create or replace function public.pay_record_commission(actor jsonb, payload jsonb)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  a_email text := public.pay_actor_email(actor);
  emp public.pay_employees;
  basis text := lower(coalesce(payload->>'basis','percent'));
  rate_pct numeric(9,6) := nullif(payload->>'rate','')::numeric;
  base_amt numeric(18,2) := nullif(payload->>'base_amount','')::numeric;
  cur text := upper(coalesce(payload->>'currency', payload->>'original_currency',''));
  amt numeric(18,2);
  rate_res jsonb;
  fx numeric(14,6);
  a_iqd numeric(18,2);
  a_usd numeric(18,2);
  row_com public.pay_commissions;
begin
  perform public.acct_check_perm(actor, 'payroll_manage');
  select * into emp from public.pay_employees where email = lower(coalesce(payload->>'employee_email',''));
  if emp.id is null then raise exception 'ACCT_TXN: unknown employee "%"', payload->>'employee_email'; end if;
  if coalesce(nullif(lower(payload->>'status'),''),'pending_review') not in ('estimated','pending_review') then
    raise exception 'ACCT_APPROVAL: new commissions require review';
  end if;
  if basis not in ('percent','fixed') then raise exception 'ACCT_TXN: commission basis must be percent or fixed'; end if;

  if basis = 'percent' then
    if rate_pct is null or base_amt is null then
      raise exception 'ACCT_TXN: a percentage commission needs both a rate and a base value';
    end if;
    amt := round(base_amt * rate_pct, 2);
  else
    amt := round(coalesce(nullif(payload->>'amount','')::numeric, 0), 2);
  end if;
  if amt is null or amt < 0 or amt = 'NaN'::numeric then raise exception 'ACCT_TXN: invalid commission amount'; end if;
  if cur not in ('USD','IQD') then cur := coalesce(nullif(upper(payload->>'base_currency'),''), 'IQD'); end if;
  if nullif(payload->>'exchange_rate','')::numeric = 'NaN'::numeric
      or nullif(payload->>'exchange_rate','')::numeric <= 0 then
    raise exception 'ACCT_TXN: invalid exchange rate';
  end if;

  rate_res := public.pay_resolve_rate(nullif(payload->>'project_id',''), nullif(payload->>'exchange_rate','')::numeric);
  fx := (rate_res->>'rate')::numeric;
  if cur = 'IQD' then a_iqd := round(amt,2); a_usd := round(amt / fx, 2);
  else a_usd := round(amt,2); a_iqd := round(amt * fx, 2); end if;

  insert into public.pay_commissions
    (commission_no, employee_id, employee_email, title, project_id, client, source_txn_id,
     earning_start, earning_end, basis, rate, base_amount, base_currency, rule_snapshot,
     original_amount, original_currency, exchange_rate, rate_date, rate_source,
     amount_iqd, amount_usd, status, visible_to_employee, note, is_sample, created_by)
  values
    ('LRS-CM-' || lpad(nextval('public.pay_slip_no_seq')::text, 6, '0'),
     emp.id, emp.email,
     coalesce(nullif(payload->>'title',''), 'Commission'),
     nullif(payload->>'project_id',''), nullif(payload->>'client',''),
     nullif(payload->>'source_txn_id','')::uuid,
     nullif(payload->>'earning_start','')::date, nullif(payload->>'earning_end','')::date,
     basis, rate_pct, base_amt, nullif(upper(payload->>'base_currency'),''),
     -- The rule is frozen here. Later changes to commission defaults cannot
     -- reach a commission that already exists.
     jsonb_build_object('basis', basis, 'rate', rate_pct, 'base_amount', base_amt,
                        'base_currency', nullif(upper(payload->>'base_currency'),''),
                        'exchange_rate', fx, 'rate_source', rate_res->>'source',
                        'captured_at', now(), 'captured_by', a_email),
     amt, cur, fx, coalesce(nullif(payload->>'rate_date','')::date, current_date), rate_res->>'source',
     a_iqd, a_usd,
     coalesce(nullif(lower(payload->>'status'),''), 'pending_review'),
     coalesce((payload->>'visible_to_employee')::boolean, true),
     nullif(payload->>'note',''),
     coalesce((payload->>'is_sample')::boolean, false), a_email)
  returning * into row_com;

  perform public.acct_log(actor, row_com.project_id, 'pay_commission', row_com.id::text, 'Commission Recorded',
    null, null, null, to_jsonb(row_com), row_com.commission_no || ' · ' || emp.email);

  return jsonb_build_object('ok', true, 'commission', to_jsonb(row_com));
end;
$$;

create or replace function public.pay_decide_commission(actor jsonb, p_commission_id uuid, p_decision text, p_reason text default null)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  a_email text := public.pay_actor_email(actor);
  before_row public.pay_commissions;
  row_com public.pay_commissions;
  decision text := lower(coalesce(p_decision,''));
begin
  perform public.acct_check_perm(actor, 'payroll_approve');
  select * into before_row from public.pay_commissions where id = p_commission_id for update;
  if before_row.id is null then raise exception 'ACCT_TXN: unknown commission'; end if;
  if decision not in ('approve','reject') then raise exception 'ACCT_APPROVAL: decision must be approve or reject'; end if;
  if before_row.status not in ('estimated','pending_review') then
    raise exception 'ACCT_IMMUTABLE: % is % and cannot be decided again', before_row.commission_no, before_row.status;
  end if;
  -- The beneficiary never signs off their own commission.
  if lower(before_row.employee_email) = a_email and not public.acct_has_perm(actor, 'self_approve') then
    raise exception 'ACCT_APPROVAL: % is your own commission — a different authorised user must decide it', before_row.commission_no;
  end if;
  if lower(coalesce(before_row.created_by,'')) = a_email and not public.acct_has_perm(actor, 'self_approve') then
    raise exception 'ACCT_APPROVAL: you recorded % — a different authorised user must approve it', before_row.commission_no;
  end if;

  update public.pay_commissions
     set status = case when decision = 'approve' then 'approved' else 'rejected' end,
         approved_at = now(), approved_by = a_email, decision_reason = p_reason
   where id = p_commission_id returning * into row_com;

  perform public.acct_log(actor, row_com.project_id, 'pay_commission', row_com.id::text,
    case when decision = 'approve' then 'Commission Approved' else 'Commission Rejected' end,
    p_reason, null, to_jsonb(before_row), to_jsonb(row_com), row_com.commission_no);

  return jsonb_build_object('ok', true, 'commission', to_jsonb(row_com));
end;
$$;

create or replace function public.pay_schedule_commission(actor jsonb, p_commission_id uuid, p_period_id uuid)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  a_email text := public.pay_actor_email(actor);
  com public.pay_commissions;
  per public.pay_periods;
  row_item public.pay_items;
begin
  perform public.acct_check_perm(actor, 'payroll_manage');
  select * into com from public.pay_commissions where id = p_commission_id for update;
  if com.id is null then raise exception 'ACCT_TXN: unknown commission'; end if;
  if com.status <> 'approved' then
    raise exception 'ACCT_APPROVAL: % is % — only an approved commission can be scheduled into payroll', com.commission_no, com.status;
  end if;
  select * into per from public.pay_periods where id = p_period_id for update;
  if per.id is null then raise exception 'ACCT_TXN: unknown payroll period'; end if;
  if per.legacy_id is not null or per.status not in ('draft','pending_review') then
    raise exception 'ACCT_IMMUTABLE: payroll period % is % — schedule into an open run', per.period_no, per.status;
  end if;

  insert into public.pay_items
    (period_id, employee_id, employee_email, item_type, description, source_ref, commission_id,
     original_amount, original_currency, exchange_rate, rate_date, rate_source, rate_note,
     amount_iqd, amount_usd, project_id, status, is_sample, created_by)
  values
    (per.id, com.employee_id, com.employee_email, 'commission', com.title, com.commission_no, com.id,
     com.original_amount, com.original_currency, com.exchange_rate, com.rate_date, com.rate_source,
     'Commission snapshot ' || com.commission_no,
     com.amount_iqd, com.amount_usd, com.project_id, 'draft', com.is_sample, a_email)
  returning * into row_item;

  update public.pay_commissions
     set status = 'scheduled', period_id = per.id, item_id = row_item.id
   where id = p_commission_id;

  perform public.acct_log(actor, com.project_id, 'pay_commission', com.id::text, 'Commission Scheduled In Payroll',
    null, null, null, to_jsonb(row_item), com.commission_no || ' → ' || per.period_no);

  return jsonb_build_object('ok', true, 'item', to_jsonb(row_item));
end;
$$;

create or replace function public.pay_publish_period(actor jsonb, p_period_id uuid)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  a_email text := public.pay_actor_email(actor);
  per public.pay_periods;
begin
  perform public.acct_check_perm(actor, 'payroll_publish');
  select * into per from public.pay_periods where id = p_period_id for update;
  if per.id is null then raise exception 'ACCT_TXN: unknown payroll period'; end if;
  if per.status not in ('approved','scheduled','partially_paid','paid') then
    raise exception 'ACCT_APPROVAL: % is % — only an approved run can be published to employees', per.period_no, per.status;
  end if;
  update public.pay_periods set published_at = coalesce(published_at, now()), published_by = a_email
   where id = p_period_id returning * into per;
  perform public.acct_log(actor, null, 'pay_period', per.id::text, 'Payslips Published',
    null, null, null, to_jsonb(per) - 'details', per.period_no);
  return jsonb_build_object('ok', true, 'period', to_jsonb(per) - 'details');
end;
$$;

-- Keep editor inputs for the next device, but always derive amounts and
-- payment identifiers from the actual items and unreversed payments.
create or replace function public.pay_editor_period(p public.pay_periods)
returns jsonb language sql stable set search_path = '' as $$
  select to_jsonb(p) || case when p.legacy_id is null then '{}'::jsonb else
    (select jsonb_build_object(
         'exchange_rate', max(i.exchange_rate),
         'gross_pay', coalesce(sum(i.original_amount) filter (where public.pay_item_sign(i.item_type) > 0),0),
         'net_pay', coalesce(sum(i.original_amount * public.pay_item_sign(i.item_type)),0),
         'total_company_cost', coalesce(sum(i.original_amount) filter (where public.pay_item_is_cost(i.item_type)),0))
       from public.pay_items i
      where i.period_id = p.id and i.deleted_at is null and i.status not in ('void','reversed'))
    || (select jsonb_build_object(
         'payment_id', case when count(*) = 1 then min(pp.id::text) end,
         'paid_amount', coalesce(sum(pp.original_amount),0))
       from public.pay_payments pp where pp.period_id = p.id and pp.status = 'paid')
    end;
$$;
revoke all on function public.pay_editor_period(public.pay_periods) from public, anon, authenticated;

-- An editor save replaces one person's whole draft in a single transaction.
-- Keep the replaced components and the audit trail. A failure anywhere
-- (including submission) rolls back the period, replacements and audit.
create or replace function public.pay_sync_draft(actor jsonb, payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  a_email text := public.pay_actor_email(actor);
  ref text := nullif(trim(payload->>'legacy_id'),'');
  v_email text := lower(trim(payload->>'employee_email'));
  pid uuid := nullif(payload->>'period_id','')::uuid;
  cur text := upper(payload->>'currency');
  per public.pay_periods;
  old_period jsonb;
  part jsonb;
  editor jsonb;
  submit_now boolean := coalesce((payload->>'submit')::boolean, false);
begin
  perform public.acct_check_perm(actor,'payroll_manage');
  perform public.acct_check_perm(actor,'payroll_view_all');
  if ref is null or length(ref) > 200 or cur is null or cur not in ('USD','IQD') then
    raise exception 'ACCT_TXN: a stable payroll reference and currency are required';
  end if;
  if not exists (select 1 from public.pay_employees e where e.email = v_email) then
    raise exception 'ACCT_TXN: unknown payroll employee';
  end if;
  if jsonb_typeof(payload->'items') is distinct from 'array' or jsonb_array_length(payload->'items') not between 1 and 6 then
    raise exception 'ACCT_TXN: supply a payroll draft with up to six components';
  end if;

  select coalesce(jsonb_object_agg(key,value),'{}'::jsonb) into editor
    from jsonb_each(coalesce(payload->'details','{}'::jsonb))
   where jsonb_typeof(value) in ('number','string','boolean','null')
     and key in ('payType','regularHours','regularRate','baseSalary','overtimeHours',
       'overtimeRate','bonus','allowances','reimbursement','federalWithholding',
       'socialSecurityEmployee','medicareEmployee','additionalMedicareEmployee',
       'stateTaxEmployee','otherEmployeeDeductions','employerSocialSecurity',
       'employerMedicare','federalUnemployment','stateUnemployment','workersComp',
       'otherEmployerCost','paymentMethod','checkOrTransactionRef','projectId',
       'notes','taxState','taxWarning','calculationMode','fxRate');

  if pid is null then
    if exists (select 1 from public.pay_periods where legacy_id = ref) then
      raise exception 'ACCT_IMMUTABLE: this payroll already exists. Refresh before editing';
    end if;
    pid := (public.pay_open_period(actor, payload - 'is_sample')#>>'{period,id}')::uuid;
  end if;
  select * into per from public.pay_periods where id = pid for update;
  if per.id is null then raise exception 'ACCT_TXN: unknown payroll period'; end if;
  if per.status not in ('draft','rejected') or per.published_at is not null then
    raise exception 'ACCT_IMMUTABLE: only an unsubmitted or rejected draft can be edited';
  end if;
  if per.legacy_id is not null and (per.legacy_id <> ref or per.employee_email is distinct from v_email
      or per.updated_at is distinct from nullif(payload->>'expected_updated_at','')::timestamptz) then
    raise exception 'ACCT_IMMUTABLE: this payroll changed. Refresh and review the latest draft';
  end if;

  -- Pre-upgrade engine rows have a period_id but no legacy_id. Only their
  -- preparer can adopt a simple, single-person draft. Never remove an
  -- accounting link, scheduled commission or another employee's item.
  if (per.legacy_id is null and per.created_by_email is distinct from a_email)
    or exists (select 1 from public.pay_items i where i.period_id = pid and i.deleted_at is null
      and (i.employee_email <> v_email or i.status not in ('draft','rejected')
        or i.commission_id is not null or i.txn_id is not null
        or (per.legacy_id is null and i.created_by is distinct from a_email)
        or i.item_type not in ('base_salary','bonus','allowance','deduction','reimbursement','employer_cost'))) then
    raise exception 'ACCT_IMMUTABLE: review the existing items in the payroll portal';
  end if;
  old_period := to_jsonb(per) - 'details';
  update public.pay_items set deleted_at = now(), deleted_by = a_email, delete_reason = 'Draft replaced'
    where period_id = pid and deleted_at is null;
  update public.pay_periods set legacy_id = ref, employee_email = v_email, details = editor,
    period_start = (payload->>'period_start')::date, period_end = (payload->>'period_end')::date,
    pay_date = nullif(payload->>'pay_date','')::date, currency = cur,
    label = nullif(payload->>'label',''), region = coalesce(nullif(payload->>'region',''),'Iraq'),
    status = 'draft', submitted_at = null, submitted_by = null,
    approved_at = null, approved_by = null, decision_reason = null
    where id = pid returning * into per;

  for part in select value from jsonb_array_elements(payload->'items') loop
    if coalesce(part->>'item_type','') not in ('base_salary','bonus','allowance','deduction','reimbursement','employer_cost')
       or coalesce((part->>'amount')::numeric,0) <= 0
       or (part->>'amount')::numeric <> round((part->>'amount')::numeric,2)
       or exists (select 1 from public.pay_items where period_id = pid and deleted_at is null and item_type = part->>'item_type') then
      raise exception 'ACCT_TXN: invalid or duplicate payroll component';
    end if;
    perform public.pay_insert_item(actor, jsonb_build_object(
      'period_id',pid, 'employee_email',v_email, 'item_type',part->>'item_type', 'amount',part->'amount',
      'description',part->>'description', 'currency',cur, 'project_id',payload->>'project_id',
      'exchange_rate',payload->>'exchange_rate'), true);
  end loop;
  perform public.acct_log(actor,null,'pay_period',pid::text,'Payroll Draft Saved',
    null,null,old_period,to_jsonb(per) - 'details',per.period_no);

  if submit_now then
    perform public.pay_submit_period(actor,pid,null);
    select * into per from public.pay_periods where id = pid;
  end if;
  return jsonb_build_object('ok',true,'period',public.pay_editor_period(per),
    'items_count',jsonb_array_length(payload->'items'));
end;
$$;
revoke all on function public.pay_sync_draft(jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.pay_sync_draft(jsonb,jsonb) to authenticated;

create or replace function public.pay_record_payment(actor jsonb, payload jsonb)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  a_email text := public.pay_actor_email(actor);
  per public.pay_periods;
  emp public.pay_employees;
  cur text := upper(coalesce(payload->>'currency', payload->>'original_currency',''));
  amt numeric(18,2) := coalesce((payload->>'amount')::numeric, (payload->>'original_amount')::numeric);
  rate_res jsonb;
  rate numeric(14,6);
  a_iqd numeric(18,2);
  a_usd numeric(18,2);
  row_pay public.pay_payments;
  new_status text;
  due numeric;
begin
  perform public.acct_check_perm(actor, 'payroll_pay');
  select * into per from public.pay_periods where id = (payload->>'period_id')::uuid for update;
  if per.id is null then raise exception 'ACCT_TXN: unknown payroll period'; end if;
  if payload ? 'expected_updated_at'
     and nullif(payload->>'expected_updated_at','')::timestamptz is distinct from per.updated_at then
    raise exception 'ACCT_IMMUTABLE: this payroll changed. Refresh before recording payment';
  end if;
  if per.status not in ('approved','scheduled','partially_paid','paid') then
    raise exception 'ACCT_APPROVAL: % is % — a payment can only be recorded against an approved run', per.period_no, per.status;
  end if;
  select * into emp from public.pay_employees where email = lower(coalesce(payload->>'employee_email',''));
  if emp.id is null then raise exception 'ACCT_TXN: unknown employee "%"', payload->>'employee_email'; end if;
  if amt is null or amt <= 0 or amt = 'NaN'::numeric then
    raise exception 'ACCT_TXN: a payment amount must be a positive number';
  end if;
  if cur = '' then cur := per.currency; end if;
  select b.net - b.paid into due from public.pay_balances(per.id,emp.email) b where b.currency = cur;
  if due is null then
    raise exception 'ACCT_TXN: no approved payroll for this employee in that currency';
  end if;
  if amt > due then
    raise exception 'ACCT_TXN: payment exceeds the employee balance of % %', due, cur;
  end if;
  if nullif(payload->>'exchange_rate','')::numeric = 'NaN'::numeric
      or nullif(payload->>'exchange_rate','')::numeric <= 0 then
    raise exception 'ACCT_TXN: invalid exchange rate';
  end if;

  rate_res := public.pay_resolve_rate(null, nullif(payload->>'exchange_rate','')::numeric);
  rate := (rate_res->>'rate')::numeric;
  if cur = 'IQD' then a_iqd := round(amt,2); a_usd := round(amt / rate, 2);
  else a_usd := round(amt,2); a_iqd := round(amt * rate, 2); end if;

  insert into public.pay_payments
    (period_id, employee_id, employee_email, paid_on, method, reference,
     original_amount, original_currency, exchange_rate, rate_date, rate_source,
     amount_iqd, amount_usd, created_by)
  values
    (per.id, emp.id, emp.email,
     coalesce(nullif(payload->>'paid_on','')::date, current_date),
     nullif(payload->>'method',''), nullif(payload->>'reference',''),
     amt, cur, rate, coalesce(nullif(payload->>'rate_date','')::date, current_date), rate_res->>'source',
     a_iqd, a_usd, a_email)
  returning * into row_pay;

  new_status := public.pay_period_recompute(per.id);

  perform public.acct_log(actor, null, 'pay_payment', row_pay.id::text, 'Payroll Payment Recorded',
    nullif(payload->>'reason',''), null, null, to_jsonb(row_pay) - 'reference',
    per.period_no || ' · ' || emp.email);

  select * into per from public.pay_periods where id = row_pay.period_id;
  return jsonb_build_object('ok', true, 'payment', to_jsonb(row_pay), 'period_status', new_status,
    'period', jsonb_build_object('id',per.id, 'status',per.status, 'updated_at',per.updated_at));
end;
$$;

create or replace function public.pay_reverse_payment(actor jsonb, p_payment_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  a_email text := public.pay_actor_email(actor);
  src public.pay_payments;
  per public.pay_periods;
  row_pay public.pay_payments;
  new_status text;
begin
  perform public.acct_check_perm(actor, 'payroll_pay');
  if coalesce(trim(p_reason),'') = '' then
    raise exception 'ACCT_TXN: a reversal needs a reason';
  end if;
  -- Lock the run before reading the payment so concurrent reversals cannot
  -- both see a paid original or race a replacement payment.
  select * into per from public.pay_periods where id =
    (select period_id from public.pay_payments where id = p_payment_id) for update;
  select * into src from public.pay_payments where id = p_payment_id for update;
  if src.id is null then raise exception 'ACCT_TXN: unknown payment'; end if;
  if per.status not in ('approved','partially_paid','paid','scheduled') then
    raise exception 'ACCT_IMMUTABLE: cannot reverse a payment in an inactive period';
  end if;
  if src.status = 'reversed' then raise exception 'ACCT_IMMUTABLE: that payment is already reversed'; end if;

  -- The original stays. The correction is a second row, so the employee's
  -- history shows what happened rather than quietly losing a payment.
  update public.pay_payments set status = 'reversed', reversal_reason = p_reason where id = p_payment_id;
  insert into public.pay_payments
    (period_id, employee_id, employee_email, paid_on, method, reference,
     original_amount, original_currency, exchange_rate, rate_date, rate_source,
     amount_iqd, amount_usd, status, reverses_id, reversal_reason, created_by)
  values
    (src.period_id, src.employee_id, src.employee_email, current_date, src.method, src.reference,
     src.original_amount, src.original_currency, src.exchange_rate, src.rate_date, src.rate_source,
     -src.amount_iqd, -src.amount_usd, 'reversed', src.id, p_reason, a_email)
  returning * into row_pay;

  new_status := public.pay_period_recompute(src.period_id);

  perform public.acct_log(actor, null, 'pay_payment', src.id::text, 'Payroll Payment Reversed',
    p_reason, null, to_jsonb(src) - 'reference', to_jsonb(row_pay) - 'reference', src.employee_email);

  select * into per from public.pay_periods where id = row_pay.period_id;
  return jsonb_build_object('ok', true, 'reversal', to_jsonb(row_pay), 'period_status', new_status,
    'period', jsonb_build_object('id',per.id, 'status',per.status, 'updated_at',per.updated_at));
end;
$$;

create or replace function public.pay_admin_overview(actor jsonb, p_limit int default 200)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare lim int := least(greatest(coalesce(p_limit,200),1),1000);
begin
  perform public.pay_actor_email(actor);
  perform public.acct_check_perm(actor, 'payroll_view_all');
  return jsonb_build_object(
    'ok', true,
    'employees', (select coalesce(jsonb_agg(to_jsonb(e) order by e.full_name), '[]'::jsonb)
                    from public.pay_employees e),
    'periods', (select coalesce(jsonb_agg(public.pay_editor_period(p::public.pay_periods) order by p.period_start desc, p.updated_at desc), '[]'::jsonb)
                  from (select * from public.pay_periods order by period_start desc, updated_at desc limit lim) p),
    'commissions', (select coalesce(jsonb_agg(to_jsonb(c) order by c.created_at desc), '[]'::jsonb)
                      from (select * from public.pay_commissions order by created_at desc limit lim) c),
    'mapping_queue', (select coalesce(jsonb_agg(jsonb_build_object(
                        'id', q.id, 'txn_id', q.txn_id, 'status', q.status,
                        'suggested_email', q.suggested_email,
                        'txn_no', t.txn_no, 'description', t.description, 'category', t.category,
                        'amount', t.original_amount, 'currency', t.original_currency,
                        'amount_iqd', t.amount_iqd, 'txn_date', t.txn_date) order by t.txn_date desc), '[]'::jsonb)
                      from public.pay_mapping_queue q join public.acct_transactions t on t.id = q.txn_id
                     where q.status = 'open'),
    'hr_queue', (select coalesce(jsonb_agg(jsonb_build_object(
                    'employee_email', h.employee_email, 'gap', h.gap) ), '[]'::jsonb)
                   from public.pay_hr_queue h where h.status = 'open'),
    'computed_at', now());
end;
$$;

create or replace function public.pay_my_statement(
  actor jsonb,
  p_from date default null,
  p_to date default null,
  p_employee_email text default null)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  a_email text := public.pay_actor_email(actor);
  subject text := public.pay_resolve_subject(actor, p_employee_email);
  emp public.pay_employees;
  d_from date := p_from;
  d_to date := coalesce(p_to, current_date);
  show_pending boolean;
  periods jsonb := '[]'::jsonb;
  commissions jsonb := '[]'::jsonb;
  months jsonb := '[]'::jsonb;
  tot record;
  paid_row record;
  pend_row record;
  by_cur jsonb := '{}'::jsonb;
  cur_row record;
  period_count int := 0;
  start_note text := null;
begin
  select * into emp from public.pay_employees where email = subject;
  if emp.id is null then
    return jsonb_build_object('ok', true, 'found', false, 'employee_email', subject,
      'note', 'No payroll record is set up for this account yet.');
  end if;

  -- Another person's pay is a deliberate act and is written down.
  if subject <> a_email then
    perform public.acct_log(actor, null, 'pay_employee', emp.id::text, 'Employee Pay Viewed',
      null, null, null, jsonb_build_object('subject', subject, 'from', d_from, 'to', d_to), subject);
  end if;

  show_pending := emp.show_pending_commissions;

  -- "Since joining" uses the official start date, and only that. When it is
  -- missing the range simply opens up and the gap is already queued for HR.
  if d_from is null and coalesce(p_employee_email,'') = '' then
    d_from := emp.employment_start;
  end if;
  if emp.employment_start is null then
    start_note := 'Employment start date is not recorded — showing all available payroll history.';
  end if;

  -- ---- period rows (published only) ----
  select coalesce(jsonb_agg(x order by x->>'period_start' desc), '[]'::jsonb), count(*)
    into periods, period_count
  from (
    select jsonb_build_object(
      'period_id', p.id,
      'period_no', p.period_no,
      'label', p.label,
      'period_start', p.period_start,
      'period_end', p.period_end,
      'pay_date', p.pay_date,
      'currency', p.currency,
      'status', s.status,
      'published_at', p.published_at,
      'base_salary_iqd', coalesce(sum(i.amount_iqd) filter (where i.item_type = 'base_salary'), 0),
      'commission_iqd', coalesce(sum(i.amount_iqd) filter (where i.item_type = 'commission'), 0),
      'bonus_iqd', coalesce(sum(i.amount_iqd) filter (where i.item_type in ('bonus','allowance')), 0),
      'deduction_iqd', coalesce(sum(i.amount_iqd) filter (where i.item_type = 'deduction'), 0),
      'advance_repayment_iqd', coalesce(sum(i.amount_iqd) filter (where i.item_type = 'advance_repayment'), 0),
      'reimbursement_iqd', coalesce(sum(i.amount_iqd) filter (where i.item_type = 'reimbursement'), 0),
      'net_iqd', coalesce(sum(public.pay_item_sign(i.item_type) * i.amount_iqd), 0),
      'net_usd', coalesce(sum(public.pay_item_sign(i.item_type) * i.amount_usd), 0),
      'paid_iqd', s.paid_iqd,
      'paid_usd', s.paid_usd,
      'cash_paid_iqd', s.cash_paid_iqd,
      'fx_difference_iqd', s.fx_difference_iqd,
      'last_paid_on', s.last_paid_on,
      'currencies', (select coalesce(jsonb_agg(distinct i2.original_currency), '[]'::jsonb)
                       from public.pay_items i2
                      where i2.period_id = p.id and i2.employee_email = emp.email and i2.deleted_at is null
                        and i2.status = 'approved' and i2.item_type <> 'employer_cost'),
      'items', (select coalesce(jsonb_agg(jsonb_build_object(
                    'id', i3.id, 'item_type', i3.item_type, 'description', i3.description,
                    'original_amount', i3.original_amount, 'original_currency', i3.original_currency,
                    'exchange_rate', i3.exchange_rate, 'rate_date', i3.rate_date, 'rate_source', i3.rate_source,
                    'amount_iqd', i3.amount_iqd, 'amount_usd', i3.amount_usd,
                    'sign', public.pay_item_sign(i3.item_type), 'status', i3.status)
                    order by i3.item_type), '[]'::jsonb)
                  from public.pay_items i3
                 where i3.period_id = p.id and i3.employee_email = emp.email
                   and i3.deleted_at is null and i3.status = 'approved' and i3.item_type <> 'employer_cost')
    ) as x
    from public.pay_periods p
    join public.pay_items i on i.period_id = p.id and i.employee_email = emp.email
                           and i.deleted_at is null and i.status = 'approved' and i.item_type <> 'employer_cost'
    cross join lateral public.pay_settlement(p.id,emp.email) s
   where p.published_at is not null
     and p.status in ('approved','scheduled','partially_paid','paid')
     and (d_from is null or p.period_end >= d_from)
     and p.period_start <= d_to
   group by p.id, s.status, s.paid_iqd, s.paid_usd, s.cash_paid_iqd, s.fx_difference_iqd, s.last_paid_on
  ) rows;

  -- ---- totals, in IQD-equivalent snapshots plus a per-currency split ----
  select
    coalesce(sum(i.amount_iqd) filter (where i.item_type = 'base_salary'), 0) as base_iqd,
    coalesce(sum(i.amount_iqd) filter (where i.item_type = 'commission'), 0) as comm_iqd,
    coalesce(sum(i.amount_iqd) filter (where i.item_type in ('bonus','allowance')), 0) as bonus_iqd,
    coalesce(sum(i.amount_iqd) filter (where i.item_type = 'deduction'), 0) as ded_iqd,
    coalesce(sum(i.amount_iqd) filter (where i.item_type = 'advance_repayment'), 0) as adv_iqd,
    coalesce(sum(i.amount_iqd) filter (where i.item_type = 'reimbursement'), 0) as reim_iqd,
    coalesce(sum(public.pay_item_sign(i.item_type) * i.amount_iqd), 0) as net_iqd,
    coalesce(sum(public.pay_item_sign(i.item_type) * i.amount_usd), 0) as net_usd
    into tot
    from public.pay_items i
    join public.pay_periods p on p.id = i.period_id
   where i.employee_email = emp.email and i.deleted_at is null and i.status = 'approved' and i.item_type <> 'employer_cost'
     and p.published_at is not null and p.status in ('approved','scheduled','partially_paid','paid')
     and (d_from is null or p.period_end >= d_from) and p.period_start <= d_to;

  select coalesce(sum((r->>'paid_iqd')::numeric),0) as paid_iqd,
         coalesce(sum((r->>'paid_usd')::numeric),0) as paid_usd,
         coalesce(sum((r->>'cash_paid_iqd')::numeric),0) as cash_paid_iqd,
         coalesce(sum((r->>'fx_difference_iqd')::numeric),0) as fx_difference_iqd,
         max((r->>'last_paid_on')::date) as last_paid
    into paid_row from jsonb_array_elements(periods) r;

  -- Currency split. USD and IQD are reported side by side and never summed
  -- into one number: the IQD figures above are historical snapshots, not a
  -- live conversion, and mixing the two would invent money.
  for cur_row in
    select i.original_currency as cur,
           sum(public.pay_item_sign(i.item_type) * i.original_amount) as net_original
      from public.pay_items i
      join public.pay_periods p on p.id = i.period_id
     where i.employee_email = emp.email and i.deleted_at is null and i.status = 'approved' and i.item_type <> 'employer_cost'
       and p.published_at is not null and p.status in ('approved','scheduled','partially_paid','paid')
       and (d_from is null or p.period_end >= d_from) and p.period_start <= d_to
     group by i.original_currency
  loop
    by_cur := by_cur || jsonb_build_object(cur_row.cur, jsonb_build_object('net', cur_row.net_original));
  end loop;

  -- ---- monthly series for the charts ----
  select coalesce(jsonb_agg(m order by m->>'month'), '[]'::jsonb) into months
  from (
    select jsonb_build_object(
      'month', to_char(p.period_start, 'YYYY-MM'),
      'base_iqd', coalesce(sum(i.amount_iqd) filter (where i.item_type = 'base_salary'), 0),
      'commission_iqd', coalesce(sum(i.amount_iqd) filter (where i.item_type = 'commission'), 0),
      'bonus_iqd', coalesce(sum(i.amount_iqd) filter (where i.item_type in ('bonus','allowance')), 0),
      'net_iqd', coalesce(sum(public.pay_item_sign(i.item_type) * i.amount_iqd), 0)
    ) as m
    from public.pay_periods p
    join public.pay_items i on i.period_id = p.id and i.employee_email = emp.email
                           and i.deleted_at is null and i.status = 'approved' and i.item_type <> 'employer_cost'
   where p.published_at is not null and p.status in ('approved','scheduled','partially_paid','paid')
     and (d_from is null or p.period_end >= d_from) and p.period_start <= d_to
   group by to_char(p.period_start, 'YYYY-MM')
  ) mm;

  -- ---- commissions ----
  -- Pending ones appear only when policy allows it, and always carry their
  -- own status so they can never read as money already received.
  select coalesce(jsonb_agg(c order by c->>'created_at' desc), '[]'::jsonb) into commissions
  from (
    select jsonb_build_object(
      'id', c.id, 'commission_no', c.commission_no, 'title', c.title,
      'project_id', c.project_id, 'client', c.client,
      'earning_start', c.earning_start, 'earning_end', c.earning_end,
      'basis', c.basis, 'rate', c.rate, 'base_amount', c.base_amount, 'base_currency', c.base_currency,
      'rule_snapshot', c.rule_snapshot,
      'original_amount', c.original_amount, 'original_currency', c.original_currency,
      'exchange_rate', c.exchange_rate, 'rate_date', c.rate_date, 'rate_source', c.rate_source,
      'amount_iqd', c.amount_iqd, 'amount_usd', c.amount_usd,
      'status', c.status, 'submitted_at', c.submitted_at, 'approved_at', c.approved_at,
      'approved_by', c.approved_by, 'paid_at', c.paid_at,
      'period_no', (select p2.period_no from public.pay_periods p2 where p2.id = c.period_id),
      'reverses_id', c.reverses_id,
      'created_at', c.created_at
    ) as c
    from public.pay_commissions c
   where c.employee_email = emp.email
     and c.visible_to_employee
     and (c.status not in ('estimated','pending_review') or show_pending)
     and (d_from is null or coalesce(c.earning_end, c.created_at::date) >= d_from)
     and coalesce(c.earning_start, c.created_at::date) <= d_to
  ) cc;

  select coalesce(sum(c.amount_iqd) filter (where c.status in ('approved','scheduled','paid')), 0) as approved_iqd,
         coalesce(sum(c.amount_iqd) filter (where c.status in ('estimated','pending_review')), 0) as pending_iqd
    into pend_row
    from public.pay_commissions c
   where c.employee_email = emp.email and c.visible_to_employee
     and (d_from is null or coalesce(c.earning_end, c.created_at::date) >= d_from)
     and coalesce(c.earning_start, c.created_at::date) <= d_to;

  return jsonb_build_object(
    'ok', true,
    'found', true,
    'viewed_by_self', subject = a_email,
    'employee', jsonb_build_object(
      'email', emp.email, 'employee_no', emp.employee_no, 'full_name', emp.full_name,
      'position', emp.position, 'department', emp.department, 'region', emp.region,
      'employment_start', emp.employment_start, 'employment_type', emp.employment_type,
      'pay_schedule', emp.pay_schedule, 'salary_currency', emp.salary_currency,
      'base_salary', emp.base_salary,
      -- Never the raw account: only enough to recognise it.
      'payment_method', emp.payment_method,
      'payment_ref_masked', case when coalesce(emp.payment_ref,'') = '' then null
                                 else repeat('•', greatest(length(emp.payment_ref) - 4, 0)) || right(emp.payment_ref, 4) end,
      'show_pending_commissions', emp.show_pending_commissions),
    'range', jsonb_build_object('from', d_from, 'to', d_to, 'note', start_note),
    'totals', jsonb_build_object(
      'base_salary_iqd', tot.base_iqd,
      'commission_iqd', tot.comm_iqd,
      'bonus_iqd', tot.bonus_iqd,
      'deduction_iqd', tot.ded_iqd,
      'advance_repayment_iqd', tot.adv_iqd,
      'reimbursement_iqd', tot.reim_iqd,
      'net_iqd', tot.net_iqd,
      'net_usd', tot.net_usd,
      'paid_iqd', paid_row.paid_iqd,
      'paid_usd', paid_row.paid_usd,
      'cash_paid_iqd', paid_row.cash_paid_iqd,
      'fx_difference_iqd', paid_row.fx_difference_iqd,
      'outstanding_iqd', round(tot.net_iqd - paid_row.paid_iqd, 2),
      'approved_commission_iqd', pend_row.approved_iqd,
      'pending_commission_iqd', pend_row.pending_iqd,
      'periods', period_count,
      'average_month_iqd', case when period_count > 0 then round(tot.net_iqd / period_count, 2) else 0 end,
      'last_paid_on', paid_row.last_paid),
    'by_currency', by_cur,
    'periods', periods,
    'months', months,
    'commissions', commissions,
    'computed_at', now());
end;
$$;

create or replace function public.pay_payslip(actor jsonb, p_period_id uuid, p_employee_email text default null)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  a_email text := public.pay_actor_email(actor);
  subject text := public.pay_resolve_subject(actor, p_employee_email);
  emp public.pay_employees;
  per public.pay_periods;
  items jsonb;
  payments jsonb;
  net_iqd numeric(18,2);
  gross_iqd numeric(18,2);
  settlement record;
begin
  select * into emp from public.pay_employees where email = subject;
  if emp.id is null then raise exception 'ACCT_TXN: no payroll record for this account'; end if;
  select * into per from public.pay_periods where id = p_period_id;
  if per.id is null then raise exception 'ACCT_TXN: unknown payroll period'; end if;
  if per.published_at is null and not public.pay_can_view_all(actor) then
    raise exception 'ACCT_APPROVAL: that payslip has not been published yet';
  end if;

  if subject <> a_email then
    perform public.acct_log(actor, null, 'pay_payslip', per.id::text, 'Payslip Downloaded',
      null, null, null, jsonb_build_object('subject', subject, 'period', per.period_no), subject);
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'item_type', i.item_type, 'description', i.description,
           'original_amount', i.original_amount, 'original_currency', i.original_currency,
           'exchange_rate', i.exchange_rate, 'rate_date', i.rate_date, 'rate_source', i.rate_source,
           'amount_iqd', i.amount_iqd, 'amount_usd', i.amount_usd,
           'sign', public.pay_item_sign(i.item_type)) order by i.item_type, i.created_at), '[]'::jsonb),
         coalesce(sum(public.pay_item_sign(i.item_type) * i.amount_iqd), 0),
         coalesce(sum(i.amount_iqd) filter (where public.pay_item_sign(i.item_type) > 0), 0)
    into items, net_iqd, gross_iqd
    from public.pay_items i
   where i.period_id = per.id and i.employee_email = emp.email
     and i.deleted_at is null and i.status = 'approved' and i.item_type <> 'employer_cost';

  if jsonb_array_length(items) = 0 then
    raise exception 'ACCT_TXN: no approved payslip for this employee';
  end if;
  select * into settlement from public.pay_settlement(per.id,emp.email);

  select coalesce(jsonb_agg(jsonb_build_object(
           'paid_on', pp.paid_on, 'amount', pp.original_amount, 'currency', pp.original_currency,
           'amount_iqd', pp.amount_iqd, 'status', pp.status,
           'method', pp.method,
           'reference_masked', case when coalesce(pp.reference,'') = '' then null
                                    else repeat('•', greatest(length(pp.reference) - 4, 0)) || right(pp.reference, 4) end,
           'reversal_reason', pp.reversal_reason) order by pp.paid_on), '[]'::jsonb)
    into payments
    from public.pay_payments pp
   where pp.period_id = per.id and pp.employee_email = emp.email;

  return jsonb_build_object(
    'ok', true,
    'slip_no', per.period_no || '-' || coalesce(emp.employee_no, right(emp.id::text, 6)),
    'verification', encode(sha256(convert_to(per.id::text || emp.id::text || per.period_no, 'UTF8')), 'hex'),
    'employer', jsonb_build_object('name', 'Larsa Engineering'),
    'employee', jsonb_build_object(
      'email', emp.email, 'employee_no', emp.employee_no, 'full_name', emp.full_name,
      'position', emp.position, 'department', emp.department,
      'employment_start', emp.employment_start,
      'payment_method', emp.payment_method,
      'payment_ref_masked', case when coalesce(emp.payment_ref,'') = '' then null
                                 else repeat('•', greatest(length(emp.payment_ref) - 4, 0)) || right(emp.payment_ref, 4) end),
    'period', jsonb_build_object(
      'period_no', per.period_no, 'label', per.label,
      'period_start', per.period_start, 'period_end', per.period_end,
      'pay_date', per.pay_date, 'currency', per.currency, 'status', settlement.status,
      'published_at', per.published_at, 'approved_by', per.approved_by, 'approved_at', per.approved_at),
    'items', items,
    'payments', payments,
    'gross_iqd', gross_iqd,
    'net_iqd', net_iqd,
    'paid_iqd', settlement.paid_iqd,
    'cash_paid_iqd', settlement.cash_paid_iqd,
    'fx_difference_iqd', settlement.fx_difference_iqd,
    'outstanding_iqd', round(net_iqd - settlement.paid_iqd, 2),
    'payment_state', case when settlement.status = 'approved' then 'approved_unpaid'
                          else settlement.status end,
    'computed_at', now());
end;
$$;

create or replace function public.pay_period_detail(actor jsonb, p_period_id uuid)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  per public.pay_periods;
  lines jsonb;
  payments jsonb;
  net_iqd numeric(18,2);
  settlement record;
  by_cur jsonb := '{}'::jsonb;
  cur_row record;
begin
  -- Seeing a whole run means seeing everybody's pay in it, so this is the
  -- confidential permission and nothing less.
  perform public.pay_actor_email(actor);
  perform public.acct_check_perm(actor, 'payroll_view_all');

  select * into per from public.pay_periods where id = p_period_id;
  if per.id is null then raise exception 'ACCT_TXN: unknown payroll period'; end if;

  -- One line per employee in the run, with the components kept apart.
  select coalesce(jsonb_agg(x order by x->>'full_name'), '[]'::jsonb) into lines
  from (
    select jsonb_build_object(
      'employee_email', i.employee_email,
      'full_name', coalesce(e.full_name, i.employee_email),
      'employee_no', e.employee_no,
      'position', e.position,
      'base_salary_iqd', coalesce(sum(i.amount_iqd) filter (where i.item_type = 'base_salary'), 0),
      'commission_iqd', coalesce(sum(i.amount_iqd) filter (where i.item_type = 'commission'), 0),
      'bonus_iqd', coalesce(sum(i.amount_iqd) filter (where i.item_type in ('bonus','allowance')), 0),
      'deduction_iqd', coalesce(sum(i.amount_iqd) filter (where i.item_type = 'deduction'), 0),
      'advance_repayment_iqd', coalesce(sum(i.amount_iqd) filter (where i.item_type = 'advance_repayment'), 0),
      'reimbursement_iqd', coalesce(sum(i.amount_iqd) filter (where i.item_type = 'reimbursement'), 0),
      'employer_cost_iqd', coalesce(sum(i.amount_iqd) filter (where i.item_type = 'employer_cost'), 0),
      'net_iqd', coalesce(sum(public.pay_item_sign(i.item_type) * i.amount_iqd), 0),
      'items', jsonb_agg(jsonb_build_object(
          'id', i.id, 'item_type', i.item_type, 'description', i.description,
          'original_amount', i.original_amount, 'original_currency', i.original_currency,
          'exchange_rate', i.exchange_rate, 'sign', public.pay_item_sign(i.item_type),
          'amount_iqd', i.amount_iqd, 'status', i.status,
          -- The proof that this cost reached the ledger exactly once.
          'txn_id', i.txn_id) order by i.item_type),
      'posted_items', count(*) filter (where i.txn_id is not null),
      'paid_iqd', s.paid_iqd,
      'cash_paid_iqd', s.cash_paid_iqd,
      'fx_difference_iqd', s.fx_difference_iqd,
      'balances', (select coalesce(jsonb_agg(jsonb_build_object(
        'currency', b.currency, 'net', b.net, 'paid', b.paid,
        'outstanding', b.net - b.paid) order by b.currency), '[]'::jsonb)
        from public.pay_balances(per.id,i.employee_email) b),
      'payment_state', case when per.status in ('approved','scheduled','partially_paid','paid')
                            then s.status else per.status end
    ) as x
    from public.pay_items i
    left join public.pay_employees e on e.email = i.employee_email
    cross join lateral public.pay_settlement(per.id,i.employee_email) s
   where i.period_id = per.id and i.deleted_at is null and i.status not in ('rejected','void','reversed')
   group by i.employee_email, e.full_name, e.employee_no, e.position,
            s.paid_iqd, s.cash_paid_iqd, s.fx_difference_iqd, s.status
  ) rows;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', pp.id, 'employee_email', pp.employee_email, 'paid_on', pp.paid_on,
           'amount', pp.original_amount, 'currency', pp.original_currency,
           'amount_iqd', pp.amount_iqd, 'status', pp.status, 'method', pp.method,
           'reversal_reason', pp.reversal_reason) order by pp.paid_on desc), '[]'::jsonb)
    into payments
    from public.pay_payments pp where pp.period_id = per.id;

  select coalesce(sum(public.pay_item_sign(item_type) * amount_iqd), 0) into net_iqd
    from public.pay_items where period_id = per.id and deleted_at is null and status not in ('rejected','void','reversed');
  select * into settlement from public.pay_settlement(per.id);

  -- Currencies stay apart here too: a run can mix them and the total must
  -- never pretend otherwise.
  for cur_row in
    select original_currency as cur, sum(public.pay_item_sign(item_type) * original_amount) as net
      from public.pay_items
     where period_id = per.id and deleted_at is null and status not in ('rejected','void','reversed')
     group by original_currency
  loop
    by_cur := by_cur || jsonb_build_object(cur_row.cur, jsonb_build_object('net', cur_row.net));
  end loop;

  return jsonb_build_object(
    'ok', true,
    'period', to_jsonb(per),
    'lines', lines,
    'payments', payments,
    'net_iqd', net_iqd,
    'paid_iqd', settlement.paid_iqd,
    'cash_paid_iqd', settlement.cash_paid_iqd,
    'fx_difference_iqd', settlement.fx_difference_iqd,
    'outstanding_iqd', round(net_iqd - settlement.paid_iqd, 2),
    'by_currency', by_cur,
    'employees_in_run', jsonb_array_length(lines),
    'computed_at', now());
end;
$$;

-- No historical periods are updated during installation. The settlement
-- calculation is used for future writes and statement reads.
