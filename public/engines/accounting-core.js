/* ============================================================
   Larsa Control — Accounting Core (v4.0)

   Pure calculation module shared by the accounting engine
   (public/engines/accounting.html) and the node test suite
   (tests/accounting-core.test.mjs). It mirrors, exactly, the maths
   enforced server-side by the Supabase acct_* functions:

     * exchange-rate hierarchy + historical snapshots (1 USD = X IQD)
     * consultancy-fee hierarchy (transaction > category > project >
       platform), calculation bases, and treatments
     * incremental per-transaction fee generation
     * the Larsa unused-funding refund rule:
         Unused Net Funding    = Net Construction Funding − Approved Expenses
         Refundable Fee        = Unused Net Funding × original snapshot rate
         Total Client Refund   = Unused Net Funding + Refundable Fee
         Retained Fee          = Initial Fee − Refundable Fee
     * the project financial summary (contract / budget / funding /
       cost / fees / refunds kept separate, never double-counted)

   No DOM, no network, no state — inputs in, numbers out.
   ============================================================ */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.LarsaAcctCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  function r2(value) {
    var amount = Number(value);
    if (!Number.isFinite(amount)) return 0;
    var scaled = Math.abs(amount) * 100;
    // Match PostgreSQL numeric rounding at half-cents, including credits.
    var tolerance = Math.min(Number.EPSILON * scaled, 0.0000001);
    var rounded = Math.round(scaled + tolerance) / 100;
    return amount < 0 && rounded !== 0 ? -rounded : rounded;
  }

  // Multiplying two doubles before rounding can turn a half cent into
  // 0.49999... cents. Keep both decimal operands exact until the final
  // rounding step, matching numeric in the ledger. Return plain numbers.
  function decimalParts(value) {
    var parts = Math.abs(value).toString().split("e");
    var digits = parts[0].split(".");
    var scale = (digits[1] || "").length - Number(parts[1] || 0);
    return [BigInt(digits.join("")) * 10n ** BigInt(Math.max(-scale, 0)), 10n ** BigInt(Math.max(scale, 0))];
  }
  function moneyProduct(left, right, divide) {
    var x = Number(left), y = Number(right);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !x || !y) return 0;
    var a = decimalParts(x), b = decimalParts(y);
    var cents = a[0] * (divide ? b[1] : b[0]) * 100n;
    var denominator = a[1] * (divide ? b[0] : b[1]);
    var result = Number((2n * cents + denominator) / (2n * denominator)) / 100;
    return result && (x < 0) !== (y < 0) ? -result : result;
  }

  /* ---------- exchange-rate hierarchy ---------- */
  function resolveRate(platform, project, override) {
    var o = Number(override);
    if (isFinite(o) && o > 0) return { rate: o, source: "transaction_override" };
    var p = Number(project && project.default_exchange_rate);
    if (isFinite(p) && p > 0) return { rate: p, source: "project_default" };
    var d = Number(platform && platform.default_exchange_rate);
    return { rate: isFinite(d) && d > 0 ? d : 1310, source: "platform_default" };
  }

  /* Historical snapshot: both equivalents, frozen forever. */
  function snapshot(amount, currency, rate) {
    var amt = Number(amount) || 0;
    var rt = Number(rate) || 1;
    if (currency === "IQD") return { amount_iqd: r2(amt), amount_usd: moneyProduct(amt, rt, true) };
    return { amount_usd: r2(amt), amount_iqd: moneyProduct(amt, rt) };
  }

  /* ---------- consultancy-fee hierarchy ---------- */
  function ruleFrom(source, method, rate, fixed, basis, cats, treatment, extra) {
    var out = {
      method: method || "percentage",
      rate: Number(rate) || 0,
      fixed: Number(fixed) || 0,
      basis: basis || "funding",
      basis_categories: cats || [],
      treatment: treatment || "deduct_from_funding",
      waived: (method || "") === "waived",
      source: source,
    };
    if (extra) for (var k in extra) out[k] = extra[k];
    return out;
  }

  function resolveFeeRule(platform, project, kind, category, override) {
    platform = platform || {};
    var projBasis = project && !project.fee_inherit && project.fee_basis ? project.fee_basis : platform.default_fee_basis || "funding";
    var projTreat = project && !project.fee_inherit && project.fee_treatment ? project.fee_treatment : platform.default_fee_treatment || "deduct_from_funding";
    var projCats = project && !project.fee_inherit ? project.fee_basis_categories : platform.default_fee_basis_categories;
    if (override && override.method) {
      return ruleFrom("transaction_override", override.method, override.rate, override.fixed,
        override.basis || projBasis, override.basis_categories ?? projCats, override.treatment || projTreat,
        { waived: override.method === "waived" || !!override.waived, waiver_reason: override.waiver_reason || "" });
    }
    var ovs = (project && project.fee_category_overrides) || [];
    for (var i = 0; i < ovs.length; i++) {
      var c = String(ovs[i].category || "").toLowerCase();
      if (c && (c === String(category || "").toLowerCase() || c === String(kind || "").toLowerCase())) {
        return ruleFrom("category_override", ovs[i].method || "percentage", ovs[i].rate, ovs[i].fixed,
          ovs[i].basis || projBasis, ovs[i].basis_categories, ovs[i].treatment || projTreat);
      }
    }
    if (project && !project.fee_inherit && project.fee_method) {
      return ruleFrom("project_default", project.fee_method, project.fee_rate, project.fee_fixed,
        project.fee_basis || platform.default_fee_basis || "funding",
        project.fee_basis_categories, project.fee_treatment || platform.default_fee_treatment);
    }
    return ruleFrom("platform_default", platform.default_fee_method || "percentage",
      platform.default_fee_rate != null ? platform.default_fee_rate : 0.08,
      platform.default_fee_fixed, platform.default_fee_basis || "funding",
      platform.default_fee_basis_categories, platform.default_fee_treatment || "deduct_from_funding");
  }

  function feeEligible(kind, category, rule) {
    var basis = (rule && rule.basis) || "funding";
    var cats = ((rule && rule.basis_categories) || []).map(function (c) { return String(c).toLowerCase(); });
    var inCats = cats.indexOf(String(category || "").toLowerCase()) !== -1 || cats.indexOf(String(kind || "").toLowerCase()) !== -1;
    switch (basis) {
      case "funding": return kind === "funding";
      case "income": return kind === "revenue";
      case "total_expenses": return kind === "material" || kind === "labor" || kind === "expense";
      case "materials_only": return kind === "material";
      case "labor_only": return kind === "labor";
      case "expense_categories": return (kind === "material" || kind === "labor" || kind === "expense") && inCats;
      case "custom": return inCats;
      default: return false;
    }
  }

  function feePostable(kind, status) {
    if (kind === "funding") return status === "received" || status === "posted";
    if (kind === "revenue") return status === "received" || status === "posted" || status === "paid";
    return status === "approved" || status === "posted" || status === "paid";
  }

  /* Incremental fee for ONE source transaction — never the running total. */
  function feeForTxn(txn, rule) {
    if (!rule || rule.waived || rule.method === "waived") return null;
    if (!feeEligible(txn.kind, txn.category, rule)) return null;
    var fee;
    if (rule.method === "percentage") fee = moneyProduct(txn.amount, rule.rate);
    else fee = r2(Number(rule.fixed) || 0);
    var snap = snapshot(fee, txn.currency, txn.exchange_rate);
    return {
      basis_amount: r2(txn.amount),
      fee_amount: fee,
      currency: txn.currency,
      exchange_rate: Number(txn.exchange_rate) || 1,
      fee_iqd: snap.amount_iqd,
      fee_usd: snap.amount_usd,
      method: rule.method,
      rate: Number(rule.rate) || 0,
      basis: rule.basis,
      treatment: rule.treatment,
      source: rule.source,
      status: feePostable(txn.kind, txn.status) ? "posted" : "estimated",
    };
  }

  /* ---------- the Larsa unused-funding refund rule ----------
     fundingEntries: [{id, amount_iqd, fee_iqd, fee_rate, fee_method,
                       fee_treatment, currency, exchange_rate}] oldest first
     expensesIqd:    approved/posted project expenses (historical IQD)
     refundIqd:      partial principal to return (null = all unused)     */
  function computeRefund(fundingEntries, expensesIqd, refundIqd, alreadyRefundedIqd, context) {
    fundingEntries = fundingEntries || [];
    var contextTxns = context?.txns || [];
    var refundTxns = contextTxns.filter(function (t) {
      return t.kind === "refund" && (t.status === "posted" || t.status === "paid") && !t.deleted_at;
    });
    var knownFundingIds = new Set(fundingEntries.map(function (f) { return f.id; }).filter(Boolean));
    var postedRefundIds = new Set(refundTxns.map(function (t) { return t.id; }).filter(Boolean));
    var allocatedByFunding = new Map();
    var alreadyAllocated = 0;
    (context?.refunds || []).forEach(function (refund) {
      if (refund.status !== "posted" || !postedRefundIds.has(refund.refund_txn_id)) return;
      (refund.allocations || []).forEach(function (allocation) {
        var id = allocation.funding_txn_id;
        if (!knownFundingIds.has(id)) return;
        var principal = r2(allocation.allocated_unused_iqd);
        alreadyAllocated = r2(alreadyAllocated + principal);
        allocatedByFunding.set(id, r2((allocatedByFunding.get(id) || 0) + principal));
      });
    });
    var expenses = r2(expensesIqd);
    var refundedPrincipal = r2(alreadyRefundedIqd);
    var remaining = r2(expenses + Math.max(refundedPrincipal - alreadyAllocated, 0));
    var netPool = 0, grossIqd = 0, initialFee = 0;
    var fundingBased = true;
    var slots = [];
    fundingEntries.forEach(function (f) {
      var feeIqd = r2(f.fee_iqd || 0);
      grossIqd = r2(grossIqd + r2(f.amount_iqd));
      initialFee = r2(initialFee + feeIqd);
      var basis = f.fee_basis || "funding";
      if (basis !== "funding") fundingBased = false;
      var net = r2(f.amount_iqd - ((f.fee_treatment || "deduct_from_funding") === "deduct_from_funding" ? feeIqd : 0));
      netPool = r2(netPool + net);
      var available = r2(net - (allocatedByFunding.get(f.id) || 0));
      var take = Math.min(available, remaining);
      remaining = r2(remaining - take);
      var unused = r2(available - take);
      if (unused > 0) {
        slots.push({
          entry: f,
          available_unused_iqd: unused,
          fee_rate: basis === "funding" && feeIqd > 0 && (f.fee_method || "percentage") === "percentage"
            ? Number(f.fee_rate) || 0 : 0,
        });
      }
    });
    var unusedTotal = Math.max(r2(netPool - expenses - refundedPrincipal), 0);
    var want = refundIqd == null ? unusedTotal : Math.max(0, Math.min(r2(refundIqd), unusedTotal));
    var left = want, refundableFee = 0;
    var allocations = [];
    slots.forEach(function (s) {
      var m = Math.min(left, s.available_unused_iqd);
      if (m <= 0) return;
      left = r2(left - m);
      /* The server converts the IQD-equivalent allocation back to the
         funding entry's original currency, rounds there, applies the
         historical rate, then converts it back.  Doing the same here is
         important for USD entries at small amounts where rounding changes
         the refundable fee by a cent (or more at large rates). */
      var entry = s.entry || {}, entryCur = entry.currency || "IQD",
          entryRate = Number(entry.exchange_rate) || 1,
          originalFactor = entryCur === "IQD" ? 1 : entryRate,
          unusedOriginal = moneyProduct(m, originalFactor, true),
          availableFeeOriginal = moneyProduct(r2((Number(entry.fee_iqd) || 0) - (Number(entry.reversed_fee_iqd) || 0)), originalFactor, true),
          feeOriginal = Math.max(0, Math.min(moneyProduct(unusedOriginal, s.fee_rate), availableFeeOriginal)),
          fee = moneyProduct(feeOriginal, originalFactor);
      refundableFee = r2(refundableFee + fee);
      allocations.push({
        funding: s.entry,
        allocated_unused_iqd: r2(m),
        fee_rate: s.fee_rate,
        refundable_fee_iqd: fee,
      });
    });
    want = r2(want - left);
    var excessFee = 0;
    var previouslyRefunded = refundTxns.reduce(function (sum, t) {
      return r2(sum + Number(t.meta?.fee_refund_iqd ?? t.meta?.fee_iqd ?? 0));
    }, 0);
    /* Expense-based fee rules return any collected fee above the fee earned
       on approved client costs.  The authoritative RPC does this inside
       acct_compute_refund; keep the local fallback mathematically aligned. */
    if (!fundingBased && context && context.fees) {
      var collected = 0, earned = 0, alreadyReturnedExcess = 0;
      var reversalBySettlement = new Map();
      var sourceById = new Map(contextTxns.map(function (t) { return [t.id, t]; }));
      (context.fees || []).forEach(function (f) {
        if (f.status !== "posted" && f.status !== "settled") return;
        if (f.entry_type === "fee_reversal" && f.refund_settlement_id) {
          var reversed = reversalBySettlement.get(f.refund_settlement_id) || 0;
          reversalBySettlement.set(f.refund_settlement_id, r2(reversed - Number(f.fee_iqd || 0)));
        }
        var basis = f.calc_basis || f.basis || "funding";
        if (f.entry_type !== "fee" || basis === "funding" || basis === "income") return;
        var amount = Number(f.fee_iqd || 0);
        collected = r2(collected + amount);
        var source = sourceById.get(f.source_txn_id);
        if (source && (source.kind === "material" || source.kind === "labor" || source.kind === "expense")
          && !source.deleted_at && isClientCost(source) && isActual(source.kind, source.status)) earned = r2(earned + amount);
      });
      refundTxns.forEach(function (t) {
        var refunded = Number(t.meta?.fee_refund_iqd ?? t.meta?.fee_iqd ?? 0);
        var alloc = reversalBySettlement.get(t.meta?.settlement_id) || 0;
        alreadyReturnedExcess = r2(alreadyReturnedExcess + Math.max(refunded - alloc, 0));
      });
      excessFee = r2(Math.max(collected - earned - alreadyReturnedExcess, 0));
    }
    return {
      gross_funding_iqd: grossIqd,
      initial_fee_iqd: initialFee,
      net_construction_funding_iqd: netPool,
      approved_expenses_iqd: expenses,
      unused_net_funding_iqd: unusedTotal,
      refund_principal_iqd: r2(want),
      refundable_fee_iqd: r2(refundableFee + excessFee),
      excess_fee_iqd: excessFee,
      total_refund_iqd: r2(want + refundableFee + excessFee),
      retained_fee_iqd: r2(Math.max(initialFee - previouslyRefunded - refundableFee - excessFee, 0)),
      funding_based: fundingBased,
      partial: want < unusedTotal,
      allocations: allocations,
    };
  }

  /* ---------- project financial summary (mirror of acct_project_summary) ----------
     txns: relational transactions; fees: fee-ledger rows; both raw server rows. */
  var ACTUAL = { funding: ["received", "posted", "paid"], revenue: ["received", "posted", "paid"] };
  function isActual(kind, status) {
    var list = ACTUAL[kind] || ["approved", "posted", "paid"];
    return list.indexOf(status) !== -1;
  }

  function isClientCost(t) {
    if (!t || ["material", "labor", "expense"].indexOf(t.kind) === -1) return true;
    var meta = t.meta || {};
    var explicit = String(meta.cost_bearer || "").toLowerCase();
    if (explicit === "larsa" || explicit === "company") return false;
    if (explicit === "client") return true;
    var source = String(t.payment_source || "").toLowerCase();
    return ["larsa", "larsa operating", "larsa funds", "company", "company funds",
      "company account", "larsa account", "operating", "overhead", "larsa overhead"].indexOf(source) === -1;
  }

  function sumTxns(txns, kind, statuses) {
    var iqd = 0, usd = 0;
    (txns || []).forEach(function (t) {
      if (t.kind !== kind || t.deleted_at) return;
      if (!isClientCost(t)) return;
      var ok = statuses ? statuses.indexOf(t.status) !== -1 : isActual(t.kind, t.status);
      if (!ok) return;
      iqd = r2(iqd + Number(t.amount_iqd || 0));
      usd = r2(usd + Number(t.amount_usd || 0));
    });
    return { iqd: iqd, usd: usd };
  }

  function projectSummary(project, txns, fees, progressUpdates, refundSettlements) {
    txns = (txns || []).filter(function (t) { return t.project_id === project.id; });
    fees = (fees || []).filter(function (f) { return f.project_id === project.id; });
    var gross = sumTxns(txns, "funding");
    var mat = sumTxns(txns, "material");
    var lab = sumTxns(txns, "labor");
    var oth = sumTxns(txns, "expense");
    var rev = sumTxns(txns, "revenue");
    var pending = { iqd: 0, usd: 0 };
    txns.forEach(function (t) {
      if ((t.kind === "material" || t.kind === "labor" || t.kind === "expense")
        && (t.status === "draft" || t.status === "pending") && !t.deleted_at && isClientCost(t)) {
        pending.iqd = r2(pending.iqd + Number(t.amount_iqd || 0));
        pending.usd = r2(pending.usd + Number(t.amount_usd || 0));
      }
    });
    var txnsById = new Map(txns.map(function (t) { return [t.id, t]; }));
    var feePosted = 0, feeDeduct = 0, feeExpense = 0, feeRevenue = 0, feeReversed = 0;
    var clientExpenseFees = [];
    fees.forEach(function (f) {
      if (f.entry_type === "fee" && (f.status === "posted" || f.status === "settled")) {
        feePosted = r2(feePosted + Number(f.fee_iqd || 0));
        if (f.treatment === "deduct_from_funding") feeDeduct = r2(feeDeduct + Number(f.fee_iqd || 0));
        if (f.treatment === "project_expense" && isClientCost(txnsById.get(f.source_txn_id))) {
          feeExpense = r2(feeExpense + Number(f.fee_iqd || 0));
          clientExpenseFees.push(f);
        }
        if (f.treatment === "larsa_revenue") feeRevenue = r2(feeRevenue + Number(f.fee_iqd || 0));
      }
      if ((f.entry_type === "fee_reversal" || f.entry_type === "fee_adjustment")
        && (f.status === "posted" || f.status === "settled")) {
        feeReversed = r2(feeReversed - Number(f.fee_iqd || 0));
      }
    });
    var refundedPrincipal = 0;
    txns.forEach(function (t) {
      if (t.kind === "refund" && (t.status === "posted" || t.status === "paid") && !t.deleted_at) {
        var p = t.meta && t.meta.principal_iqd != null ? Number(t.meta.principal_iqd) : Number(t.amount_iqd || 0);
        refundedPrincipal = r2(refundedPrincipal + p);
      }
    });

    var actualCost = { iqd: r2(mat.iqd + lab.iqd + oth.iqd), usd: r2(mat.usd + lab.usd + oth.usd) };
    var netFunding = r2(gross.iqd - feeDeduct);
    var totalUsed = r2(actualCost.iqd + feeDeduct + feeExpense);

    var fundingEntries = txns
      .filter(function (t) { return t.kind === "funding" && isActual("funding", t.status) && !t.deleted_at; })
      .sort(function (a, b) {
        var byDate = String(a.txn_date).localeCompare(String(b.txn_date));
        return byDate || String(a.created_at || "").localeCompare(String(b.created_at || ""))
          || String(a.id || "").localeCompare(String(b.id || ""));
      })
      .map(function (t) {
        var fee = fees.filter(function (f) {
          return f.source_txn_id === t.id && f.entry_type === "fee" && (f.status === "posted" || f.status === "settled");
        })[0];
        return {
          id: t.id,
          amount_iqd: Number(t.amount_iqd || 0),
          fee_iqd: fee ? Number(fee.fee_iqd || 0) : 0,
          fee_rate: fee ? Number(fee.fee_rate || 0) : (t.fee_rule ? Number(t.fee_rule.rate || 0) : 0),
          fee_method: fee ? fee.calc_method : (t.fee_rule ? t.fee_rule.method : "percentage"),
          fee_basis: fee?.calc_basis || fee?.basis || t.fee_rule?.basis || "funding",
          fee_treatment: fee ? fee.treatment : (t.fee_rule ? t.fee_rule.treatment : "deduct_from_funding"),
          reversed_fee_iqd: fees.filter(function (f) {
            return fee && f.reversal_of === fee.id && f.entry_type === "fee_reversal"
              && (f.status === "posted" || f.status === "settled");
          }).reduce(function (sum, f) { return sum - Number(f.fee_iqd || 0); }, 0),
          currency: t.original_currency,
          exchange_rate: Number(t.exchange_rate || 1),
        };
      });
    var expensesForRefund = r2(actualCost.iqd + feeExpense);
    var refund = computeRefund(fundingEntries, expensesForRefund, null, refundedPrincipal,
      { fees: fees, txns: txns, refunds: refundSettlements });

    var latest = null;
    (progressUpdates || []).forEach(function (p) {
      if (p.project_id !== project.id) return;
      if (!latest || String(p.update_date) > String(latest.update_date)
        || (String(p.update_date) === String(latest.update_date) && String(p.created_at) > String(latest.created_at))) latest = p;
    });

    var budget = Number(project.approved_budget);
    var budgetCur = project.budget_currency || project.currency || "IQD";
    var costProgress = null;
    if (isFinite(budget) && budget > 0) {
      var costSide = budgetCur === "IQD" ? actualCost.iqd : actualCost.usd;
      costProgress = Math.round((costSide / budget) * 1000) / 10;
    }

    return {
      contract_value: project.contract_value != null ? Number(project.contract_value) : null,
      approved_budget: isFinite(budget) && budget > 0 ? budget : null,
      budget_currency: budgetCur,
      gross_funding_iqd: gross.iqd, gross_funding_usd: gross.usd,
      initial_fee_iqd: feePosted,
      initial_fee_usd: r2(fees.filter(function (f) { return f.entry_type === "fee" && (f.status === "posted" || f.status === "settled"); })
        .reduce(function (sum, f) { return sum + Number(f.fee_usd || 0); }, 0)),
      fee_deducted_from_funding_iqd: feeDeduct,
      fee_as_project_expense_iqd: feeExpense,
      fee_as_larsa_revenue_iqd: feeRevenue,
      fee_reversed_iqd: feeReversed,
      net_construction_funding_iqd: netFunding,
      materials_iqd: mat.iqd, materials_usd: mat.usd,
      labor_iqd: lab.iqd, labor_usd: lab.usd,
      other_expenses_iqd: oth.iqd, other_expenses_usd: oth.usd,
      actual_construction_cost_iqd: actualCost.iqd,
      actual_construction_cost_usd: actualCost.usd,
      total_used_iqd: totalUsed,
      total_used_usd: r2(actualCost.usd + fees.filter(function (f) {
        return f.entry_type === "fee" && (f.status === "posted" || f.status === "settled")
          && f.treatment === "deduct_from_funding";
      }).concat(clientExpenseFees).reduce(function (sum, f) { return sum + Number(f.fee_usd || 0); }, 0)),
      net_construction_funding_usd: r2(gross.usd - fees.filter(function (f) {
        return f.entry_type === "fee" && (f.status === "posted" || f.status === "settled")
          && f.treatment === "deduct_from_funding";
      }).reduce(function (sum, f) { return sum + Number(f.fee_usd || 0); }, 0)),
      revenue_iqd: rev.iqd,
      pending_commitments_iqd: pending.iqd,
      refunded_principal_iqd: refundedPrincipal,
      remaining_unused_iqd: refund.unused_net_funding_iqd,
      refundable_fee_iqd: refund.refundable_fee_iqd,
      total_refund_due_iqd: refund.total_refund_iqd,
      final_fee_retained_iqd: refund.retained_fee_iqd,
      cost_progress_pct: costProgress,
      schedule_progress_pct: latest ? Number(latest.percent) : null,
      schedule_progress_date: latest ? latest.update_date : null,
      schedule_progress_by: latest ? (latest.updated_by_name || latest.updated_by_email) : null,
    };
  }

  /* ---------- amounts in words (receipts) ---------- */
  var EN_ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten",
    "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
  var EN_TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
  function enBelowThousand(n) {
    var out = [];
    if (n >= 100) { out.push(EN_ONES[Math.floor(n / 100)] + " Hundred"); n = n % 100; }
    if (n >= 20) {
      out.push(EN_TENS[Math.floor(n / 10)] + (n % 10 ? "-" + EN_ONES[n % 10] : ""));
    } else if (n > 0) out.push(EN_ONES[n]);
    return out.join(" ");
  }
  function numberToWordsEn(n) {
    n = Math.floor(Math.abs(Number(n) || 0));
    if (n === 0) return "Zero";
    var parts = [];
    var scales = [[1e15, "Quadrillion"], [1e12, "Trillion"], [1e9, "Billion"],
      [1e6, "Million"], [1e3, "Thousand"], [1, ""]];
    scales.forEach(function (s) {
      if (n >= s[0]) {
        var chunk = Math.floor(n / s[0]);
        n = n % s[0];
        parts.push(enBelowThousand(chunk) + (s[1] ? " " + s[1] : ""));
      }
    });
    return parts.join(" ").replace(/\s+/g, " ").trim();
  }
  var AR_ONES = ["", "واحد", "اثنان", "ثلاثة", "أربعة", "خمسة", "ستة", "سبعة", "ثمانية", "تسعة", "عشرة",
    "أحد عشر", "اثنا عشر", "ثلاثة عشر", "أربعة عشر", "خمسة عشر", "ستة عشر", "سبعة عشر", "ثمانية عشر", "تسعة عشر"];
  var AR_TENS = ["", "", "عشرون", "ثلاثون", "أربعون", "خمسون", "ستون", "سبعون", "ثمانون", "تسعون"];
  var AR_HUNDREDS = ["", "مائة", "مائتان", "ثلاثمائة", "أربعمائة", "خمسمائة", "ستمائة", "سبعمائة", "ثمانمائة", "تسعمائة"];
  function arBelowThousand(n) {
    var out = [];
    if (n >= 100) { out.push(AR_HUNDREDS[Math.floor(n / 100)]); n = n % 100; }
    if (n >= 20) {
      var unit = n % 10;
      out.push((unit ? AR_ONES[unit] + " و" : "") + AR_TENS[Math.floor(n / 10)]);
    } else if (n > 0) out.push(AR_ONES[n]);
    return out.join(" و");
  }
  function arScale(chunk, singular, dual, plural, generic) {
    if (chunk === 1) return singular;
    if (chunk === 2) return dual;
    if (chunk >= 3 && chunk <= 10) return arBelowThousand(chunk) + " " + plural;
    return arBelowThousand(chunk) + " " + generic;
  }
  function numberToWordsAr(n) {
    n = Math.floor(Math.abs(Number(n) || 0));
    if (n === 0) return "صفر";
    var parts = [];
    if (n >= 1e9) { parts.push(arScale(Math.floor(n / 1e9), "مليار", "ملياران", "مليارات", "مليار")); n = n % 1e9; }
    if (n >= 1e6) { parts.push(arScale(Math.floor(n / 1e6), "مليون", "مليونان", "ملايين", "مليون")); n = n % 1e6; }
    if (n >= 1e3) { parts.push(arScale(Math.floor(n / 1e3), "ألف", "ألفان", "آلاف", "ألف")); n = n % 1e3; }
    if (n > 0) parts.push(arBelowThousand(n));
    return parts.join(" و");
  }
  function amountInWords(amount, currency, lang) {
    var n = r2(amount);
    var whole = Math.floor(Math.abs(n));
    var cents = Math.round((Math.abs(n) - whole) * 100);
    if (lang === "ar") {
      var curAr = currency === "USD" ? "دولار أمريكي" : "دينار عراقي";
      var out = (n < 0 ? "سالب " : "") + numberToWordsAr(whole) + " " + curAr;
      if (cents > 0) out += " و" + numberToWordsAr(cents) + " سنت";
      return out + " لا غير";
    }
    var curEn = (currency === "USD" ? "US Dollar" : "Iraqi Dinar") + (whole === 1 ? "" : "s");
    var res = (n < 0 ? "Minus " : "") + numberToWordsEn(whole) + " " + curEn;
    if (cents > 0) res += " and " + numberToWordsEn(cents) + (cents === 1 ? " Cent" : " Cents");
    return res + " Only";
  }

  /* ---------- review / approval status helpers ----------
     Approval changes the reliability of a number, never the amount. */
  var REVIEW_META = {
    unreviewed: { color: "red", icon: "●", en: "Unreviewed", ar: "غير مُراجع" },
    pending_review: { color: "yellow", icon: "◐", en: "Pending Review", ar: "قيد المراجعة" },
    approved: { color: "green", icon: "✔", en: "Approved", ar: "مُعتمد" },
    needs_correction: { color: "red", icon: "✖", en: "Needs Correction", ar: "يحتاج تصحيحاً" },
    voided: { color: "gray", icon: "⊘", en: "Voided/Reversed", ar: "ملغى/معكوس" },
  };
  function reviewMeta(status) { return REVIEW_META[status] || REVIEW_META.unreviewed; }
  /* Worst-of aggregation: red > yellow > green. */
  function aggregateStatus(statuses) {
    var hasRed = false, hasYellow = false, any = false;
    (statuses || []).forEach(function (s) {
      if (!s) return;
      any = true;
      if (s === "needs_correction" || s === "red") hasRed = true;
      else if (s === "unreviewed" || s === "pending_review" || s === "yellow") hasYellow = true;
    });
    if (!any) return null;
    return hasRed ? "red" : hasYellow ? "yellow" : "green";
  }

  return {
    round2: r2,
    moneyProduct: moneyProduct,
    resolveRate: resolveRate,
    snapshot: snapshot,
    resolveFeeRule: resolveFeeRule,
    feeEligible: feeEligible,
    feePostable: feePostable,
    feeForTxn: feeForTxn,
    computeRefund: computeRefund,
    isClientCost: isClientCost,
    projectSummary: projectSummary,
    numberToWordsEn: numberToWordsEn,
    numberToWordsAr: numberToWordsAr,
    amountInWords: amountInWords,
    reviewMeta: reviewMeta,
    aggregateStatus: aggregateStatus,
  };
});
