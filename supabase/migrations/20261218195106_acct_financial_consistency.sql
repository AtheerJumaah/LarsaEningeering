-- Read-only calculations. Replace existing signatures to retain grants and
-- the viewer guard. Do not rewrite historic postings or issue new refunds.
-- Refund FX is shown separately, with a positive value denoting a loss.
-- The existing operating profit measure excludes this informational field.
CREATE OR REPLACE FUNCTION public.acct_project_financials(p_project_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  proj record;
  ps record;
  r record;
  mode text;
  a_gross_iqd numeric := 0; a_gross_usd numeric := 0;
  a_mat_iqd numeric := 0;   a_mat_usd numeric := 0;
  a_lab_iqd numeric := 0;   a_lab_usd numeric := 0;
  a_oth_iqd numeric := 0;   a_oth_usd numeric := 0;
  w_gross_iqd numeric := 0; w_gross_usd numeric := 0;
  w_mat_iqd numeric := 0;   w_mat_usd numeric := 0;
  w_lab_iqd numeric := 0;   w_lab_usd numeric := 0;
  w_oth_iqd numeric := 0;   w_oth_usd numeric := 0;
  l_cost_iqd numeric := 0;  l_cost_usd numeric := 0;
  lw_cost_iqd numeric := 0; lw_cost_usd numeric := 0;
  eng_iqd numeric := 0;     eng_usd numeric := 0;
  oth_rev_iqd numeric := 0; oth_rev_usd numeric := 0;
  fee_all_iqd numeric := 0;   fee_all_usd numeric := 0;
  fee_deduct_iqd numeric := 0;fee_deduct_usd numeric := 0;
  fee_expense_iqd numeric := 0; fee_expense_usd numeric := 0;
  fee_revenue_iqd numeric := 0;
  fee_estimated_iqd numeric := 0;
  fee_reversed_iqd numeric := 0;
  fee_refunded_iqd numeric := 0;
  refunded_principal_iqd numeric := 0; refunded_principal_usd numeric := 0;
     fee_refunded_usd numeric := 0; adj_usd numeric := 0;
  adj_iqd numeric := 0;
  settled_count int := 0;
  by_cur jsonb := '{}'::jsonb;
  cur_row record;
  a_cost_iqd numeric; a_cost_usd numeric;
  w_cost_iqd numeric; w_cost_usd numeric;
  p_cost_iqd numeric; p_cost_usd numeric;
  a_net_iqd numeric;  a_net_usd numeric;
  a_used_iqd numeric; a_used_usd numeric;
  w_used_iqd numeric; w_used_usd numeric;
  a_remain_iqd numeric; a_remain_usd numeric;
  w_remain_iqd numeric; w_remain_usd numeric;
  larsa_rev_iqd numeric; larsa_rev_usd numeric;
  co_exp_iqd numeric;    co_exp_usd numeric;
  co_net_iqd numeric;    co_net_usd numeric;
  refund_calc jsonb;
  refund_fx_iqd numeric := 0;
  fee_rule jsonb;
  latest_progress record;
  cost_progress numeric;
  cost_in_budget_cur numeric;
  budget numeric; budget_cur text;
  unapproved_count int := 0;
  unapproved_iqd numeric := 0;
  needs_correction_count int := 0;
  agg_status text;
begin
  perform public.acct_block_if_viewer();

  select * into proj from public.acct_projects where id = p_project_id;
  if proj.id is null then raise exception 'ACCT_SUMMARY: unknown project "%"', p_project_id; end if;
  select * into ps from public.acct_platform_settings where id = 1;
  mode := coalesce(proj.accounting_mode, 'client_funded');

  for r in
    select t.kind, t.status, t.review_status, t.amount_iqd, t.amount_usd,
           t.original_amount, t.original_currency, t.payment_source, t.meta,
           public.acct_cost_bearer(t.payment_source, t.meta) as bearer,
           (t.status = any (public.acct_actual_statuses(t.kind))) as is_approved,
           (t.status = any (public.acct_unapproved_statuses())) as is_open
      from public.acct_transactions t
     where t.project_id = proj.id
       and t.deleted_at is null
       and t.status not in ('void','reversed','rejected')
  loop
    if not (r.is_approved or r.is_open) then continue; end if;
    if r.is_open then
      unapproved_count := unapproved_count + 1;
      unapproved_iqd := unapproved_iqd + coalesce(r.amount_iqd,0);
    end if;
    if r.review_status = 'needs_correction' then
      needs_correction_count := needs_correction_count + 1;
    end if;

    if r.kind = 'funding' then
      if r.is_approved then
        a_gross_iqd := a_gross_iqd + coalesce(r.amount_iqd,0);
        a_gross_usd := a_gross_usd + coalesce(r.amount_usd,0);
      end if;
      w_gross_iqd := w_gross_iqd + coalesce(r.amount_iqd,0);
      w_gross_usd := w_gross_usd + coalesce(r.amount_usd,0);
    elsif r.kind = 'revenue' then
      if r.is_approved then
        eng_iqd := eng_iqd + coalesce(r.amount_iqd,0);
        eng_usd := eng_usd + coalesce(r.amount_usd,0);
      end if;
    elsif r.kind in ('material','labor','expense') then
      if r.bearer = 'larsa' then
        if r.is_approved then
          l_cost_iqd := l_cost_iqd + coalesce(r.amount_iqd,0);
          l_cost_usd := l_cost_usd + coalesce(r.amount_usd,0);
        end if;
        lw_cost_iqd := lw_cost_iqd + coalesce(r.amount_iqd,0);
        lw_cost_usd := lw_cost_usd + coalesce(r.amount_usd,0);
      else
        if r.kind = 'material' then
          if r.is_approved then
            a_mat_iqd := a_mat_iqd + coalesce(r.amount_iqd,0);
            a_mat_usd := a_mat_usd + coalesce(r.amount_usd,0);
          end if;
          w_mat_iqd := w_mat_iqd + coalesce(r.amount_iqd,0);
          w_mat_usd := w_mat_usd + coalesce(r.amount_usd,0);
        elsif r.kind = 'labor' then
          if r.is_approved then
            a_lab_iqd := a_lab_iqd + coalesce(r.amount_iqd,0);
            a_lab_usd := a_lab_usd + coalesce(r.amount_usd,0);
          end if;
          w_lab_iqd := w_lab_iqd + coalesce(r.amount_iqd,0);
          w_lab_usd := w_lab_usd + coalesce(r.amount_usd,0);
        else
          if r.is_approved then
            a_oth_iqd := a_oth_iqd + coalesce(r.amount_iqd,0);
            a_oth_usd := a_oth_usd + coalesce(r.amount_usd,0);
          end if;
          w_oth_iqd := w_oth_iqd + coalesce(r.amount_iqd,0);
          w_oth_usd := w_oth_usd + coalesce(r.amount_usd,0);
        end if;
      end if;
    end if;
  end loop;

  for cur_row in
    select t.original_currency as cur,
           sum(case when t.kind = 'funding' and t.status = any (public.acct_actual_statuses('funding'))
                    then t.original_amount else 0 end) as gross_approved,
           sum(case when t.kind = 'funding' then t.original_amount else 0 end) as gross_working,
           sum(case when t.kind in ('material','labor','expense')
                     and public.acct_cost_bearer(t.payment_source,t.meta) = 'client'
                     and t.status = any (public.acct_actual_statuses('expense'))
                    then t.original_amount else 0 end) as cost_approved,
           sum(case when t.kind in ('material','labor','expense')
                     and public.acct_cost_bearer(t.payment_source,t.meta) = 'client' then t.original_amount else 0 end) as cost_working,
           count(*) as entries
      from public.acct_transactions t
     where t.project_id = proj.id and t.deleted_at is null
       and t.status not in ('void','reversed','rejected')
       and (t.status = any (public.acct_actual_statuses(t.kind))
            or t.status = any (public.acct_unapproved_statuses()))
     group by t.original_currency
  loop
    by_cur := by_cur || jsonb_build_object(cur_row.cur, jsonb_build_object(
      'currency', cur_row.cur,
      'gross_funding_approved', round(cur_row.gross_approved,2),
      'gross_funding_working', round(cur_row.gross_working,2),
      'construction_cost_approved', round(cur_row.cost_approved,2),
      'construction_cost_working', round(cur_row.cost_working,2),
      'entries', cur_row.entries));
  end loop;

  select coalesce(sum(fee_iqd),0), coalesce(sum(fee_usd),0) into fee_all_iqd, fee_all_usd
    from public.acct_fee_ledger where project_id = proj.id and entry_type = 'fee' and status in ('posted','settled');
  select coalesce(sum(fee_iqd),0), coalesce(sum(fee_usd),0) into fee_deduct_iqd, fee_deduct_usd
    from public.acct_fee_ledger where project_id = proj.id and entry_type = 'fee' and status in ('posted','settled')
     and treatment = 'deduct_from_funding';
  select coalesce(sum(fl.fee_iqd),0), coalesce(sum(fl.fee_usd),0) into fee_expense_iqd, fee_expense_usd
    from public.acct_fee_ledger fl left join public.acct_transactions t on t.id = fl.source_txn_id
   where fl.project_id = proj.id and fl.entry_type = 'fee' and fl.status in ('posted','settled')
     and fl.treatment = 'project_expense'
     and (t.id is null or public.acct_cost_bearer(t.payment_source,t.meta) = 'client');
  select coalesce(sum(fee_iqd),0) into fee_revenue_iqd
    from public.acct_fee_ledger where project_id = proj.id and entry_type = 'fee' and status in ('posted','settled')
     and treatment = 'larsa_revenue';
  select coalesce(sum(fee_iqd),0) into fee_estimated_iqd
    from public.acct_fee_ledger where project_id = proj.id and entry_type = 'fee' and status = 'estimated';
  select coalesce(-sum(fee_iqd),0) into fee_reversed_iqd
    from public.acct_fee_ledger where project_id = proj.id and entry_type in ('fee_reversal','fee_adjustment')
     and status in ('posted','settled');
  select count(*) into settled_count
    from public.acct_refund_settlements rs join public.acct_transactions rt on rt.id = rs.refund_txn_id
     where rs.project_id = proj.id and rs.status = 'posted'
       and rt.status in ('posted','paid') and rt.deleted_at is null;

  select coalesce(sum((coalesce(meta->>'principal_iqd', amount_iqd::text))::numeric),0),
         coalesce(sum((coalesce(meta->>'fee_iqd','0'))::numeric),0)
    into refunded_principal_iqd, fee_refunded_iqd
    from public.acct_transactions where project_id = proj.id and kind = 'refund'
     and status in ('posted','paid') and deleted_at is null;
  if fee_refunded_iqd = 0 then fee_refunded_iqd := fee_reversed_iqd; end if;

  -- A posted exchange difference belongs to the settlement. It never
  -- increases or reduces principal owed to the customer. Match by the
  -- authoritative link so an ordinary adjustment is still included.
  select coalesce(sum(t.amount_iqd) filter (where rs.id is null),0),
         coalesce(sum(t.amount_usd) filter (where rs.id is null),0),
         coalesce(sum(t.amount_iqd) filter (where rs.id is not null),0)
    into adj_iqd, adj_usd, refund_fx_iqd
    from public.acct_transactions t
    left join public.acct_refund_settlements rs
      on rs.project_id = t.project_id and rs.fx_adjustment_txn_id = t.id
   where t.project_id = proj.id and t.kind = 'adjustment'
     and t.status = 'posted' and t.deleted_at is null;

  a_cost_iqd := a_mat_iqd + a_lab_iqd + a_oth_iqd;
  a_cost_usd := a_mat_usd + a_lab_usd + a_oth_usd;
  w_cost_iqd := w_mat_iqd + w_lab_iqd + w_oth_iqd;
  w_cost_usd := w_mat_usd + w_lab_usd + w_oth_usd;
  p_cost_iqd := w_cost_iqd - a_cost_iqd;
  p_cost_usd := w_cost_usd - a_cost_usd;

  a_net_iqd := a_gross_iqd - fee_deduct_iqd;
  a_net_usd := a_gross_usd - fee_deduct_usd;

  a_used_iqd := a_cost_iqd + fee_deduct_iqd + fee_expense_iqd;
  a_used_usd := a_cost_usd + fee_deduct_usd + fee_expense_usd;
  w_used_iqd := w_cost_iqd + fee_deduct_iqd + fee_expense_iqd;
  w_used_usd := w_cost_usd + fee_deduct_usd + fee_expense_usd;

  a_remain_iqd := a_net_iqd - a_cost_iqd - fee_expense_iqd - refunded_principal_iqd + adj_iqd;

  -- Allocated fee reversals retain their original ledger exchange rate.
  -- The unallocated balance was paid using the refund transaction's rate.
  -- Release USD principal at the funding snapshot, just like its fee.
  -- IQD principal and pre-allocation refunds retain the recorded payout rate.
  select coalesce(sum(case when t.meta->>'principal_iqd' is null then t.amount_usd
                           else alloc.usd + round(((t.meta->>'principal_iqd')::numeric - alloc.iqd)
                                                  / t.exchange_rate,2) end),0),
         coalesce(sum(fee.refunded_iqd),0),
         coalesce(sum(coalesce(rev.usd,0) + round(greatest(fee.refunded_iqd - coalesce(rev.iqd,0),0)
                                                 / t.exchange_rate,2)),0)
    into refunded_principal_usd, fee_refunded_iqd, fee_refunded_usd
    from public.acct_transactions t
    cross join lateral (
      select coalesce(sum((a->>'allocated_unused_iqd')::numeric),0) as iqd,
             coalesce(sum((a->>'allocated_unused_original')::numeric),0) as usd
        from public.acct_refund_settlements rs
        cross join lateral jsonb_array_elements(rs.allocations) as parts(a)
       where rs.project_id = t.project_id and rs.refund_txn_id = t.id
         and a->>'currency' = 'USD' and a->>'allocated_unused_original' is not null
         and a->>'allocated_unused_iqd' is not null
    ) alloc
    left join lateral (
      select -sum(fl.fee_iqd) as iqd, -sum(fl.fee_usd) as usd
        from public.acct_fee_ledger fl
       where fl.project_id = proj.id and fl.refund_settlement_id::text = t.meta->>'settlement_id'
         and fl.entry_type = 'fee_reversal' and fl.status in ('posted','settled')
    ) rev on true
    cross join lateral (
      select coalesce((t.meta->>'fee_refund_iqd')::numeric, (t.meta->>'fee_iqd')::numeric, rev.iqd,0) as refunded_iqd
    ) fee
   where t.project_id = proj.id and t.kind = 'refund'
     and t.status in ('posted','paid') and t.deleted_at is null;

  if fee_refunded_iqd = 0 then
    fee_refunded_iqd := fee_reversed_iqd;
    select coalesce(-sum(fee_usd),0) into fee_refunded_usd
      from public.acct_fee_ledger where project_id = proj.id
       and entry_type in ('fee_reversal','fee_adjustment') and status in ('posted','settled');
  end if;

  a_remain_usd := a_net_usd - a_cost_usd - fee_expense_usd - refunded_principal_usd + adj_usd;

  w_remain_iqd := a_net_iqd - w_cost_iqd - fee_expense_iqd - refunded_principal_iqd + adj_iqd;
  w_remain_usd := a_net_usd - w_cost_usd - fee_expense_usd - refunded_principal_usd + adj_usd;

  if mode = 'contractor' then
    larsa_rev_iqd := a_gross_iqd + eng_iqd + oth_rev_iqd;
    larsa_rev_usd := a_gross_usd + eng_usd + oth_rev_usd;
    co_exp_iqd := a_cost_iqd + l_cost_iqd;
    co_exp_usd := a_cost_usd + l_cost_usd;
  else
    larsa_rev_iqd := fee_all_iqd + eng_iqd + oth_rev_iqd;
    larsa_rev_usd := fee_all_usd + eng_usd + oth_rev_usd;
    co_exp_iqd := l_cost_iqd;
    co_exp_usd := l_cost_usd;
  end if;
  co_net_iqd := larsa_rev_iqd - co_exp_iqd - fee_refunded_iqd;
  co_net_usd := larsa_rev_usd - co_exp_usd - fee_refunded_usd;

  refund_calc := public.acct_compute_refund(proj.id, null, null);
  fee_rule := public.acct_resolve_fee_rule(proj.id, 'funding', null, null);

  select * into latest_progress from public.acct_progress_updates
   where project_id = proj.id order by update_date desc, created_at desc limit 1;

  budget := proj.approved_budget;
  budget_cur := coalesce(proj.budget_currency, proj.currency);
  if budget is not null and budget > 0 then
    cost_in_budget_cur := case when budget_cur = 'IQD' then a_cost_iqd else a_cost_usd end;
    cost_progress := round(cost_in_budget_cur / budget * 100, 1);
  end if;

  agg_status := case
    when needs_correction_count > 0 then 'red'
    when unapproved_count > 0 then 'yellow'
    else 'green' end;

  return jsonb_build_object(
    'project_id', proj.id,
    'project_name', proj.name,
    'project_code', proj.code,
    'client', proj.client,
    'region', proj.region,
    'currency', proj.currency,
    'accounting_mode', mode,
    'is_sample', proj.is_sample,
    'contract_value', proj.contract_value,
    'approved_budget', budget,
    'budget_currency', budget_cur,
    'client_funds', jsonb_build_object(
      'basis_note', 'Client construction funding is held and managed for the project. It is not Larsa company revenue.',
      'approved', jsonb_build_object(
        'gross_funding_iqd', round(a_gross_iqd,2),   'gross_funding_usd', round(a_gross_usd,2),
        'initial_fee_iqd', round(fee_deduct_iqd,2),  'initial_fee_usd', round(fee_deduct_usd,2),
        'net_construction_funding_iqd', round(a_net_iqd,2),
        'net_construction_funding_usd', round(a_net_usd,2),
        'materials_iqd', round(a_mat_iqd,2), 'materials_usd', round(a_mat_usd,2),
        'labor_iqd', round(a_lab_iqd,2),     'labor_usd', round(a_lab_usd,2),
        'other_costs_iqd', round(a_oth_iqd,2), 'other_costs_usd', round(a_oth_usd,2),
        'construction_cost_iqd', round(a_cost_iqd,2), 'construction_cost_usd', round(a_cost_usd,2),
        'total_used_iqd', round(a_used_iqd,2), 'total_used_usd', round(a_used_usd,2),
        'remaining_balance_iqd', round(a_remain_iqd,2),
        'remaining_balance_usd', round(a_remain_usd,2)),
      'working', jsonb_build_object(
        'gross_funding_iqd', round(w_gross_iqd,2),   'gross_funding_usd', round(w_gross_usd,2),
        'materials_iqd', round(w_mat_iqd,2), 'materials_usd', round(w_mat_usd,2),
        'labor_iqd', round(w_lab_iqd,2),     'labor_usd', round(w_lab_usd,2),
        'other_costs_iqd', round(w_oth_iqd,2), 'other_costs_usd', round(w_oth_usd,2),
        'construction_cost_iqd', round(w_cost_iqd,2), 'construction_cost_usd', round(w_cost_usd,2),
        'total_used_iqd', round(w_used_iqd,2), 'total_used_usd', round(w_used_usd,2),
        'remaining_balance_iqd', round(w_remain_iqd,2),
        'remaining_balance_usd', round(w_remain_usd,2)),
      'pending', jsonb_build_object(
        'construction_cost_iqd', round(p_cost_iqd,2),
        'construction_cost_usd', round(p_cost_usd,2),
        'gross_funding_iqd', round(w_gross_iqd - a_gross_iqd,2),
        'entries', unapproved_count),
      'refunded_principal_to_date_iqd', round(refunded_principal_iqd,2),
       'refunded_principal_to_date_usd', round(refunded_principal_usd,2),
      'refundable_principal_iqd', refund_calc->'unused_net_funding_iqd',
      'refundable_fee_iqd', refund_calc->'refundable_fee_iqd',
      'total_refund_due_iqd', refund_calc->'total_refund_iqd',
      'adjustments_usd', round(adj_usd,2),
      'adjustments_iqd', round(adj_iqd,2)),
    'company', jsonb_build_object(
      'basis_note', case when mode = 'contractor'
        then 'Contractor mode: this project is run on principal accounting — funding is company revenue and project costs are company costs.'
        else 'Larsa Revenue = earned consultancy fees + engineering revenue + other Larsa revenue. Client funding and client-funded construction spending are excluded.' end,
      'consultancy_fee_revenue_iqd', round(case when mode = 'contractor' then 0 else fee_all_iqd end,2),
      'consultancy_fee_revenue_usd', round(case when mode = 'contractor' then 0 else fee_all_usd end,2),
      'engineering_revenue_iqd', round(eng_iqd,2), 'engineering_revenue_usd', round(eng_usd,2),
      'other_revenue_iqd', round(oth_rev_iqd,2),   'other_revenue_usd', round(oth_rev_usd,2),
      'client_funding_recognised_iqd', round(case when mode = 'contractor' then a_gross_iqd else 0 end,2),
      'larsa_revenue_iqd', round(larsa_rev_iqd,2), 'larsa_revenue_usd', round(larsa_rev_usd,2),
      'operating_expenses_iqd', round(l_cost_iqd,2), 'operating_expenses_usd', round(l_cost_usd,2),
      'larsa_attributable_project_costs_iqd', round(l_cost_iqd,2),
      'larsa_attributable_project_costs_working_iqd', round(lw_cost_iqd,2),
      'company_expenses_iqd', round(co_exp_iqd,2), 'company_expenses_usd', round(co_exp_usd,2),
      'fx_adjustment_iqd', round(refund_fx_iqd,2),
      'fee_refunds_reversals_iqd', round(fee_refunded_iqd,2),
       'fee_refunds_reversals_usd', round(fee_refunded_usd,2),
      'company_net_profit_iqd', round(co_net_iqd,2),
      'company_net_profit_usd', round(co_net_usd,2)),
    'fee', jsonb_build_object(
      'effective_rate', (fee_rule->>'rate')::numeric,
      'effective_rate_pct', round(coalesce((fee_rule->>'rate')::numeric,0) * 100, 4),
      'method', fee_rule->>'method',
      'source', fee_rule->>'source',
      'basis', fee_rule->>'basis',
      'treatment', fee_rule->>'treatment',
      'waived', coalesce((fee_rule->>'waived')::boolean, false),
      'initial_accrued_iqd', round(fee_all_iqd,2),
      'initial_accrued_usd', round(fee_all_usd,2),
      'deducted_from_funding_iqd', round(fee_deduct_iqd,2),
      'as_project_expense_iqd', round(fee_expense_iqd,2),
      'as_larsa_revenue_iqd', round(fee_revenue_iqd,2),
      'reversed_iqd', round(fee_reversed_iqd,2),
      'estimated_only_iqd', round(fee_estimated_iqd,2),
      'estimated_refundable_iqd', refund_calc->'refundable_fee_iqd',
      'refunded_to_date_iqd', round(fee_refunded_iqd,2),
      'current_recognised_iqd', round(fee_all_iqd - fee_refunded_iqd,2),
      'projected_after_full_refund_iqd', refund_calc->'retained_fee_iqd',
      'final_settled_iqd', case when settled_count > 0 and (refund_calc->>'total_refund_iqd')::numeric = 0
        then to_jsonb(round(fee_all_iqd - fee_refunded_iqd,2)) else 'null'::jsonb end,
      'is_final', settled_count > 0 and (refund_calc->>'total_refund_iqd')::numeric = 0,
      'settlements_executed', settled_count),
    'by_currency', by_cur,
    'currencies_present', (select coalesce(jsonb_agg(k order by k),'[]'::jsonb) from jsonb_object_keys(by_cur) k),
    'review', jsonb_build_object(
      'status', agg_status,
      'unapproved_entries', unapproved_count,
      'unapproved_amount_iqd', round(unapproved_iqd,2),
      'needs_correction_entries', needs_correction_count,
      'label', case
        when needs_correction_count > 0 then
          'Contains ' || needs_correction_count || ' entr' || case when needs_correction_count = 1 then 'y' else 'ies' end || ' needing correction'
        when unapproved_count > 0 then
          'Contains ' || unapproved_count || ' unapproved entr' || case when unapproved_count = 1 then 'y' else 'ies' end
        else 'All entries approved' end),
    'cost_progress_pct', cost_progress,
    'schedule_progress_pct', latest_progress.percent,
    'schedule_progress_date', latest_progress.update_date,
    'schedule_progress_by', latest_progress.updated_by_name,
    'computed_at', now());
end;
$function$;

CREATE OR REPLACE FUNCTION public.acct_company_financials(p_project_ids jsonb DEFAULT NULL::jsonb, p_region text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  pid text;
  one jsonb;
  rows jsonb := '[]'::jsonb;
  n int := 0;
  -- client funds
  c_gross numeric := 0; c_fee numeric := 0; c_net numeric := 0;
  c_cost_a numeric := 0; c_cost_w numeric := 0; c_pending numeric := 0;
  c_remain_a numeric := 0; c_remain_w numeric := 0;
  c_mat numeric := 0; c_lab numeric := 0; c_oth numeric := 0;
  c_refund_due numeric := 0;
  -- company
  k_fee numeric := 0; k_eng numeric := 0; k_other numeric := 0;
  k_fx numeric := 0;
  k_rev numeric := 0; k_exp numeric := 0; k_refund numeric := 0; k_net numeric := 0;
  -- usd side
  u_gross numeric := 0; u_cost_a numeric := 0; u_rev numeric := 0; u_net numeric := 0;
  unapproved int := 0; needs_corr int := 0;
  by_cur jsonb := '{}'::jsonb;
  cur_row record;
  agg text;
begin
  for pid in
    select p.id from public.acct_projects p
     where p.archived_at is null
       and (p_project_ids is null or jsonb_array_length(p_project_ids) = 0
            or p.id in (select jsonb_array_elements_text(p_project_ids)))
       and (p_region is null or p_region = '' or lower(p.region) = lower(p_region))
     order by p.created_at
  loop
    one := public.acct_project_financials(pid);
    n := n + 1;
    c_gross := c_gross + (one#>>'{client_funds,approved,gross_funding_iqd}')::numeric;
    c_fee   := c_fee   + (one#>>'{client_funds,approved,initial_fee_iqd}')::numeric;
    c_net   := c_net   + (one#>>'{client_funds,approved,net_construction_funding_iqd}')::numeric;
    c_mat   := c_mat   + (one#>>'{client_funds,approved,materials_iqd}')::numeric;
    c_lab   := c_lab   + (one#>>'{client_funds,approved,labor_iqd}')::numeric;
    c_oth   := c_oth   + (one#>>'{client_funds,approved,other_costs_iqd}')::numeric;
    c_cost_a := c_cost_a + (one#>>'{client_funds,approved,construction_cost_iqd}')::numeric;
    c_cost_w := c_cost_w + (one#>>'{client_funds,working,construction_cost_iqd}')::numeric;
    c_pending := c_pending + (one#>>'{client_funds,pending,construction_cost_iqd}')::numeric;
    c_remain_a := c_remain_a + (one#>>'{client_funds,approved,remaining_balance_iqd}')::numeric;
    c_remain_w := c_remain_w + (one#>>'{client_funds,working,remaining_balance_iqd}')::numeric;
    c_refund_due := c_refund_due + coalesce((one#>>'{client_funds,total_refund_due_iqd}')::numeric,0);

    k_fee   := k_fee   + (one#>>'{company,consultancy_fee_revenue_iqd}')::numeric;
    k_eng   := k_eng   + (one#>>'{company,engineering_revenue_iqd}')::numeric;
    k_other := k_other + (one#>>'{company,other_revenue_iqd}')::numeric;
    k_rev   := k_rev   + (one#>>'{company,larsa_revenue_iqd}')::numeric;
    k_exp   := k_exp   + (one#>>'{company,company_expenses_iqd}')::numeric;
    k_fx     := k_fx + (one#>>'{company,fx_adjustment_iqd}')::numeric;
    k_refund := k_refund + (one#>>'{company,fee_refunds_reversals_iqd}')::numeric;
    k_net   := k_net   + (one#>>'{company,company_net_profit_iqd}')::numeric;

    u_gross := u_gross + (one#>>'{client_funds,approved,gross_funding_usd}')::numeric;
    u_cost_a := u_cost_a + (one#>>'{client_funds,approved,construction_cost_usd}')::numeric;
    u_rev := u_rev + (one#>>'{company,larsa_revenue_usd}')::numeric;
    u_net := u_net + (one#>>'{company,company_net_profit_usd}')::numeric;

    unapproved := unapproved + (one#>>'{review,unapproved_entries}')::int;
    needs_corr := needs_corr + (one#>>'{review,needs_correction_entries}')::int;

    -- Each row is a complete project view, so a caller that renders a
    -- project card or summary from the rollup shows exactly what the
    -- per-project function would have shown.
    rows := rows || jsonb_build_array(jsonb_build_object(
      'project_id', one->>'project_id',
      'project_name', one->>'project_name',
      'project_code', one->>'project_code',
      'client', one->>'client',
      'region', one->>'region',
      'currency', one->>'currency',
      'is_sample', one->'is_sample',
      'accounting_mode', one->>'accounting_mode',
      'contract_value', one->'contract_value',
      'approved_budget', one->'approved_budget',
      'budget_currency', one->>'budget_currency',
      'client_funds', one->'client_funds',
      'company', one->'company',
      'fee', one->'fee',
      'by_currency', one->'by_currency',
      'review', one->'review',
      'cost_progress_pct', one->'cost_progress_pct',
      'schedule_progress_pct', one->'schedule_progress_pct',
      'schedule_progress_date', one->'schedule_progress_date',
      'schedule_progress_by', one->'schedule_progress_by'));
  end loop;

  for cur_row in
    select t.original_currency as cur,
           sum(case when t.kind = 'funding' then t.original_amount else 0 end) as gross,
           sum(case when t.kind in ('material','labor','expense')
                     and public.acct_cost_bearer(t.payment_source,t.meta) = 'client' then t.original_amount else 0 end) as cost,
           count(*) as entries
      from public.acct_transactions t
      join public.acct_projects p on p.id = t.project_id
     where t.deleted_at is null and t.status not in ('void','reversed','rejected')
       and p.archived_at is null
       and (p_project_ids is null or jsonb_array_length(p_project_ids) = 0
            or t.project_id in (select jsonb_array_elements_text(p_project_ids)))
       and (p_region is null or p_region = '' or lower(p.region) = lower(p_region))
     group by t.original_currency
  loop
    by_cur := by_cur || jsonb_build_object(cur_row.cur, jsonb_build_object(
      'currency', cur_row.cur,
      'gross_funding_working', round(cur_row.gross,2),
      'construction_cost_working', round(cur_row.cost,2),
      'entries', cur_row.entries));
  end loop;

  agg := case when needs_corr > 0 then 'red' when unapproved > 0 then 'yellow' else 'green' end;

  return jsonb_build_object(
    'projects', n,
    'region', p_region,
    'client_funds', jsonb_build_object(
      'basis_note', 'Client construction funds held and managed across projects. Not Larsa revenue.',
      'gross_funding_iqd', round(c_gross,2),
      'initial_fee_iqd', round(c_fee,2),
      'net_construction_funding_iqd', round(c_net,2),
      'materials_iqd', round(c_mat,2),
      'labor_iqd', round(c_lab,2),
      'other_costs_iqd', round(c_oth,2),
      'construction_cost_approved_iqd', round(c_cost_a,2),
      'construction_cost_working_iqd', round(c_cost_w,2),
      'pending_construction_cost_iqd', round(c_pending,2),
      'remaining_balance_approved_iqd', round(c_remain_a,2),
      'remaining_balance_working_iqd', round(c_remain_w,2),
      'total_refund_due_iqd', round(c_refund_due,2),
      'gross_funding_usd', round(u_gross,2),
      'construction_cost_approved_usd', round(u_cost_a,2)),
    'company', jsonb_build_object(
      'basis_note', 'Larsa Revenue = earned consultancy fees + engineering revenue + other Larsa revenue. Company Net Profit = Larsa Revenue − Larsa company expenses.',
      'consultancy_fee_revenue_iqd', round(k_fee,2),
      'engineering_revenue_iqd', round(k_eng,2),
      'other_revenue_iqd', round(k_other,2),
      'larsa_revenue_iqd', round(k_rev,2),
      'company_expenses_iqd', round(k_exp,2),
      'fx_adjustment_iqd', round(k_fx,2),
      'fee_refunds_reversals_iqd', round(k_refund,2),
      'company_net_profit_iqd', round(k_net,2),
      'net_margin_pct', case when k_rev > 0 then round(k_net / k_rev * 100, 1) else null end,
      'larsa_revenue_usd', round(u_rev,2),
      'company_net_profit_usd', round(u_net,2)),
    'by_currency', by_cur,
    'review', jsonb_build_object(
      'status', agg,
      'unapproved_entries', unapproved,
      'needs_correction_entries', needs_corr,
      'label', case
        when needs_corr > 0 then 'Contains ' || needs_corr || ' entr' || case when needs_corr = 1 then 'y' else 'ies' end || ' needing correction'
        when unapproved > 0 then 'Contains ' || unapproved || ' unapproved entr' || case when unapproved = 1 then 'y' else 'ies' end
        else 'All entries approved' end),
    'rows', rows,
    'computed_at', now());
end;
$function$;
