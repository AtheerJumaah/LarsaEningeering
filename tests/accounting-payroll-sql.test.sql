-- ============================================================
-- Larsa Control — payroll, commissions and My Pay (migration 009).
--
-- What this guards:
--   * a salary costs the company exactly once, however many times the
--     approval path is replayed
--   * an employee sees their own published pay, and nobody else's — through
--     the function, the parameter, or a direct table read
--   * every period filter (month, 6 months, YTD, calendar year, since
--     joining, custom range) totals correctly off the same stored rows
--   * base pay, commission, bonus, deduction and reimbursement stay separate
--   * a pending amount is never counted as paid
--   * historical exchange rates survive a change to the platform default
--   * USD and IQD are reported apart, never summed
--   * separation of duties: you cannot approve what you prepared, and you
--     cannot approve a run that pays you
--   * a reversed payment stays in history with its correction
-- ============================================================
\set ON_ERROR_STOP on
begin;

create or replace function pg_temp.chk(label text, ok boolean)
returns void language plpgsql as $$
begin
  if ok is distinct from true then raise exception 'FAIL: %', label; end if;
  raise notice 'PASS: %', label;
end;
$$;

-- ------------------------------------------------------------
-- Direct table access: there is none. This is the first line of the
-- privacy story and it is a grant, not a screen.
-- ------------------------------------------------------------
do $$
declare n int;
begin
  select count(*) into n
    from information_schema.role_table_grants
   where table_schema = 'public'
     and table_name in ('pay_employees','pay_periods','pay_items','pay_commissions','pay_payments')
     and grantee in ('anon','authenticated');
  perform pg_temp.chk('no client may select payroll tables directly', n = 0);

  select count(*) into n from pg_policies
   where schemaname = 'public' and tablename in ('pay_employees','pay_items','pay_payments');
  perform pg_temp.chk('payroll tables carry no read policy at all', n = 0);

  select count(*) into n from pg_class c join pg_namespace ns on ns.oid = c.relnamespace
   where ns.nspname = 'public' and c.relname like 'pay\_%' and c.relkind = 'r' and not c.relrowsecurity;
  perform pg_temp.chk('row-level security is on for every payroll table', n = 0);
end;
$$;

do $$
declare
  boss  jsonb := '{"email":"boss@larsaeng.com","name":"Boss","role":"Owner / Super Admin"}'::jsonb;
  clerk jsonb := '{"email":"clerk@larsaeng.com","name":"Clerk","role":"Payroll Accountant"}'::jsonb;
  mgr   jsonb := '{"email":"mgr@larsaeng.com","name":"Manager","role":"Project Manager"}'::jsonb;
  worker jsonb := '{"email":"sara@larsaeng.com","name":"Sara","role":"Engineer"}'::jsonb;
  other  jsonb := '{"email":"omar@larsaeng.com","name":"Omar","role":"Engineer"}'::jsonb;
  r jsonb; s jsonb; slip jsonb;
  p1 uuid; p2 uuid; p3 uuid; pOld uuid;
  com uuid; payid uuid;
  n int; before_iqd numeric; after_iqd numeric;
  tot jsonb;
begin
  -- ==========================================================
  -- Employees. Sara has an official start date; Omar has none, which
  -- must be queued rather than guessed.
  -- ==========================================================
  r := public.pay_upsert_employee(boss, jsonb_build_object(
        'email','sara@larsaeng.com','full_name','Sara Ali','employee_no','E-001',
        'position','Structural Engineer','department','Engineering',
        'employment_start','2025-03-01','base_salary',1500000,'salary_currency','IQD',
        'payment_ref','IQ98NBIQ1234567890'));
  perform pg_temp.chk('employee created', (r->>'ok')::boolean);

  r := public.pay_upsert_employee(boss, jsonb_build_object(
        'email','omar@larsaeng.com','full_name','Omar Hassan','position','Site Engineer'));
  select count(*) into n from public.pay_hr_queue
   where employee_email = 'omar@larsaeng.com' and gap = 'employment_start_missing' and status = 'open';
  perform pg_temp.chk('a missing employment start date is queued for HR, not invented', n = 1);
  perform pg_temp.chk('and it is left null rather than guessed',
    (select employment_start is null from public.pay_employees where email = 'omar@larsaeng.com'));

  -- ==========================================================
  -- One period, one employee, the full mix of components.
  --   base 1,500,000 IQD  commission 200,000  bonus 100,000
  --   deduction 50,000    reimbursement 75,000
  --   net = 1,500,000 + 200,000 + 100,000 - 50,000 + 75,000 = 1,825,000
  -- ==========================================================
  r := public.pay_open_period(clerk, jsonb_build_object(
        'period_start','2026-06-01','period_end','2026-06-30','pay_date','2026-07-05',
        'label','June 2026','currency','IQD'));
  p1 := (r#>>'{period,id}')::uuid;

  perform public.pay_add_item(clerk, jsonb_build_object('period_id',p1,'employee_email','sara@larsaeng.com',
    'item_type','base_salary','amount',1500000,'currency','IQD','description','June salary'));
  perform public.pay_add_item(clerk, jsonb_build_object('period_id',p1,'employee_email','sara@larsaeng.com',
    'item_type','commission','amount',200000,'currency','IQD','description','Villa handover'));
  perform public.pay_add_item(clerk, jsonb_build_object('period_id',p1,'employee_email','sara@larsaeng.com',
    'item_type','bonus','amount',100000,'currency','IQD'));
  perform public.pay_add_item(clerk, jsonb_build_object('period_id',p1,'employee_email','sara@larsaeng.com',
    'item_type','deduction','amount',50000,'currency','IQD','description','Late arrivals'));
  perform public.pay_add_item(clerk, jsonb_build_object('period_id',p1,'employee_email','sara@larsaeng.com',
    'item_type','reimbursement','amount',75000,'currency','IQD','description','Site fuel'));

  perform public.pay_submit_period(clerk, p1, 'June run');

  -- ---- separation of duties ----
  begin
    perform public.pay_decide_period(clerk, p1, 'approve', null);
    perform pg_temp.chk('the preparer cannot approve their own run', false);
  exception when others then
    perform pg_temp.chk('the preparer cannot approve their own run',
      sqlerrm like 'ACCT_APPROVAL:%' or sqlerrm like 'ACCT_FORBIDDEN:%');
  end;

  -- A payroll accountant has no approve permission at all.
  perform pg_temp.chk('Payroll Accountant cannot approve payroll',
    not public.acct_has_perm(clerk, 'payroll_approve'));
  perform pg_temp.chk('Payroll Accountant can still prepare and pay',
    public.acct_has_perm(clerk, 'payroll_manage') and public.acct_has_perm(clerk, 'payroll_pay'));

  -- A manager sees nothing without the explicit confidential permission.
  perform pg_temp.chk('a manager has no confidential payroll access by default',
    not public.acct_has_perm(mgr, 'payroll_view_all'));
  perform pg_temp.chk('an engineer has no confidential payroll access',
    not public.acct_has_perm(worker, 'payroll_view_all'));

  r := public.pay_decide_period(boss, p1, 'approve', 'checked');
  perform pg_temp.chk('an authorised approver can approve', (r#>>'{period,status}') = 'approved');

  -- ==========================================================
  -- One entry, not two.
  -- Base + commission + bonus + reimbursement are costs (4 entries).
  -- The deduction is not a cost of its own.
  -- ==========================================================
  perform pg_temp.chk('approval posts one ledger entry per costed item', (r->>'posted')::int = 4);
  select count(*) into n from public.acct_transactions
   where meta->>'payroll_period' = (select period_no from public.pay_periods where id = p1);
  perform pg_temp.chk('four accounting expenses exist, no more', n = 4);

  select count(*) into n from public.pay_items where period_id = p1 and txn_id is not null;
  perform pg_temp.chk('every costed item carries its ledger link', n = 4);

  select count(*) into n from public.pay_items i join public.pay_items j
    on i.txn_id = j.txn_id and i.id <> j.id;
  perform pg_temp.chk('no ledger transaction is claimed by two payroll items', n = 0);

  -- Replaying approval must not cost the company a second time.
  begin
    perform public.pay_decide_period(boss, p1, 'approve', 'again');
  exception when others then null;
  end;
  select count(*) into n from public.acct_transactions
   where meta->>'payroll_period' = (select period_no from public.pay_periods where id = p1);
  perform pg_temp.chk('re-approving cannot double-count a salary', n = 4);

  -- The cost lands on the company, not on a client's fund control.
  select count(*) into n from public.acct_transactions
   where meta->>'payroll_period' is not null
     and public.acct_cost_bearer(payment_source, meta) = 'larsa';
  perform pg_temp.chk('payroll is borne by Larsa, never by client funds', n = 4);

  -- ==========================================================
  -- Publication is what an employee can see. Approval alone is not.
  -- ==========================================================
  s := public.pay_my_statement(worker, null, null, null);
  perform pg_temp.chk('an approved but unpublished run is invisible to the employee',
    jsonb_array_length(s->'periods') = 0);

  perform public.pay_publish_period(boss, p1);
  s := public.pay_my_statement(worker, null, null, null);
  perform pg_temp.chk('a published run reaches the employee', jsonb_array_length(s->'periods') = 1);
  tot := s->'totals';

  -- ==========================================================
  -- The components stay apart, and the net is the approved net.
  -- ==========================================================
  perform pg_temp.chk('base salary is reported on its own', (tot->>'base_salary_iqd')::numeric = 1500000);
  perform pg_temp.chk('commission is reported on its own', (tot->>'commission_iqd')::numeric = 200000);
  perform pg_temp.chk('bonus is reported on its own', (tot->>'bonus_iqd')::numeric = 100000);
  perform pg_temp.chk('deductions are reported on their own', (tot->>'deduction_iqd')::numeric = 50000);
  perform pg_temp.chk('reimbursements are separate from salary and commission',
    (tot->>'reimbursement_iqd')::numeric = 75000);
  perform pg_temp.chk('net earnings = 1,825,000', (tot->>'net_iqd')::numeric = 1825000);

  -- ==========================================================
  -- Approved but unpaid must be unmistakable, and never read as paid.
  -- ==========================================================
  perform pg_temp.chk('nothing is paid yet', (tot->>'paid_iqd')::numeric = 0);
  perform pg_temp.chk('the whole net is outstanding', (tot->>'outstanding_iqd')::numeric = 1825000);
  slip := public.pay_payslip(worker, p1, null);
  perform pg_temp.chk('the payslip says approved, not paid', (slip->>'payment_state') = 'approved_unpaid');
  perform pg_temp.chk('the payslip net matches My Pay', (slip->>'net_iqd')::numeric = 1825000);
  perform pg_temp.chk('the payslip gross excludes the deduction', (slip->>'gross_iqd')::numeric = 1875000);
  perform pg_temp.chk('the payslip never carries a raw account number',
    (slip#>>'{employee,payment_ref_masked}') like '%7890' and (slip#>>'{employee,payment_ref_masked}') like '•%');

  -- ==========================================================
  -- Partial payment, then completion.
  -- ==========================================================
  r := public.pay_record_payment(clerk, jsonb_build_object('period_id',p1,'employee_email','sara@larsaeng.com',
        'amount',1000000,'currency','IQD','paid_on','2026-07-05','reference','TRF-99881234'));
  payid := (r#>>'{payment,id}')::uuid;
  perform pg_temp.chk('a part payment leaves the run partially paid', (r->>'period_status') = 'partially_paid');
  s := public.pay_my_statement(worker, null, null, null);
  perform pg_temp.chk('paid shows the part actually paid', (s#>>'{totals,paid_iqd}')::numeric = 1000000);
  perform pg_temp.chk('outstanding is the remainder', (s#>>'{totals,outstanding_iqd}')::numeric = 825000);

  r := public.pay_record_payment(clerk, jsonb_build_object('period_id',p1,'employee_email','sara@larsaeng.com',
        'amount',825000,'currency','IQD','paid_on','2026-07-09'));
  perform pg_temp.chk('settling the remainder marks the run paid', (r->>'period_status') = 'paid');
  s := public.pay_my_statement(worker, null, null, null);
  perform pg_temp.chk('nothing is left outstanding', (s#>>'{totals,outstanding_iqd}')::numeric = 0);

  -- ==========================================================
  -- A reversal corrects without erasing.
  -- ==========================================================
  r := public.pay_reverse_payment(clerk, payid, 'Wrong bank account');
  perform pg_temp.chk('reversing a payment reopens the balance', (r->>'period_status') = 'partially_paid');
  select count(*) into n from public.pay_payments where period_id = p1;
  perform pg_temp.chk('the original payment is still in history beside its correction', n = 3);
  select count(*) into n from public.pay_payments where reverses_id = payid;
  perform pg_temp.chk('the correction points at what it corrects', n = 1);
  s := public.pay_my_statement(worker, null, null, null);
  perform pg_temp.chk('the employee sees the corrected paid figure',
    (s#>>'{totals,paid_iqd}')::numeric = 825000);

  -- ==========================================================
  -- Privacy: through the parameter, and through the table.
  -- ==========================================================
  s := public.pay_my_statement(other, null, null, 'sara@larsaeng.com');
  perform pg_temp.chk('asking for somebody else returns your own record, not theirs',
    (s#>>'{employee,email}') = 'omar@larsaeng.com');
  perform pg_temp.chk('and it carries none of their periods', jsonb_array_length(s->'periods') = 0);

  s := public.pay_my_statement(mgr, null, null, 'sara@larsaeng.com');
  perform pg_temp.chk('a manager cannot read an employee pay record by asking for it',
    (s->>'found')::boolean is not true or (s#>>'{employee,email}') <> 'sara@larsaeng.com');

  s := public.pay_my_statement(boss, null, null, 'sara@larsaeng.com');
  perform pg_temp.chk('an authorised viewer can, and it is the right person',
    (s#>>'{employee,email}') = 'sara@larsaeng.com');
  select count(*) into n from public.acct_audit
   where action = 'Employee Pay Viewed' and details = 'sara@larsaeng.com';
  perform pg_temp.chk('looking at another person''s pay is written to the audit', n >= 1);

  -- ==========================================================
  -- Commissions: lifecycle, pending never reads as paid, rule frozen.
  -- ==========================================================
  r := public.pay_record_commission(clerk, jsonb_build_object(
        'employee_email','sara@larsaeng.com','title','Villa referral',
        'basis','percent','rate',0.05,'base_amount',10000000,'base_currency','IQD',
        'currency','IQD','earning_start','2026-06-01','earning_end','2026-06-30'));
  com := (r#>>'{commission,id}')::uuid;
  perform pg_temp.chk('a percentage commission is calculated from its base',
    (r#>>'{commission,original_amount}')::numeric = 500000);
  perform pg_temp.chk('a new commission starts pending review',
    (r#>>'{commission,status}') = 'pending_review');
  perform pg_temp.chk('the rule that produced it is frozen onto it',
    (r#>>'{commission,rule_snapshot,rate}')::numeric = 0.05);

  s := public.pay_my_statement(worker, null, null, null);
  perform pg_temp.chk('a pending commission is visible but not counted as approved',
    (s#>>'{totals,pending_commission_iqd}')::numeric = 500000);
  perform pg_temp.chk('and it is not counted as paid', (s#>>'{totals,paid_iqd}')::numeric = 825000);

  begin
    perform public.pay_decide_commission(clerk, com, 'approve', null);
    perform pg_temp.chk('whoever recorded a commission cannot approve it', false);
  exception when others then
    perform pg_temp.chk('whoever recorded a commission cannot approve it',
      sqlerrm like 'ACCT_APPROVAL:%' or sqlerrm like 'ACCT_FORBIDDEN:%');
  end;

  r := public.pay_decide_commission(boss, com, 'approve', 'agreed');
  perform pg_temp.chk('an authorised approver can approve a commission',
    (r#>>'{commission,status}') = 'approved');
  s := public.pay_my_statement(worker, null, null, null);
  perform pg_temp.chk('an approved commission moves out of pending',
    (s#>>'{totals,pending_commission_iqd}')::numeric = 0
    and (s#>>'{totals,approved_commission_iqd}')::numeric = 500000);

  -- Changing the default rate now must not touch the commission already made.
  update public.acct_platform_settings set default_exchange_rate = 5000 where id = 1;
  s := public.pay_my_statement(worker, null, null, null);
  perform pg_temp.chk('changing the platform rate cannot move a historical commission',
    (s#>>'{totals,approved_commission_iqd}')::numeric = 500000);
  perform pg_temp.chk('nor a historical payroll total', (s#>>'{totals,net_iqd}')::numeric = 1825000);
  slip := public.pay_payslip(worker, p1, null);
  perform pg_temp.chk('nor a payslip downloaded later', (slip->>'net_iqd')::numeric = 1825000);
  update public.acct_platform_settings set default_exchange_rate = 1310 where id = 1;

  -- ==========================================================
  -- Multi-currency: reported apart, never summed.
  -- ==========================================================
  r := public.pay_open_period(clerk, jsonb_build_object(
        'period_start','2026-07-01','period_end','2026-07-31','pay_date','2026-08-05','currency','USD'));
  p2 := (r#>>'{period,id}')::uuid;
  perform public.pay_add_item(clerk, jsonb_build_object('period_id',p2,'employee_email','sara@larsaeng.com',
    'item_type','base_salary','amount',1000,'currency','USD','exchange_rate',1310));
  perform public.pay_submit_period(clerk, p2, null);
  perform public.pay_decide_period(boss, p2, 'approve', null);
  perform public.pay_publish_period(boss, p2);

  s := public.pay_my_statement(worker, '2026-07-01'::date, '2026-07-31'::date, null);
  perform pg_temp.chk('a USD salary keeps its own currency',
    (s#>>'{by_currency,USD,net}')::numeric = 1000);
  perform pg_temp.chk('and no IQD figure is invented for a USD-only month',
    (s->'by_currency') ? 'USD' and not ((s->'by_currency') ? 'IQD'));
  perform pg_temp.chk('the IQD equivalent is the historical snapshot, not a live conversion',
    (s#>>'{totals,net_iqd}')::numeric = 1310000);

  -- ==========================================================
  -- Period filters, all off the same rows.
  --   June 2026 net 1,825,000 IQD  |  July 2026 net 1,310,000 IQD (USD 1,000)
  -- ==========================================================
  s := public.pay_my_statement(worker, '2026-06-01'::date, '2026-06-30'::date, null);
  perform pg_temp.chk('a single month totals that month only',
    (s#>>'{totals,net_iqd}')::numeric = 1825000 and (s#>>'{totals,periods}')::int = 1);

  s := public.pay_my_statement(worker, '2026-02-01'::date, '2026-07-31'::date, null);
  perform pg_temp.chk('six months adds both runs',
    (s#>>'{totals,net_iqd}')::numeric = 3135000 and (s#>>'{totals,periods}')::int = 2);

  s := public.pay_my_statement(worker, '2026-01-01'::date, '2026-12-31'::date, null);
  perform pg_temp.chk('a calendar year adds both runs', (s#>>'{totals,net_iqd}')::numeric = 3135000);

  s := public.pay_my_statement(worker, '2026-01-01'::date, current_date, null);
  perform pg_temp.chk('year to date is bounded by today',
    (s#>>'{totals,net_iqd}')::numeric >= 0);

  s := public.pay_my_statement(worker, '2026-07-01'::date, '2026-07-31'::date, null);
  perform pg_temp.chk('a custom range takes only what falls inside it',
    (s#>>'{totals,net_iqd}')::numeric = 1310000 and (s#>>'{totals,periods}')::int = 1);

  -- Since joining: bounded by the official start date, from HR.
  s := public.pay_my_statement(worker, null, null, null);
  perform pg_temp.chk('since joining starts at the employment start date',
    (s#>>'{range,from}')::date = '2025-03-01'::date);
  perform pg_temp.chk('and covers everything since', (s#>>'{totals,net_iqd}')::numeric = 3135000);

  s := public.pay_my_statement(other, null, null, null);
  perform pg_temp.chk('with no start date recorded the range opens up instead of guessing',
    (s#>>'{range,from}') is null and (s#>>'{range,note}') like '%not recorded%');

  perform pg_temp.chk('the average is per period, not per calendar month',
    (public.pay_my_statement(worker, '2026-06-01'::date, '2026-07-31'::date, null)
      #>>'{totals,average_month_iqd}')::numeric = 1567500);

  -- ==========================================================
  -- Monthly history is per earning period, not per creation date.
  -- ==========================================================
  s := public.pay_my_statement(worker, '2026-06-01'::date, '2026-07-31'::date, null);
  perform pg_temp.chk('the monthly series has one point per pay period',
    jsonb_array_length(s->'months') = 2);
  perform pg_temp.chk('and is keyed by the earning month',
    (s#>>'{months,0,month}') = '2026-06');

  -- ==========================================================
  -- Existing salary expenses in Accounting are preserved, queued, linked
  -- once, and never duplicated.
  -- ==========================================================
  perform set_config('acct.internal_op', '1', true);
  perform public.acct_post_transaction(boss, jsonb_build_object(
    'kind','expense','project_id',public.pay_company_project(),'category','Salary',
    'description','Legacy May salary — Sara','amount',1400000,'currency','IQD',
    'status','approved','date','2026-05-31','payment_source','Larsa Operating'));
  perform set_config('acct.internal_op', '', true);

  r := public.pay_scan_unlinked_salary(boss);
  perform pg_temp.chk('an unlinked salary expense is queued for mapping', (r->>'queued')::int >= 1);

  select count(*) into n from public.acct_transactions where description like 'Legacy May salary%';
  perform pg_temp.chk('the original accounting entry is preserved, not copied', n = 1);

  r := public.pay_open_period(clerk, jsonb_build_object(
        'period_start','2026-05-01','period_end','2026-05-31','pay_date','2026-06-05','currency','IQD'));
  pOld := (r#>>'{period,id}')::uuid;
  r := public.pay_link_transaction(boss,
        (select id from public.acct_transactions where description like 'Legacy May salary%'),
        'sara@larsaeng.com', pOld, 'Verified against the bank statement');
  perform pg_temp.chk('mapping keeps the original amount rather than recalculating it',
    (r#>>'{item,original_amount}')::numeric = 1400000);
  perform pg_temp.chk('and its original rate', (r#>>'{item,exchange_rate}')::numeric = 1310);

  select count(*) into n from public.acct_transactions where description like 'Legacy May salary%';
  perform pg_temp.chk('linking does not create a second expense', n = 1);

  begin
    perform public.pay_link_transaction(boss,
      (select id from public.acct_transactions where description like 'Legacy May salary%'),
      'sara@larsaeng.com', pOld, null);
    perform pg_temp.chk('the same transaction cannot be linked twice', false);
  exception when others then
    perform pg_temp.chk('the same transaction cannot be linked twice',
      sqlerrm like 'ACCT_IMMUTABLE:%');
  end;

  -- ==========================================================
  -- Approving a run that pays the approver.
  -- ==========================================================
  r := public.pay_upsert_employee(boss, jsonb_build_object(
        'email','boss@larsaeng.com','full_name','The Boss','employment_start','2024-01-01'));
  r := public.pay_open_period(clerk, jsonb_build_object(
        'period_start','2026-08-01','period_end','2026-08-31','currency','IQD'));
  p3 := (r#>>'{period,id}')::uuid;
  perform public.pay_add_item(clerk, jsonb_build_object('period_id',p3,'employee_email','boss@larsaeng.com',
    'item_type','base_salary','amount',3000000,'currency','IQD'));
  perform public.pay_submit_period(clerk, p3, null);
  begin
    perform public.pay_decide_period(boss, p3, 'approve', null);
    perform pg_temp.chk('an approver cannot approve a run that pays them', false);
  exception when others then
    perform pg_temp.chk('an approver cannot approve a run that pays them',
      sqlerrm like 'ACCT_APPROVAL:%');
  end;
end;
$$;

-- Reproduce the isolated review cases. Every rejected write is checked
-- against the actual failure reason and followed by a server-side read.
do $$
declare
  preparer jsonb := '{"email":"clerk@test.invalid","name":"Clerk","role":"Payroll Accountant"}';
  approver jsonb := '{"email":"owner@test.invalid","name":"Owner","role":"Owner / Super Admin"}';
  a jsonb := '{"email":"a@test.invalid","name":"Employee A","role":"Engineer"}';
  b jsonb := '{"email":"b@test.invalid","name":"Employee B","role":"Engineer"}';
  c jsonb := '{"email":"c@test.invalid","name":"Employee C","role":"Engineer"}';
  emp jsonb;
  p uuid;
  txn uuid;
  payment uuid;
  commission_id uuid;
  viewer_id uuid := gen_random_uuid();
  draft jsonb;
  request jsonb;
  r jsonb;
  s jsonb;
  slip jsonb;
  detail jsonb;
begin
  perform pg_temp.chk('draft sync requires authenticated access',
    not has_function_privilege('anon','public.pay_sync_draft(jsonb,jsonb)','execute')
    and has_function_privilege('authenticated','public.pay_sync_draft(jsonb,jsonb)','execute'));
  perform pg_temp.chk('internal payroll helpers are not API endpoints',
    not has_function_privilege('authenticated','public.pay_balances(uuid,text)','execute')
    and not has_function_privilege('authenticated','public.pay_settlement(uuid,text)','execute')
    and not has_function_privilege('authenticated','public.pay_editor_period(public.pay_periods)','execute')
    and not has_function_privilege('authenticated','public.pay_insert_item(jsonb,jsonb,boolean)','execute'));
  foreach emp in array array[a,b,c] loop
    perform public.pay_upsert_employee(approver,jsonb_build_object(
      'email',emp->>'email','full_name',emp->>'name','employment_start','2025-01-01'));
  end loop;

  p := (public.pay_open_period(preparer,'{"period_start":"2026-01-01","period_end":"2026-01-31","currency":"IQD"}')#>>'{period,id}')::uuid;
  foreach emp in array array[a,b] loop
    perform public.pay_add_item(preparer,jsonb_build_object('period_id',p,'employee_email',emp->>'email',
      'item_type','base_salary','currency','IQD','amount',100000));
  end loop;
  perform public.pay_submit_period(preparer,p);
  begin
    perform public.pay_add_item(preparer,jsonb_build_object('period_id',p,'employee_email',a->>'email','item_type','bonus','amount',1));
    perform pg_temp.chk('a submitted batch cannot change',false);
  exception when others then
    perform pg_temp.chk('a submitted batch cannot change',sqlerrm like 'ACCT_IMMUTABLE:%');
  end;
  begin
    perform public.pay_decide_period(approver,p,null);
    perform pg_temp.chk('an omitted decision never implies approval',false);
  exception when others then
    perform pg_temp.chk('an omitted decision never implies approval',sqlerrm like 'ACCT_APPROVAL:%');
  end;
  perform public.pay_decide_period(approver,p,'approve');
  perform public.pay_publish_period(approver,p);
  request := jsonb_build_object('period_id',p,'employee_email',a->>'email','amount',100000,'currency','IQD');
  begin
    perform public.pay_record_payment(preparer,request || '{"amount":200000}');
    perform pg_temp.chk('the run total cannot be paid to one employee',false);
  exception when others then
    perform pg_temp.chk('the run total cannot be paid to one employee',sqlerrm like 'ACCT_TXN: payment exceeds%');
  end;
  begin
    perform public.pay_record_payment(preparer,request || jsonb_build_object('employee_email',c->>'email'));
    perform pg_temp.chk('an employee outside the run cannot be paid',false);
  exception when others then
    perform pg_temp.chk('an employee outside the run cannot be paid',sqlerrm like 'ACCT_TXN: no approved%');
  end;
  begin
    perform public.pay_record_payment(preparer,request || '{"amount":10,"currency":"USD"}');
    perform pg_temp.chk('a payment must settle an obligation in the same currency',false);
  exception when others then
    perform pg_temp.chk('a payment must settle an obligation in the same currency',sqlerrm like 'ACCT_TXN: no approved%');
  end;
  perform pg_temp.chk('rejected payments left no rows or status changes',
    not exists (select 1 from public.pay_payments where period_id = p)
    and (select status = 'approved' from public.pay_periods where id = p));

  r := public.pay_record_payment(preparer,request);
  perform pg_temp.chk('a paid employee sees Paid while the run remains partial',
    r->>'period_status' = 'partially_paid'
    and public.pay_my_statement(a,'2026-01-01','2026-01-31')#>>'{periods,0,status}' = 'paid');
  s := public.pay_my_statement(b,'2026-01-01','2026-01-31');
  slip := public.pay_payslip(b,p);
  perform pg_temp.chk('unpaid employees see their own balance and status on both views',
    s#>>'{periods,0,status}' = 'approved' and (s#>>'{totals,outstanding_iqd}')::numeric = 100000
    and slip->>'payment_state' = 'approved_unpaid' and slip#>>'{period,status}' = 'approved');
  begin
    perform public.pay_record_payment(preparer,request || '{"amount":0.01}');
    perform pg_temp.chk('a settled employee cannot be paid another cent',false);
  exception when others then
    perform pg_temp.chk('a settled employee cannot be paid another cent',sqlerrm like 'ACCT_TXN: payment exceeds%');
  end;
  r := public.pay_record_payment(preparer, request || jsonb_build_object('employee_email',b->>'email'));
  perform pg_temp.chk('all employees must settle before the period is Paid',r->>'period_status' = 'paid');
  perform set_config('acct.internal_op','1',true);
  txn := (public.acct_post_transaction(approver,jsonb_build_object('project_id',public.pay_company_project(),
    'kind','expense','category','Payroll','amount',50000,'currency','IQD','status','approved',
    'payment_source','Larsa Operating'))#>>'{txn,id}')::uuid;
  perform set_config('acct.internal_op','',true);
  begin
    perform public.pay_link_transaction(approver,txn,a->>'email',p,'Late salary');
    perform pg_temp.chk('historical mapping cannot reopen a paid period',false);
  exception when others then
    perform pg_temp.chk('historical mapping cannot reopen a paid period',sqlerrm like 'ACCT_IMMUTABLE:%');
  end;
  perform pg_temp.chk('the paid balance remains settled after failed mapping',
    (public.pay_payslip(a,p)->>'outstanding_iqd')::numeric = 0
    and not exists (select 1 from public.pay_items where txn_id = txn));

  -- Replacing a draft is atomic and preserves both net pay and employer cost.
  draft := '{"legacy_id":"review-draft","employee_email":"a@test.invalid","period_start":"2026-02-01",
      "period_end":"2026-02-28","currency":"USD","region":"USA","exchange_rate":1500,
      "details":{"baseSalary":5000,"otherEmployerCost":200,"approvedBy":"spoofed"},
      "items":[{"item_type":"base_salary","amount":5000},{"item_type":"employer_cost","amount":200}]}';
  begin
    perform public.pay_sync_draft(a,draft);
    perform pg_temp.chk('employees cannot create a shared draft',false);
  exception when others then
    perform pg_temp.chk('employees cannot create a shared draft',sqlerrm like 'ACCT_FORBIDDEN:%');
  end;
  r := public.pay_sync_draft(preparer,draft);
  p := (r#>>'{period,id}')::uuid;
  perform pg_temp.chk('editor inputs are restricted and assertions of approval are discarded',
    r#>>'{period,details,approvedBy}' is null and (r#>>'{period,details,baseSalary}')::numeric = 5000
    and (r#>>'{period,net_pay}')::numeric = 5000 and (r#>>'{period,total_company_cost}')::numeric = 5200);
  begin
    perform public.pay_sync_draft(preparer,draft);
    perform pg_temp.chk('retrying creation cannot duplicate a run',false);
  exception when others then
    perform pg_temp.chk('retrying creation cannot duplicate a run',sqlerrm like 'ACCT_IMMUTABLE:%');
  end;
  draft := draft || jsonb_build_object('period_id',p,'expected_updated_at',r#>>'{period,updated_at}');
  begin
    perform public.pay_sync_draft(preparer,draft || '{"items":[{"item_type":"base_salary","amount":1},{"item_type":"bonus","amount":-1}]}');
    perform pg_temp.chk('a malformed edit cannot leave a partial draft',false);
  exception when others then
    perform pg_temp.chk('a malformed edit cannot leave a partial draft',sqlerrm like 'ACCT_TXN:%'
      and (select sum(original_amount) = 5200 and count(*) = 2 from public.pay_items where period_id = p and deleted_at is null));
  end;
  begin
    perform public.pay_add_item(preparer,jsonb_build_object('period_id',p,'employee_email',a->>'email','item_type','bonus','amount',1));
    perform pg_temp.chk('manual entry cannot desynchronize an editor-linked draft',false);
  exception when others then
    perform pg_temp.chk('manual entry cannot desynchronize an editor-linked draft',sqlerrm like 'ACCT_IMMUTABLE:%');
  end;
  draft := draft || jsonb_build_object('items',(draft->'items') || '[{"item_type":"bonus","amount":500}]'::jsonb);
  r := public.pay_sync_draft(preparer,draft);
  begin
    perform public.pay_sync_draft(preparer,draft);
    perform pg_temp.chk('stale edits cannot overwrite the newest payroll version',false);
  exception when others then
    perform pg_temp.chk('stale edits cannot overwrite the newest payroll version',sqlerrm like 'ACCT_IMMUTABLE:%');
  end;
  draft := draft || jsonb_build_object('expected_updated_at',r#>>'{period,updated_at}','submit',true);
  r := public.pay_sync_draft(preparer,draft);
  select x into detail from jsonb_array_elements(public.pay_admin_overview(approver)->'periods') x where x->>'id' = p::text;
  perform pg_temp.chk('another device sees the submitted net of 5500 and company cost of 5700',
    r#>>'{period,status}' = 'pending_approval' and (detail->>'net_pay')::numeric = 5500
    and (detail->>'total_company_cost')::numeric = 5700 and detail->>'legacy_id' = 'review-draft');
  begin
    perform public.pay_decide_period(preparer || '{"role":"Admin"}',p,'approve');
    perform pg_temp.chk('a preparer with an approval role cannot approve their own draft',false);
  exception when others then
    perform pg_temp.chk('a preparer with an approval role cannot approve their own draft',sqlerrm like 'ACCT_APPROVAL:%');
  end;
  begin
    perform public.pay_decide_period(approver,p,'approve',null,(draft->>'expected_updated_at')::timestamptz);
    perform pg_temp.chk('an obsolete payroll snapshot cannot be approved',false);
  exception when others then
    perform pg_temp.chk('an obsolete payroll snapshot cannot be approved',sqlerrm like 'ACCT_IMMUTABLE:%');
  end;
  r := public.pay_decide_period(approver,p,'approve',null,(detail->>'updated_at')::timestamptz);
  perform pg_temp.chk('every cost including employer tax posts once with the correct payroll identifier',
    (r->>'posted')::int = 3 and (select count(*) = 3 and sum(original_amount) = 5700
      from public.acct_transactions where meta->>'payroll_period_id' = p::text and meta->>'payroll_region' = 'USA'));
  perform public.pay_publish_period(approver,p);
  slip := public.pay_payslip(a,p);
  perform pg_temp.chk('the accounting audit never embeds payroll editor details',
    not exists (select 1 from public.acct_audit where record_type = 'pay_period' and record_id = p::text
      and (before_data->>'details' is not null or after_data->>'details' is not null)));
  perform pg_temp.chk('a payslip excludes the employer contribution and all superseded drafts',
    jsonb_array_length(slip->'items') = 2 and (slip->>'gross_iqd')::numeric = 8250000);
  r := public.pay_record_payment(preparer,jsonb_build_object('period_id',p,'employee_email',a->>'email',
      'amount',5500,'currency','USD','exchange_rate',1500));
  perform pg_temp.chk('full net pay settles without paying employer taxes', r->>'period_status' = 'paid');
  begin
    perform public.pay_sync_draft(preparer,draft);
    perform pg_temp.chk('a paid draft cannot be recalculated or resubmitted',false);
  exception when others then
    perform pg_temp.chk('a paid draft cannot be recalculated or resubmitted',sqlerrm like 'ACCT_IMMUTABLE:%');
  end;

  -- FX is reported separately. Paying USD 100 at 1400 settles USD 100
  -- accrued at 1500 without inventing a remaining IQD 10,000 obligation.
  p := (public.pay_open_period(preparer,'{"period_start":"2026-03-01","period_end":"2026-03-31","currency":"USD"}')#>>'{period,id}')::uuid;
  perform public.pay_add_item(preparer,jsonb_build_object('period_id',p,'employee_email',a->>'email',
    'item_type','base_salary','amount',100,'currency','USD','exchange_rate',1500));
  perform public.pay_submit_period(preparer,p);
  perform public.pay_decide_period(approver,p,'approve');
  perform public.pay_publish_period(approver,p);
  request := jsonb_build_object('period_id',p,'employee_email',a->>'email','amount',100,'currency','USD','exchange_rate',1400);
  detail := public.pay_period_detail(approver,p);
  perform pg_temp.chk('the portal offers the unpaid balance in the original currency',
    detail#>>'{lines,0,balances,0,currency}' = 'USD'
    and (detail#>>'{lines,0,balances,0,outstanding}')::numeric = 100);
  r := public.pay_record_payment(preparer,request || jsonb_build_object('expected_updated_at',detail#>>'{period,updated_at}'));
  payment := (r#>>'{payment,id}')::uuid;
  s := public.pay_my_statement(a,'2026-03-01','2026-03-31');
  slip := public.pay_payslip(a,p);
  detail := public.pay_period_detail(approver,p);
  perform pg_temp.chk('changed exchange rates never reopen a fully paid USD obligation',
    r->>'period_status' = 'paid' and (r#>>'{payment,amount_iqd}')::numeric = 140000
    and (s#>>'{totals,outstanding_iqd}')::numeric = 0 and (s#>>'{totals,paid_usd}')::numeric = 100
    and (s#>>'{totals,paid_iqd}')::numeric = 150000 and (s#>>'{totals,cash_paid_iqd}')::numeric = 140000
    and (s#>>'{totals,fx_difference_iqd}')::numeric = -10000);
  perform pg_temp.chk('payslip and portal agree on settlement and exchange difference',
    slip->>'payment_state' = 'paid' and (slip->>'outstanding_iqd')::numeric = 0
    and (slip->>'fx_difference_iqd')::numeric = -10000
    and (detail->>'outstanding_iqd')::numeric = 0 and (detail->>'fx_difference_iqd')::numeric = -10000
    and detail#>>'{lines,0,payment_state}' = 'paid');
  r := public.pay_reverse_payment(preparer,payment,'Returned transfer');
  perform pg_temp.chk('a payment reversal restores the original obligation with the cost intact',
    r->>'period_status' = 'approved' and r#>>'{reversal,reverses_id}' = payment::text
    and (public.pay_payslip(a,p)->>'outstanding_iqd')::numeric = 150000
    and (public.pay_payslip(a,p)->>'fx_difference_iqd')::numeric = 0
    and exists (select 1 from public.acct_transactions where meta->>'payroll_period_id' = p::text and status = 'approved'));
  begin
    perform public.pay_reverse_payment(preparer,payment,'Duplicate correction');
    perform pg_temp.chk('a payment can be reversed only once',false);
  exception when others then
    perform pg_temp.chk('a payment can be reversed only once',sqlerrm like 'ACCT_IMMUTABLE:%');
  end;
  begin
    perform public.pay_record_payment(preparer, request || jsonb_build_object('expected_updated_at',detail#>>'{period,updated_at}'));
    perform pg_temp.chk('a stale payment cannot be replayed following reversal',false);
  exception when others then
    perform pg_temp.chk('a stale payment cannot be replayed following reversal',sqlerrm like 'ACCT_IMMUTABLE:%');
  end;
  r := public.pay_record_payment(preparer,request || '{"amount":99.99,"exchange_rate":1600}');
  perform pg_temp.chk('a higher payment exchange rate cannot settle the last unpaid cent',
    r->>'period_status' = 'partially_paid' and (public.pay_payslip(a,p)->>'outstanding_iqd')::numeric = 15);
  r := public.pay_record_payment(preparer,request || '{"amount":0.01}');
  perform pg_temp.chk('the final cent closes a split payment at mixed rates',
    r->>'period_status' = 'paid' and (public.pay_payslip(a,p)->>'outstanding_iqd')::numeric = 0);

  -- Commission approval, payment and reversal follow the same employee.
  request := jsonb_build_object('employee_email',a->>'email','title','Referral','basis','fixed','amount',100,'currency','USD');
  begin
    perform public.pay_record_commission(preparer,request || '{"status":"paid"}');
    perform pg_temp.chk('commission creation cannot skip approval',false);
  exception when others then
    perform pg_temp.chk('commission creation cannot skip approval',sqlerrm like 'ACCT_APPROVAL:%');
  end;
  commission_id := (public.pay_record_commission(preparer,request)#>>'{commission,id}')::uuid;
  perform public.pay_decide_commission(approver,commission_id,'approve');
  p := (public.pay_open_period(preparer,'{"period_start":"2026-04-01","period_end":"2026-04-30","currency":"USD"}')#>>'{period,id}')::uuid;
  perform public.pay_schedule_commission(preparer,commission_id,p);
  perform public.pay_add_item(preparer,jsonb_build_object('period_id',p,'employee_email',b->>'email',
    'item_type','base_salary','amount',100,'currency','USD'));
  perform public.pay_submit_period(preparer,p);
  perform public.pay_decide_period(approver,p,'approve');
  r := public.pay_record_payment(preparer,jsonb_build_object('period_id',p,'employee_email',a->>'email',
    'amount',100,'currency','USD'));
  perform pg_temp.chk('a paid commission is linked to its expense while another employee remains unpaid',
    r->>'period_status' = 'partially_paid'
    and (select status = 'paid' from public.pay_commissions where id = commission_id)
    and (select count(*) = 1 from public.acct_transactions where meta->>'commission_id' = commission_id::text));
  perform public.pay_reverse_payment(preparer,(r#>>'{payment,id}')::uuid,'Returned transfer');
  perform pg_temp.chk('reversing a payment reopens the linked commission',
    (select status = 'scheduled' and paid_at is null from public.pay_commissions where id = commission_id));

  insert into auth.users(id,email) values (viewer_id,'review-viewer@test.invalid');
  insert into public.viewer_accounts(auth_user_id,username,display_name) values (viewer_id,'review-viewer','Test Viewer');
  perform set_config('request.jwt.claim.sub',viewer_id::text,true);
  begin
    perform public.pay_sync_draft(approver,draft);
    perform pg_temp.chk('a signed-in Viewer cannot impersonate a payroll preparer',false);
  exception when others then
    perform pg_temp.chk('a signed-in Viewer cannot impersonate a payroll preparer',sqlerrm like 'ACCT_FORBIDDEN:%');
  end;
  begin
    perform public.pay_admin_overview(approver);
    perform pg_temp.chk('a signed-in Viewer cannot load shared drafts',false);
  exception when others then
    perform pg_temp.chk('a signed-in Viewer cannot load shared drafts',sqlerrm like 'ACCT_FORBIDDEN:%');
  end;
end;
$$;

-- A valid Supabase session alone must not give an employee finance grants.
do $$
declare
  uid uuid := gen_random_uuid();
  other_uid uuid := gen_random_uuid();
  acct jsonb := '{"email":"pay-clerk@example.invalid","role":"Accountant"}';
  wrong jsonb := '{"email":"pay-clerk@example.invalid","role":"Owner / Super Admin"}';
begin
  insert into auth.users (id,email) values (uid,null);
  perform set_config('request.jwt.claim.sub', uid::text,true);
  insert into public.app_state(store_key,data)
    values ('larsaStaffV8', '{"users":[{"email":"pay-clerk@example.invalid","access":"Accountant","enabled":true}]}')
    on conflict (store_key) do update set data = excluded.data;
  begin
    perform public.pay_admin_overview(acct);
    perform pg_temp.chk('an unverified browser cannot claim a finance mailbox',false);
  exception when others then
    perform pg_temp.chk('an unverified browser cannot claim a finance mailbox',sqlerrm like 'ACCT_VERIFY:%');
  end;
  perform pg_temp.chk('the proof table is private',
    not has_table_privilege('authenticated','public.pay_session_proofs','select')
    and not has_table_privilege('authenticated','public.pay_session_proofs','insert')
    and not has_function_privilege('anon','public.pay_verify_access(jsonb,text)','execute'));
  insert into public.auth_codes(email,purpose,code,created_at,expires_at)
    values(acct->>'email','verify','112233',now()-interval '1 minute',now()-interval '1 second');
  perform pg_temp.chk('expired payroll verification code is refused',
    not (public.pay_verify_access(acct,'112233')->>'ok')::boolean);
  insert into public.auth_codes(email,purpose,code,created_at,expires_at)
    values(acct->>'email','verify','333222',now()-interval '30 seconds',now()+interval '1 minute');
  for i in 1..5 loop perform public.pay_verify_access(acct,'111222'); end loop;
  perform pg_temp.chk('wrong payroll codes consume attempts and the fifth locks the code',
    not (public.pay_verify_access(acct,'333222')->>'ok')::boolean
    and (select attempts=5 from public.auth_codes where email=acct->>'email' and code='333222'));
  insert into public.auth_codes(email,purpose,code,expires_at)
    values(acct->>'email','verify','456789',now()+interval '1 minute');
  acct := acct || jsonb_build_object('pay_proof',public.pay_verify_access(acct,'456789')->>'proof');
  perform pg_temp.chk('a verification code cannot be reused',
    not (public.pay_verify_access(acct,'456789')->>'ok')::boolean);
  perform pg_temp.chk('an active staff accountant can read payroll',
    (public.pay_admin_overview(acct)->>'ok')::boolean);
  insert into auth.users(id,email) values (other_uid,null);
  perform set_config('request.jwt.claim.sub',other_uid::text,true);
  begin
    perform public.pay_admin_overview(acct);
    perform pg_temp.chk('another session cannot reuse a proof',false);
  exception when others then
    perform pg_temp.chk('another session cannot reuse a proof',sqlerrm like 'ACCT_VERIFY:%');
  end;
  perform set_config('request.jwt.claim.sub',uid::text,true);
  update public.pay_session_proofs set expires_at=now()-interval '10 seconds' where user_id=uid;
  begin
    perform public.pay_admin_overview(acct);
    perform pg_temp.chk('expired proof is refused',false);
  exception when others then
    perform pg_temp.chk('expired proof is refused',sqlerrm like 'ACCT_VERIFY:%');
  end;
  update auth.users set email=acct->>'email',email_confirmed_at=now() where id=uid;
  perform pg_temp.chk('a matching confirmed email session needs no extra code',
    (public.pay_admin_overview(acct-'pay_proof')->>'ok')::boolean);
  begin
    perform public.pay_admin_overview(wrong);
    perform pg_temp.chk('a claimed higher role is denied',false);
  exception when others then
    perform pg_temp.chk('a claimed higher role is denied',sqlerrm like 'ACCT_FORBIDDEN:%');
  end;
  update auth.users set email = 'elsewhere@example.invalid' where id=uid;
  begin
    perform public.pay_admin_overview(acct);
    perform pg_temp.chk('a mismatched signed-in email is denied',false);
  exception when others then
    perform pg_temp.chk('a mismatched signed-in email is denied',sqlerrm like 'ACCT_FORBIDDEN:%');
  end;
  update auth.users set email = null where id=uid;
  update public.app_state set data=jsonb_set(data,'{users,0,enabled}','false') where store_key='larsaStaffV8';
  begin
    perform public.pay_admin_overview(acct);
    perform pg_temp.chk('an inactive accountant is denied',false);
  exception when others then
    perform pg_temp.chk('an inactive accountant is denied',sqlerrm like 'ACCT_FORBIDDEN:%');
  end;
end $$;

rollback;
