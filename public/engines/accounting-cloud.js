/* ============================================================
   Larsa Control — Accounting Cloud Layer (v4.0)

   Connects the accounting engine to the authoritative relational
   accounting store in Supabase (acct_* tables + SECURITY DEFINER
   RPCs), replacing the serialized-blob as the accounting system of
   record while leaving every non-accounting module untouched.

   Additive, like every earlier vNN patch layer in accounting.html:
   nothing existing is edited, functions are wrapped. If Supabase is
   not configured (no bridge config in localStorage) this whole layer
   is inert and the engine behaves exactly as before (local-first).

   What runs through the backend when connected:
     * every funding / material / labor / expense / revenue entry
       (kind-mapped into ONE acct_transactions ledger — a material or
       labor entry is never re-entered under general Expenses)
     * exchange-rate hierarchy (platform → project → transaction)
       with permanent per-transaction snapshots
     * the consultancy-fee engine (8% platform default, per-project
       rules, bases, treatments, incremental idempotent posting)
     * schedule/physical progress history
     * refund settlements under the Larsa unused-funding rule
     * protected destructive actions (fresh password + emailed code,
       Platform Super Admin approval, no self-approval)
     * the append-only accounting audit history
   ============================================================ */
(function () {
  "use strict";

  /* ---------------- direct-access guard ----------------
     The Accounting portal is reached through the authenticated Larsa
     Control work area, which loads this engine in a frame and injects
     the signed-in identity. Opening /engines/accounting.html directly
     bypasses that, so it must never look like the real portal: it is
     sent back to Larsa Control to sign in. ?demo=1 keeps a clearly
     labelled, isolated preview for development. */
  try {
    var framed = window.top !== window.self;
    var wantsDemo = /[?&]demo=1\b/.test(window.location.search);
    if (!framed && !wantsDemo && /\/engines\/accounting\.html/i.test(window.location.pathname)) {
      var target = window.location.origin + "/";
      document.documentElement.innerHTML =
        '<body style="margin:0;font-family:system-ui,Segoe UI,Arial,sans-serif;background:#0f1115;color:#e8eaed;' +
        'display:flex;align-items:center;justify-content:center;height:100vh;text-align:center">' +
        "<div><h1 style=\"font-size:18px;margin:0 0 8px\">Larsa Control — Accounting</h1>" +
        '<p style="color:#9aa0a6;font-size:13px;margin:0 0 14px">The Accounting portal opens inside Larsa Control.<br>' +
        "Taking you to sign in…</p>" +
        '<a href="' + target + '" style="color:#8ab4f8;font-size:13px">Continue to Larsa Control</a></div></body>';
      window.location.replace(target);
      return;
    }
    if (!framed && wantsDemo) {
      window.__larsaIsolatedDemo = true;
      document.addEventListener("DOMContentLoaded", function () {
        var bar = document.createElement("div");
        bar.setAttribute("role", "status");
        bar.style.cssText = "position:sticky;top:0;z-index:99999;background:#7a2e00;color:#fff;padding:7px 12px;" +
          "font:600 12px/1.4 system-ui,Segoe UI,Arial,sans-serif;letter-spacing:.02em;text-align:center";
        bar.textContent = "ISOLATED DEMO — not production. No Larsa Control account is signed in and nothing here is the real accounting ledger.";
        if (document.body) document.body.insertBefore(bar, document.body.firstChild);
      });
    }
  } catch (e) { /* cross-origin frame checks can throw; the engine still gates itself */ }

  var BRIDGE_KEY = "larsaSupabaseBridgeV1";
  var Core = window.LarsaAcctCore;
  if (!Core) { console.warn("[acct-cloud] accounting-core.js missing — layer off"); return; }

  function TT(en, ar) {
    try { return typeof isAR === "function" && isAR() ? ar : en; } catch (e) { return en; }
  }
  function esc4(v) {
    return String(v == null ? "" : v).replace(/[&<>'"]/g, function (m) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[m];
    });
  }
  function nmoney(v, cur) {
    try { return fmt(v, cur); } catch (e) {
      return (cur === "IQD" ? "" : "$") + new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(Number(v) || 0) + (cur === "IQD" ? " IQD" : "");
    }
  }
  function toast4(msg) {
    toast(msg);
  }
  function uuid4() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0; return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  /* ---------------- Supabase REST bridge ---------------- */
  var cfg = null;
  try { cfg = JSON.parse(localStorage.getItem(BRIDGE_KEY) || "null"); } catch (e) { cfg = null; }
  if (!cfg || !cfg.url || !cfg.anonKey) {
    console.log("[acct-cloud] no Supabase bridge config — accounting stays local-only on this device");
    return;
  }

  function sessionToken() {
    try {
      var ref = String(cfg.url).replace(/^https?:\/\//, "").split(".")[0];
      var raw = localStorage.getItem("sb-" + ref + "-auth-token");
      if (raw) {
        var parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) parsed = parsed[0];
        var tok = parsed && (parsed.access_token || (parsed.currentSession && parsed.currentSession.access_token));
        if (tok) return tok;
      }
    } catch (e) { /* fall through to anon key */ }
    return cfg.anonKey;
  }

  function rpc(name, args) {
    if (name.indexOf("pay_") === 0 && typeof window.__larsaPayrollRequest === "function") {
      return window.__larsaPayrollRequest(name, args);
    }
    return fetch(cfg.url + "/rest/v1/rpc/" + name, {
      method: "POST",
      headers: {
        apikey: cfg.anonKey,
        Authorization: "Bearer " + sessionToken(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(args || {}),
    }).then(function (res) {
      return res.text().then(function (text) {
        var body = null;
        try { body = text ? JSON.parse(text) : null; } catch (e) { body = null; }
        if (!res.ok) {
          var msg = (body && (body.message || body.error || body.hint)) || ("HTTP " + res.status);
          throw new Error(String(msg).replace(/^ACCT_[A-Z]+: /, ""));
        }
        return body;
      });
    });
  }

  function edgeFn(name, payload) {
    return fetch(cfg.url + "/functions/v1/" + name, {
      method: "POST",
      headers: {
        apikey: cfg.anonKey,
        Authorization: "Bearer " + sessionToken(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload || {}),
    }).then(function (r) { return r.json(); }).catch(function () { return { ok: false, error: "network" }; });
  }

  /* ---------------- store ---------------- */
  var ACCT = window.ACCT = {
    on: false,
    settings: null, projects: [], txns: [], fees: [], refunds: [],
    progress: [], approvals: [], review: [], audit: [], archives: [],
    receipts: [], permissions: [], myPerms: null,
    isPlatformAdmin: false,
    lastError: "",
  };
  function myPerm(p) {
    if (ACCT.myPerms && Object.prototype.hasOwnProperty.call(ACCT.myPerms, p)) return ACCT.myPerms[p] === true;
    // Fallback before permissions load: mirror the server's role defaults.
    var role = (engineUser() || {}).role || "";
    // Admin is a distinct role from Owner / Super Admin (see accountingRole()
    // in app/page.tsx and the acct_role_default_perms migration) but gets the
    // exact same default grants, so it belongs in the same bucket here too.
    if (["Owner / Super Admin", "Management", "Admin"].indexOf(role) !== -1) return p !== "self_approve" && p !== "manage_permissions";
    if (role === "Accountant") return ["view", "create", "edit_own_unapproved", "submit_review", "print_receipts", "reprint_receipts", "post_refunds", "export_working"].indexOf(p) !== -1;
    return p === "view";
  }

  function engineUser() {
    try { return (typeof currentUser !== "undefined" && currentUser) ? currentUser : {}; } catch (e) { return {}; }
  }
  function actor() {
    var u = engineUser();
    return { email: u.email || "", name: u.name || "", role: u.role || "" };
  }
  var WRITER_ROLES = ["Owner / Super Admin", "Management", "Accountant", "Admin"];
  function canWriteAcct() { return myPerm("create"); }

  /* Dual-control scope: per-project assigned accountants/approvers and
     per-area (funding/material/labor/expense/revenue/adjustment)
     assigned approvers. Empty assignment = access decides. */
  function emailList(j) {
    if (!Array.isArray(j)) return [];
    return j.map(function (x) { return String(x || "").toLowerCase().trim(); }).filter(Boolean);
  }
  function myEmailLc() { return String((actor() || {}).email || "").toLowerCase(); }
  function approverScope(pid, kind) {
    var me = myEmailLc();
    var proj = projectRow(pid);
    var pl = proj ? emailList(proj.assigned_approvers) : [];
    if (pl.length && pl.indexOf(me) === -1) return { ok: false, who: pl.join(", "), what: TT("this project", "هذا المشروع") };
    var aa = (ACCT.settings || {}).area_approvers || {};
    var al = emailList(aa[kind]);
    if (al.length && al.indexOf(me) === -1) return { ok: false, who: al.join(", "), what: TT("this area", "هذا القسم") };
    return { ok: true };
  }
  /* ---------------- who can be assigned ----------------
     Assignments name a real account, never a typed-in address. The
     roster comes from the signed-in Larsa Control staff list when the
     engine runs inside the work area, and falls back to the engine's
     own user list so the dropdowns still work standalone. */
  function acctRoster() {
    var seen = {}, out = [];
    var add = function (email, name, role) {
      var e = String(email || "").toLowerCase().trim();
      if (!e || e.indexOf("@") < 0 || seen[e]) return;
      seen[e] = true;
      out.push({ email: e, name: name || e, role: role || "" });
    };
    try {
      (window.__larsaAccountingRoster || []).forEach(function (p) { add(p.email, p.name, p.role); });
    } catch (e) {}
    try {
      (state.users || []).forEach(function (u) {
        if (u && u.active !== false) add(u.email, u.name, u.role);
      });
    } catch (e) {}
    // Anyone already granted explicit accounting permissions stays selectable
    // even if they are no longer in the roster, so an existing assignment is
    // never silently dropped when the form is reopened.
    (ACCT.permissions || []).forEach(function (p) { add(p.email, p.email, ""); });
    ACCT.projects.forEach(function (p) {
      emailList(p.assigned_accountants).concat(emailList(p.assigned_approvers))
        .forEach(function (e) { add(e, e, ""); });
    });
    out.sort(function (a, b) { return String(a.name).localeCompare(String(b.name)); });
    return out;
  }

  /* Pick people — as many as you like — from a dropdown that is one line
     until you open it. A plain <select multiple> is a permanently open list
     box that needs Ctrl/Cmd-click for a second name, and a bare tick list
     took six lines of the form to offer one person. This closes to a single
     summary line that says who is assigned, and opens to tick boxes so a
     second name is one ordinary click. Nobody ticked keeps its existing
     meaning: anyone who holds the permission. */
  /* "Owner / Super Admin" is a job title, not an identity. One word is enough
     to tell two people apart in a list you are picking from, and it keeps the
     row on one line at any card width. */
  function shortRole(role) {
    var first = String(role || "").split(/[\/|,–—-]/)[0].trim();
    if (!first) return "";
    return first.length > 16 ? first.slice(0, 15).trim() + "…" : first;
  }
  function pickerSummary(chosen, people, none) {
    if (!chosen.length) return none;
    var names = chosen.map(function (email) {
      for (var i = 0; i < people.length; i++) if (people[i].email === email) return people[i].name;
      return email;
    });
    if (names.length <= 2) return names.join(", ");
    return names.slice(0, 2).join(", ") + " +" + (names.length - 2);
  }
  function rosterPicker(id, selected) {
    var chosen = emailList(selected);
    var people = acctRoster();
    if (!people.length) {
      return '<input id="' + id + '" value="' + esc4(chosen.join(", ")) + '" placeholder="name@larsaeng.com">';
    }
    var none = TT("Anyone with permission", "أي شخص لديه الصلاحية");
    return '<details class="acct-dd" id="' + id + '" data-people="1" data-none="' + esc4(none) + '">' +
      '<summary class="acct-dd-head"><span class="acct-dd-text">' +
      esc4(pickerSummary(chosen, people, none)) + "</span></summary>" +
      '<div class="acct-dd-list">' +
      people.map(function (p) {
        return '<label class="acct-dd-row">' +
          '<input type="checkbox" class="acct-person" data-for="' + id + '" value="' + esc4(p.email) + '"' +
          (chosen.indexOf(p.email) !== -1 ? " checked" : "") + ">" +
          '<span class="acct-dd-name">' + esc4(p.name) + "</span>" +
          (p.role ? '<span class="acct-dd-role">' + esc4(shortRole(p.role)) + "</span>" : "") +
          "</label>";
      }).join("") + "</div></details>";
  }
  /* The closed summary has to keep telling the truth as boxes are ticked.
     Delegated from the document because these controls are rebuilt from HTML
     strings on every render, so there is nothing stable to bind to. */
  function syncPickerLabel(dd) {
    if (!dd) return;
    var text = dd.querySelector(".acct-dd-text");
    if (!text) return;
    var boxes = Array.prototype.slice.call(dd.querySelectorAll(".acct-person"));
    var chosen = boxes.filter(function (b) { return b.checked; })
      .map(function (b) { return String(b.value || "").toLowerCase().trim(); });
    var people = boxes.map(function (b) {
      var span = b.parentNode.querySelector(".acct-dd-name");
      return { email: String(b.value || "").toLowerCase().trim(), name: span ? span.textContent.trim() : b.value };
    });
    text.textContent = pickerSummary(chosen, people, dd.getAttribute("data-none") || "");
  }
  function watchPickers() {
    if (document.__acctPickerWatch) return;
    document.__acctPickerWatch = true;
    document.addEventListener("change", function (event) {
      var box = event.target;
      if (!box || !box.className || String(box.className).indexOf("acct-person") === -1) return;
      syncPickerLabel(document.getElementById(box.getAttribute("data-for")));
    });
  }
  /* Reads the dropdown, the older multi-select, or the plain-text fallback. */
  function readPicker(id) {
    var el = document.getElementById(id);
    if (!el) return null;
    if (el.getAttribute && el.getAttribute("data-people") === "1") {
      return Array.prototype.slice.call(el.querySelectorAll(".acct-person"))
        .filter(function (b) { return b.checked; })
        .map(function (b) { return String(b.value || "").toLowerCase().trim(); })
        .filter(function (v) { return v.indexOf("@") > 0; });
    }
    if (el.tagName === "SELECT") {
      return Array.prototype.slice.call(el.selectedOptions || [])
        .map(function (o) { return String(o.value || "").toLowerCase().trim(); })
        .filter(function (v) { return v.indexOf("@") > 0; });
    }
    return String(el.value || "").split(/[,;\s]+/)
      .map(function (x) { return x.trim().toLowerCase(); })
      .filter(function (x) { return x.indexOf("@") > 0; });
  }

  function entryScopeOk(pid) {
    var proj = projectRow(pid);
    if (!proj) return true;
    var accs = emailList(proj.assigned_accountants);
    if (!accs.length) return true;
    var me = myEmailLc();
    // Mirrors the server's acct_check_entry_scope bypass -- Admin included
    // alongside Owner / Super Admin so this client-side check never blocks
    // (or shows a false restriction for) something the backend will allow.
    return accs.indexOf(me) !== -1 || emailList(proj.assigned_approvers).indexOf(me) !== -1
      || (actor() || {}).role === "Owner / Super Admin" || (actor() || {}).role === "Admin";
  }

  var COLL_KIND = { funding: "funding", materials: "material", projectLabor: "labor", expenses: "expense", revenue: "revenue" };
  var KIND_COLL = { funding: "funding", material: "materials", labor: "projectLabor", expense: "expenses", revenue: "revenue" };
  var STATUS_TO_LEGACY = {
    draft: "Draft", pending: "Pending Approval", approved: "Approved", posted: "Approved",
    received: "Received", paid: "Paid", rejected: "Rejected", void: "Void", reversed: "Reversed",
  };
  var LEGACY_TO_STATUS = {
    Draft: "draft", Expected: "pending", Pending: "pending", "Pending Approval": "pending",
    Requested: "pending", Ordered: "pending", "Partially Paid": "pending",
    Approved: "approved", Received: "received", Paid: "paid", Refunded: "paid",
    Rejected: "rejected", Void: "void",
  };

  /* ---------------- relational → legacy mirrors ----------------
     The old renderers keep working unchanged: state.funding /
     state.materials / state.projectLabor / state.expenses /
     state.revenue become read-mirrors of acct_transactions.
     Records are tagged _acctManaged so legacy recompute paths
     (deriveRecord/xFunding) leave the server snapshots alone. */
  function feeForTxnId(id) {
    var estimate = null;
    for (var i = 0; i < ACCT.fees.length; i++) {
      var f = ACCT.fees[i];
      if (f.source_txn_id !== id || f.entry_type !== "fee") continue;
      if (f.status === "posted" || f.status === "settled") return f;
      if (f.status === "estimated") estimate = f;
    }
    return estimate;
  }

  function mirrorTxn(t) {
    var fee = feeForTxnId(t.id);
    var base = {
      id: t.id, _acctManaged: true, _acct: t,
      _postedFee: fee && (fee.status === "posted" || fee.status === "settled") ? fee : null,
      projectId: t.project_id,
      date: t.txn_date,
      status: STATUS_TO_LEGACY[t.status] || t.status,
      currency: t.original_currency,
      fxRate: Number(t.exchange_rate) || 0,
      rateSource: t.rate_source,
      txnNo: t.txn_no,
      receiptNo: t.receipt_no,
      reviewStatus: t.review_status || "unreviewed",
      reviewComment: t.review_comment || "",
      notes: t.description || "",
      description: t.description || "",
      category: t.category || "",
      paymentSource: t.payment_source || "",
      invoiceNumber: t.external_ref || "",
      isSample: !!t.is_sample,
      createdBy: t.created_by_email || "",
    };
    if (t.kind === "funding") {
      base.amount = Number(t.original_amount);
      base.consultancyRate = fee ? Number(fee.fee_rate || 0) : Number((t.fee_rule || {}).rate || 0);
      base.consultancyFee = fee && (fee.status === "posted" || fee.status === "settled") ? Number(fee.fee_amount) : 0;
      base.waived = !!(t.fee_rule && t.fee_rule.waived);
      base.netConstruction = Core.round2(base.amount - ((fee && fee.treatment === "deduct_from_funding") ? base.consultancyFee : 0));
      base.fundingSource = t.category || "Client Payment";
      var funding = t.meta || {};
      base.payerName = funding.payerName || "";
      base.method = funding.method || "";
      base.receivedBy = funding.receivedBy || "";
      base.referenceNumber = t.external_ref || funding.referenceNumber || "";
    } else if (t.kind === "material") {
      base.amount = Number(t.original_amount);
      base.itemName = t.description || "";
      base.materialCategory = t.category || "";
      base.quantity = Number(t.quantity || 0);
      base.unit = t.unit || "";
      base.unitPrice = base.quantity > 0 ? Core.round2(base.amount / base.quantity) : base.amount;
      base.supplier = t.supplier || "";
    } else if (t.kind === "labor") {
      base.total = Number(t.original_amount);
      base.amount = base.total;
      base.trade = t.category || "";
      base.quantity = Number(t.quantity || 0);
      base.unit = t.unit || "";
      base.rate = base.quantity > 0 ? Core.round2(base.total / base.quantity) : base.total;
    } else {
      base.amount = Number(t.original_amount);
      base.expenseType = t.category || "";
      if (t.kind === "revenue") {
        var meta = t.meta || {};
        var region = (projectRow(t.project_id) || {}).region;
        base.stream = meta.stream || (region === "USA" ? "USA Engineering Revenue" : "Iraq Engineering Revenue");
        base.jobNumber = meta.job_number || t.external_ref || "";
        base.method = meta.method || "";
        base.salesTeam = Array.isArray(meta.salesTeam) ? meta.salesTeam : [];
        base.salesman = base.salesTeam[0] && base.salesTeam[0].person || meta.salesman || "";
        base.commissionRate = base.salesTeam.length ? Number(base.salesTeam[0].rate) : Number(meta.commissionRate || 0);
      }
    }
    return base;
  }

  function applyMirrors() {
    try { if (typeof state === "undefined" || !state) return; } catch (e) { return; }
    var buckets = { funding: [], materials: [], projectLabor: [], expenses: [], revenue: [] };
    var linkedIds = new Set();
    ACCT.txns.forEach(function (t) {
      linkedIds.add(String(t.id));
      if (t.legacy_id) linkedIds.add(String(t.legacy_id));
      if (t.deleted_at) return;
      var coll = KIND_COLL[t.kind];
      if (!coll) return; // refunds/adjustments/reversals live in the summary + history, not the entry ledgers
      buckets[coll].push(mirrorTxn(t));
    });
    Object.keys(buckets).forEach(function (coll) {
      // Keep unsynced records until the ledger confirms their legacy IDs.
      // A refresh is a read and must never persist a rebuilt browser blob.
      (state[coll] || []).forEach(function (r) {
        if (!r._acctManaged && (!r.id || !linkedIds.has(String(r.id)))) buckets[coll].push(r);
      });
      buckets[coll].sort(function (a, b) { return String(b.date).localeCompare(String(a.date)); });
      state[coll] = buckets[coll];
    });
    // Latest schedule progress per project — kept in step with the portal's
    // progress field so every surface reports the same number.
    var latestProgress = {};
    ACCT.progress.forEach(function (pr) {
      var cur = latestProgress[pr.project_id];
      if (!cur || String(pr.update_date) > String(cur.update_date)
        || (String(pr.update_date) === String(cur.update_date) && String(pr.created_at) > String(cur.created_at))) {
        latestProgress[pr.project_id] = pr;
      }
    });
    // Projects: merge relational accounting fields into the blob records
    // (kept for org/permissions), and surface server-only projects.
    var removed=new Set((ACCT.audit||[]).filter(function(log){return log.record_type==="project"&&log.action==="Project Deleted"&&!projectRow(log.project_id);}).map(function(log){return log.project_id;}));
    if(removed.size)state.projects=(state.projects||[]).filter(function(p){return !removed.has(p.id);});
    var byId = {};
    (state.projects || []).forEach(function (p) { byId[p.id] = p; });
    ACCT.projects.forEach(function (ap) {
      var p = byId[ap.id];
      if (!p) { p = { id: ap.id }; state.projects.push(p); }
      p.code = ap.code || p.code; p.name = ap.name || p.name;
      p.clientName = ap.client || p.clientName;
      p.region = ap.region || p.region; p.type = ap.type || p.type;
      p.status = p.status || ap.status;
      p.currency = ap.currency || p.currency;
      p.contractValue = ap.contract_value != null ? Number(ap.contract_value) : p.contractValue;
      p.approvedBudget = ap.approved_budget != null ? Number(ap.approved_budget) : p.approvedBudget;
      p.budgetCurrency = ap.budget_currency || p.budgetCurrency;
      p.defaultFxRate = ap.default_exchange_rate != null ? Number(ap.default_exchange_rate) : null;
      p.consultancyRate = ap.fee_inherit ? Number((ACCT.settings || {}).default_fee_rate || 0) : Number(ap.fee_rate || 0);
      p.consultancyRateConfirmed = true;
      if (latestProgress[ap.id]) p.progress = Number(latestProgress[ap.id].percent) || 0;
      p._acct = ap;
      p.isSample = !!ap.is_sample;
    });
  }

  function projectRow(id) {
    for (var i = 0; i < ACCT.projects.length; i++) if (ACCT.projects[i].id === id) return ACCT.projects[i];
    return null;
  }
  function resolvedRateFor(projectId) {
    return Core.resolveRate(ACCT.settings || {}, projectRow(projectId) || {}, null);
  }
  function resolvedFeeRuleFor(projectId, kind, category) {
    return Core.resolveFeeRule(ACCT.settings || {}, projectRow(projectId) || {}, kind, category, null);
  }

  /* ---------------- boot / refresh ---------------- */
  var currentSectionKeeper = null;
  function keepContext() {
    currentSectionKeeper = {
      section: typeof activeSection !== "undefined" ? activeSection : null,
      project: window.xProject || null,
      tab: window.xTab || null,
    };
  }
  function restoreContext() {
    try {
      var pid=window.xProject, section=typeof activeSection!=="undefined"?activeSection:null;
      // Explicit navigation clears the detail marker. A later refresh must
      // not reopen the previous project or overwrite a newer project choice.
      if (pid && section==="projects" && typeof window.openProjectDetail==="function" && projectRow(pid) && visibleProject(pid)) {
        window.openProjectDetail(pid,window.xTab||"summary");
      } else {
        window.xProject=null;window.xTab=null;
        if(typeof render==="function")render();
      }
    } catch (e) { window.xProject=null;window.xTab=null;try { render(); } catch (_) {} }
  }

  var bootstrapRequest = 0;
  /* ============================================================
     THE authoritative financial model (backend migration 008).

     One backend calculation feeds every accounting surface. The
     engine's own xTotals() and totals() are replaced by thin
     readers over the cached server figures, so the project
     summary, project cards, client statement, funding statement,
     reports, dashboard, charts, receipts and every export can no
     longer disagree with each other.

     Two things this fixes, precisely:
       * Client construction funding is money held FOR the project.
         It is never Larsa revenue, and company profit is never
         "funding minus construction spending".
       * "Actual spending" is the project's real construction cost.
         It no longer depends on a payment-source label that
         server-side records do not carry, which is why the client
         statement used to read 0 while approved spending existed.
     ============================================================ */
  var FIN = { byProject: {}, company: null, loadedAt: 0 };
  var financialRequest = 0;
  ACCT.fin = FIN;

  function loadFinancials(then) {
    var request = ++financialRequest;
    return rpc("acct_company_financials", { p_project_ids: null, p_region: null })
      .then(function (co) {
        if (!co || !Array.isArray(co.rows)) throw new Error("Invalid financial summary");
        if (request === financialRequest) {
          FIN.company = co;
          FIN.byProject = Object.create(null);
          co.rows.forEach(function (row) { FIN.byProject[row.project_id] = row; });
          FIN.loadedAt = Date.now();
        }
        return true;
      })
      .catch(function (e) { console.warn("[acct-cloud] financials:", e); return false; })
      .then(function (loaded) { if (then) then(); return loaded; });
  }
  ACCT.reloadFinancials = loadFinancials;
  /* Exposed so the parent app can re-project the cloud ledgers into the
     in-memory state after it re-reads the shared blob on a remote change —
     replacing `state` wholesale would otherwise wipe these derived rows
     until the next cloud event, which showed as chart bars flipping
     between real values and zero. */
  ACCT.applyMirrors = applyMirrors;

  function visibleProject(pid) {
    return typeof window.__larsaCanProject !== "function" || window.__larsaCanProject(pid);
  }
  function finFor(pid) { return visibleProject(pid) ? FIN.byProject[pid] || null : null; }
  /* USD and IQD are separate snapshots. Neither can be recovered from
     the rounded total of the other currency. */
  function finUsd(node, key) {
    if (!node) return 0;
    var v = node[key + "_usd"];
    return typeof v === "number" ? v : Number(v || 0);
  }
  function finIqd(node, key) {
    if (!node) return 0;
    var v = node[key + "_iqd"];
    return typeof v === "number" ? v : Number(v || 0);
  }

  function portfolioSum(rows, read, group, basis, key) {
    return Core.round2(rows.reduce(function (sum, row) {
      var block = row[group] || {};
      return sum + read(basis ? block[basis] : block, key);
    }, 0));
  }

  /* Replace the engine's per-project totals with the server's. Every
     field the old function returned is still returned, plus the
     approved/working pair the corrected model requires. */
  var origXTotals = null;
  function wrapTotals() {
    if (origXTotals || typeof window.xTotals !== "function") return;
    origXTotals = window.xTotals;
    window.xTotals = function (pid) {
      var base = origXTotals.apply(this, arguments);
      var row = ACCT.on ? finFor(pid) : null;
      if (!row) return base;
      var cf = row.client_funds || {}, ap = cf.approved || {}, wk = cf.working || {},
          pn = cf.pending || {}, co = row.company || {};
      function amounts(read) {
        var total = read(ap, "construction_cost"), fee = read(ap, "initial_fee");
        var balance = read(ap, "remaining_balance"), pending = read(pn, "construction_cost");
        var netFunding = read(ap, "net_construction_funding");
        var projectFee = Core.round2(read(ap, "total_used") - total - fee);
        var refunded = read(cf, "refunded_principal_to_date");
        var companyNet = read(co, "company_net_profit"), direct = read(co, "company_expenses");
        return {
          gross: read(ap, "gross_funding"), fee: fee, netFunding: netFunding,
          mat: read(ap, "materials"), lab: read(ap, "labor"), exp: read(ap, "other_costs"),
          total: total, clientSpent: total, pending: pending, balance: balance,
          projectFee: projectFee, refunded: refunded, adjustments: read(cf, "adjustments"),
          approvedCost: total, workingCost: read(wk, "construction_cost"), pendingCost: pending,
          approvedBalance: balance, workingBalance: read(wk, "remaining_balance"),
          larsaRevenue: read(co, "larsa_revenue"), revenue: read(co, "engineering_revenue"),
          consultancy: read(co, "consultancy_fee_revenue"),
          companyNet: companyNet, companyExpenses: direct, direct: direct, result: companyNet,
        };
      }
      var out = Object.assign({}, base, amounts(finUsd), {
        reliability: (row.review || {}).status || "green",
        reliabilityLabel: (row.review || {}).label || "",
        unapprovedEntries: (row.review || {}).unapproved_entries || 0,
        _authoritative: true,
        _iqd: amounts(finIqd),
      });
      return out;
    };
  }

  /* Company-wide totals: client funds held are reported as client
     funds, never folded into revenue or profit. */
  var origCompanyTotals = null;
  function wrapCompanyTotals() {
    if (origCompanyTotals || typeof window.totals !== "function") return;
    origCompanyTotals = window.totals;
    window.totals = function () {
      var base = origCompanyTotals.apply(this, arguments);
      var co = ACCT.on ? FIN.company : null;
      if (!co) return base;
      var rows = co.rows.filter(function (row) { return visibleProject(row.project_id); });
      function amounts(local, read) {
        var company = function (key) { return portfolioSum(rows, read, "company", null, key); };
        var client = function (basis, key) { return portfolioSum(rows, read, "client_funds", basis, key); };
        // The server net already deducts posted project expenses and fee
        // refunds. Only costs outside that ledger remain to be deducted.
        var additional = Core.round2(local.larsaCosts - local.bookedCosts);
        var costs = Core.round2(company("company_expenses") + additional);
        var revenue = company("larsa_revenue"), fees = company("consultancy_fee_revenue");
        var engineering = Core.round2(company("engineering_revenue") + company("other_revenue"));
        var projectSpend = client("approved", "construction_cost");
        var withheld = client("approved", "initial_fee");
        return Object.assign({}, local, {
          fees: fees, rev: engineering, realRevenue: revenue, withheld: withheld,
          contractRevenue: Core.round2(revenue - engineering - fees),
          opEx: Core.round2(costs - local.payroll - local.commissions),
          larsaCosts: costs, net: Core.round2(company("company_net_profit") - additional),
          feeRefunds: company("fee_refunds_reversals"),
          fundingGross: client("approved", "gross_funding"),
          netConstruction: client("approved", "net_construction_funding"),
          constructionSpend: projectSpend, projExp: projectSpend,
          projectFee: Core.round2(client("approved", "total_used") - projectSpend - withheld),
          refunded: client(null, "refunded_principal_to_date"),
          adjustments: client(null, "adjustments"),
          constructionSpendWorking: client("working", "construction_cost"),
          fundsHeld: client("approved", "remaining_balance"),
          fundsHeldWorking: client("working", "remaining_balance"),
        });
      }
      var review = rows.length === co.rows.length ? co.review || {} : {
        status: Core.aggregateStatus(rows.map(function (row) {
          var status = (row.review || {}).status;
          return status === "red" ? "needs_correction" : status === "yellow" ? "pending_review" : "approved";
        })),
      };
      return Object.assign(amounts(base, finUsd), {
        _iqd: amounts(base._iqd, finIqd),
        reliability: review.status || "green",
        reliabilityLabel: review.label || "",
        _authoritative: true,
      });
    };
  }

  function bootstrap(then) {
    var request = ++bootstrapRequest;
    ACCT.trendSource = null;
    return rpc("acct_get_bootstrap", { p_audit_limit: 300 }).then(function (b) {
      if (request !== bootstrapRequest) return false;
      if (!b || !Array.isArray(b.projects) || !Array.isArray(b.transactions)) throw new Error("Incomplete accounting ledger response");
      ACCT.settings = b.settings || null;
      ACCT.projects = b.projects || [];
      ACCT.txns = b.transactions || [];
      ACCT.fees = b.fee_ledger || [];
      ACCT.refunds = b.refund_settlements || [];
      ACCT.progress = b.progress || [];
      ACCT.approvals = b.approvals || [];
      ACCT.review = b.review_queue || [];
      ACCT.audit = b.audit_recent || [];
      ACCT.archives = b.archives || [];
      ACCT.receipts = b.receipts || [];
      ACCT.permissions = b.permissions || [];
      ACCT.on = true;
      ACCT.lastError = "";
      applyMirrors();
      ACCT.trendSource = {txns:ACCT.txns,actor:engineUser(),projects:ACCT.projects};
      var email = (actor().email || "").toLowerCase();
      var payrollRefresh = Promise.resolve();
      if (email) {
        rpc("acct_is_platform_admin", { admin_email: email })
          .then(function (v) { ACCT.isPlatformAdmin = v === true; })
          .catch(function () {});
        payrollRefresh = rpc("acct_get_my_permissions", { p_email: email, p_role: actor().role || "" })
          .then(function (p) {
            if (request !== bootstrapRequest || email !== myEmailLc()) return;
            ACCT.myPerms = p || null;
            if (typeof activeSection !== "undefined" && activeSection === "payroll") return payLoadAdmin();
          })
          .catch(function () {});
      }
      return Promise.all([loadFinancials(), payrollRefresh]).then(function ([loaded]) {
        if (request !== bootstrapRequest) return false;
        if (then) then();
        else { try { render(); } catch (e) {} }
        return loaded;
      });
    }).catch(function (err) {
      if (request !== bootstrapRequest) return false;
      ACCT.lastError = String(err && err.message || err);
      console.warn("[acct-cloud] bootstrap failed — engine stays on local cache:", err);
      return false;
    });
  }

  function refresh(keep) {
    if (keep !== false) keepContext();
    return bootstrap(function () { restoreContext(); });
  }

  // The shell's small Refresh button asks for the live accounting ledger
  // only when this engine is open. It keeps the current section and never
  // writes, imports, or changes any account records.
  ACCT.manualRefresh = function () {
    keepContext();
    return bootstrap(function () { restoreContext(); });
  };

  function blobHasAccountingData() {
    try {
      return ["funding", "materials", "projectLabor", "expenses", "revenue"].some(function (c) {
        return (state[c] || []).some(function (r) { return !r._acctManaged; });
      }) && (state.projects || []).length > 0;
    } catch (e) { return false; }
  }

  function emptySharedLedger() { return ACCT.on && !ACCT.projects.length && !ACCT.txns.length; }

  var onboardingWrite = false;
  window.acctInitializeLedger = function (importLegacy) {
    if (onboardingWrite || !emptySharedLedger() || !actor().email || !canWriteAcct()) return;
    if (importLegacy !== blobHasAccountingData()) return;
    if (!importLegacy && (ACCT.settings || {}).sample_state !== "never_seeded") return;
    var confirmed = importLegacy
      ? confirm(TT("Import the existing local accounting records into the shared ledger?", "هل تريد استيراد سجلات المحاسبة المحلية إلى الدفتر المشترك؟"))
      : confirm(TT("Add sample records to this empty shared ledger?", "هل تريد إضافة سجلات تجريبية إلى هذا الدفتر المشترك الفارغ؟"));
    if (!confirmed) return;
    var args = { actor: actor() };
    if (importLegacy) {
      args.blob = { settings: { rate: (state.settings || {}).rate || 1310 }, projects: state.projects || [] };
      Object.keys(COLL_KIND).forEach(function (coll) {
        args.blob[coll] = (state[coll] || []).filter(function (r) { return !r._acctManaged; });
      });
    }
    onboardingWrite = true;
    return rpc(importLegacy ? "acct_import_legacy" : "acct_seed_sample_data", args)
      .then(function (r) {
        if (!(r && r.ok)) throw new Error((r || {}).error || TT("The ledger was unchanged.", "لم تتغير سجلات الدفتر."));
        if (importLegacy) toast4(TT("Local accounting records imported.", "تم استيراد السجلات المحاسبية المحلية.") + (r.review ? " " + r.review + TT(" sent to review.", " أُرسلت للمراجعة.") : ""));
        refresh();
      })
      .catch(function (e) { toast4(String(e.message || e)); })
      .finally(function () { onboardingWrite = false; });
  };

  /* ---------------- protected-action + code modal ---------------- */
  function b64bytes(s) { return Uint8Array.from(atob(s), function (c) { return c.charCodeAt(0); }); }
  function bytesb64(a) { return btoa(String.fromCharCode.apply(null, a)); }
  function verifyLocalPassword(password) {
    var email = (actor().email || "").toLowerCase();
    var rows = [];
    try { rows = rows.concat((state.users || [])); } catch (e) {}
    try {
      var staff = JSON.parse(localStorage.getItem("larsaStaffV8") || "null");
      if (staff && Array.isArray(staff.users)) rows = rows.concat(staff.users);
    } catch (e) {}
    var row = rows.filter(function (u) { return String(u.email || "").toLowerCase() === email; })[0];
    if (!row) return Promise.resolve(null); // unverifiable locally → email code remains the enforced factor
    if (row.passHash && row.passSalt && window.crypto && crypto.subtle) {
      return crypto.subtle.importKey("raw", new TextEncoder().encode(String(password)), "PBKDF2", false, ["deriveBits"])
        .then(function (key) {
          return crypto.subtle.deriveBits(
            { name: "PBKDF2", hash: "SHA-256", salt: b64bytes(row.passSalt), iterations: Number(row.passIterations) || 210000 },
            key, 256);
        })
        .then(function (bits) { return bytesb64(new Uint8Array(bits)) === row.passHash; })
        .catch(function () { return null; });
    }
    var plain = row.pass || row.password;
    if (plain) return Promise.resolve(String(plain) === String(password));
    return Promise.resolve(null);
  }

  /* The full §15 workflow: reason → fresh password → emailed code →
     pending approval request for the Platform Super Admin. */
  function protectedActionModal(action, title, projectId, payload, impactHint) {
    var root = document.getElementById("modalRoot");
    if (!root) return;
    var a = actor();
    root.innerHTML =
      '<div class="modal-back" onclick="if(event.target===this)closeEditor()"><div class="modal">' +
      '<div class="modal-head"><h3>' + esc4(title) + "</h3><button class=\"mini\" onclick=\"closeEditor()\">✕</button></div>" +
      '<div class="modal-body">' +
      '<p class="muted small">' + TT("This is a protected accounting action. It needs your password, a fresh code emailed to ", "هذا إجراء محاسبي محمي. يتطلب كلمة المرور ورمزاً جديداً يُرسل إلى ") + esc4(a.email) +
      TT(", and Platform Super Admin approval before anything is executed.", "، وموافقة مشرف المنصة قبل تنفيذ أي شيء.") + "</p>" +
      (impactHint ? '<div class="preview">' + impactHint + "</div>" : "") +
      '<div class="form-grid">' +
      '<div class="field wide"><label>' + TT("Reason (required)", "السبب (إلزامي)") + '</label><textarea id="acct_reason"></textarea></div>' +
      '<div class="field"><label>' + TT("Your password", "كلمة المرور") + '</label><input id="acct_pw" type="password" autocomplete="current-password"></div>' +
      '<div class="field"><label>' + TT("Email code", "رمز البريد") + '</label><div style="display:flex;gap:6px"><input id="acct_code" inputmode="numeric" maxlength="8" placeholder="——————">' +
      '<button class="btn sm ghost" id="acct_sendcode" type="button">' + TT("Send code", "إرسال الرمز") + "</button></div></div>" +
      '</div><div id="acct_prot_msg" class="muted small"></div></div>' +
      '<div class="modal-foot"><button class="btn ghost" onclick="closeEditor()">' + TT("Cancel", "إلغاء") + "</button>" +
      '<button class="btn" id="acct_prot_go">' + TT("Submit for approval", "إرسال للموافقة") + "</button></div></div></div>";
    document.body.classList.add("modal-open");
    var msg = function (t) { var el = document.getElementById("acct_prot_msg"); if (el) el.textContent = t; };
    document.getElementById("acct_sendcode").onclick = function () {
      msg(TT("Sending code to ", "جارٍ إرسال الرمز إلى ") + a.email + "…");
      edgeFn("auth-code", { op: "send", email: a.email, purpose: "verify", name: a.name }).then(function (r) {
        msg(r && r.ok ? TT("Code sent — check your inbox.", "تم إرسال الرمز — تفقد بريدك.") : String((r && r.error) || TT("Could not send the code.", "تعذر إرسال الرمز.")));
      });
    };
    document.getElementById("acct_prot_go").onclick = function () {
      var reason = (document.getElementById("acct_reason").value || "").trim();
      var pw = document.getElementById("acct_pw").value || "";
      var code = (document.getElementById("acct_code").value || "").trim();
      if (!reason) { msg(TT("A reason is required.", "السبب إلزامي.")); return; }
      if (!code) { msg(TT("Enter the emailed code.", "أدخل الرمز المُرسل بالبريد.")); return; }
      verifyLocalPassword(pw).then(function (ok) {
        if (ok === false) { msg(TT("That password does not match your account.", "كلمة المرور غير مطابقة.")); return; }
        msg(TT("Submitting…", "جارٍ الإرسال…"));
        rpc("acct_request_protected", {
          actor: a, p_code: code, p_action: action,
          p_project_id: projectId || null, p_payload: payload || {}, p_reason: reason,
        }).then(function (r) {
          try { closeEditor(); } catch (e) {}
          toast4(TT("Request submitted — awaiting Platform Super Admin approval.", "تم إرسال الطلب — بانتظار موافقة مشرف المنصة."));
          refresh();
        }).catch(function (e) { msg(String(e.message || e)); });
      });
    };
  }
  window.acctProtectedAction = protectedActionModal;

  function approvalCodeModal(req, approve) {
    var root = document.getElementById("modalRoot");
    if (!root) return;
    var a = actor();
    root.innerHTML =
      '<div class="modal-back" onclick="if(event.target===this)closeEditor()"><div class="modal">' +
      '<div class="modal-head"><h3>' + (approve ? TT("Approve", "الموافقة على") : TT("Reject", "رفض")) + " — " + esc4(req.action) + "</h3><button class=\"mini\" onclick=\"closeEditor()\">✕</button></div>" +
      '<div class="modal-body"><div class="preview"><b>' + TT("Requested by", "مقدم الطلب") + ":</b> " + esc4(req.requester_email) +
      "<br><b>" + TT("Reason", "السبب") + ":</b> " + esc4(req.reason || "") +
      "<br><b>" + TT("Impact", "الأثر") + ":</b> <code style=\"font-size:11px\">" + esc4(JSON.stringify(req.impact || {})) + "</code></div>" +
      '<div class="form-grid"><div class="field"><label>' + TT("Email code", "رمز البريد") + '</label><div style="display:flex;gap:6px"><input id="acct_ap_code" maxlength="8">' +
      '<button class="btn sm ghost" id="acct_ap_send" type="button">' + TT("Send code", "إرسال الرمز") + '</button></div></div>' +
      '<div class="field wide"><label>' + TT("Note", "ملاحظة") + '</label><input id="acct_ap_note"></div></div>' +
      '<div id="acct_ap_msg" class="muted small"></div></div>' +
      '<div class="modal-foot"><button class="btn ghost" onclick="closeEditor()">' + TT("Cancel", "إلغاء") + "</button>" +
      '<button class="btn" id="acct_ap_go">' + (approve ? TT("Approve & Execute", "موافقة وتنفيذ") : TT("Reject", "رفض")) + "</button></div></div></div>";
    document.body.classList.add("modal-open");
    var msg = function (t) { var el = document.getElementById("acct_ap_msg"); if (el) el.textContent = t; };
    document.getElementById("acct_ap_send").onclick = function () {
      msg(TT("Sending code…", "جارٍ إرسال الرمز…"));
      edgeFn("auth-code", { op: "send", email: a.email, purpose: "verify", name: a.name }).then(function (r) {
        msg(r && r.ok ? TT("Code sent.", "تم الإرسال.") : String((r && r.error) || "error"));
      });
    };
    document.getElementById("acct_ap_go").onclick = function () {
      var code = (document.getElementById("acct_ap_code").value || "").trim();
      if (!code) { msg(TT("Enter the emailed code.", "أدخل الرمز.")); return; }
      msg(TT("Working…", "جارٍ التنفيذ…"));
      rpc("acct_decide_approval", {
        actor: a, p_code: code, p_request_id: req.id, p_approve: !!approve,
        p_note: document.getElementById("acct_ap_note").value || null,
      }).then(function (r) {
        try { closeEditor(); } catch (e) {}
        toast4(r && r.status === "executed" ? TT("Approved and executed.", "تمت الموافقة والتنفيذ.")
          : r && r.status === "rejected" ? TT("Rejected.", "تم الرفض.")
          : TT("Finished with status: ", "انتهى بحالة: ") + ((r && r.status) || "?"));
        refresh();
      }).catch(function (e) { msg(String(e.message || e)); });
    };
  }
  window.acctDecide = function (reqId, approve) {
    var req = ACCT.approvals.filter(function (x) { return x.id === reqId; })[0];
    if (req) approvalCodeModal(req, approve);
  };

  /* ---------------- write interception ---------------- */
  var transactionDrafts = new WeakMap();
  function readModalTxn(coll) {
    var g = function (k) { var el = document.getElementById("ed_" + k); return el ? (el.type === "checkbox" ? el.checked : el.value) : null; };
    var n = function (k) { var v = g(k); return v == null || v === "" ? null : Number(v); };
    var kind = COLL_KIND[coll];
    var qty = n("quantity");
    var unitAmount = coll === "materials" ? n("unitPrice") : coll === "projectLabor" ? n("rate") : null;
    var amount = unitAmount == null ? n("amount") : Core.moneyProduct(qty == null ? 1 : qty, unitAmount);
    var status = LEGACY_TO_STATUS[g("status")] || "pending";
    var fxEl = document.getElementById("ed_fxRate");
    var fxVal = fxEl ? Number(fxEl.value) : null;
    var prefilled = fxEl ? Number(fxEl.getAttribute("data-acct-prefill") || "0") : 0;
    var txn = {
      project_id: g("projectId"),
      kind: kind,
      category: g("materialCategory") || g("category") || g("expenseType") || g("fundingSource") || g("trade") || null,
      description: g("itemName") || g("description") || g("notes") || null,
      supplier: null,
      quantity: qty,
      unit: g("unit"),
      amount: amount,
      currency: (g("currency") || "IQD").toUpperCase(),
      date: g("date") || null,
      status: status,
      payment_source: g("paymentSource") || null,
      external_ref: g("invoiceNumber") || g("referenceNumber") || null,
    };
    if (kind === "funding") {
      // Receipt issuance freezes these keys on the server. Omit fields that
      // are absent from the form so an edit cannot erase archived metadata.
      txn.meta = {};
      ["payerName", "method", "receivedBy", "referenceNumber"].forEach(function (key) {
        var value = g(key);
        if (value !== null) txn.meta[key] = value.trim() || null;
      });
    }
    if (kind === "revenue") {
      txn.meta = { stream: g("stream") || null };
      if (g("jobNumber") !== null) txn.meta.job_number = g("jobNumber").trim() || null;
      if (g("method") !== null) txn.meta.method = g("method") || null;
      // Preserve the declaration on the sale. Never post a second commission
      // or mark one payable as a side effect of refreshing a revenue record.
      if (document.getElementById("ed_salesTeam") && typeof edReadSalesTeam === "function") {
        var team = edReadSalesTeam();
        if (team.some(function (s) { return !Number.isFinite(s.rate) || s.rate < 0; })) {
          txn.__invalid = TT("Enter a valid commission rate.", "أدخل نسبة عمولة صحيحة.");
        }
        txn.meta.salesTeam = team;
        txn.meta.salesman = team.length ? team[0].person : null;
        txn.meta.commissionRate = team.length ? team[0].rate : 0;
      }
    }
    try {
      var supEl = document.getElementById("ed_supplierId");
      if (supEl && supEl.selectedIndex >= 0) txn.supplier = supEl.options[supEl.selectedIndex].text;
    } catch (e) {}
    // Exchange-rate: only an actual change from the prefilled default is an override.
    if (unitAmount != null && qty != null && (!Number.isFinite(qty) || qty <= 0)) {
      txn.__invalid = TT("Enter a positive quantity.", "أدخل كمية موجبة.");
    }
    if (fxEl && fxEl.value !== "" && (!Number.isFinite(fxVal) || fxVal <= 0)) {
      txn.__invalid = TT("Enter a positive exchange rate.", "أدخل سعر صرف موجبًا.");
    } else if (fxVal > 0 && (!prefilled || Math.abs(fxVal - prefilled) > 1e-9)) {
      txn.exchange_rate = fxVal;
    }
    // Fee override panel (authorized users only; rendered by decorateModal).
    var ovOn = document.getElementById("acct_fee_ov_on");
    if (ovOn && ovOn.checked) {
      if (coll === "funding" && document.getElementById("acct_fee_panel")?.dataset?.acctNewFunding === "1" && (ovOn.dataset.acctFundingInvalidated === "1" || ovOn.dataset.acctFundingScope !== JSON.stringify([txn.project_id,txn.kind,txn.category]))) {
        txn.__invalid = txn.__invalid || TT("Review the fee override for this project: turn it off, then enable and review it again.", "راجع تجاوز الأتعاب لهذا المشروع: ألغِ تفعيله ثم فعّله وراجعه مجدداً.");
      }
      var method = (document.getElementById("acct_fee_method") || {}).value || "percentage";
      txn.fee_override = {
        method: method,
        rate: Number((document.getElementById("acct_fee_rate") || {}).value || 0) / 100,
        fixed: Number((document.getElementById("acct_fee_fixed") || {}).value || 0),
        treatment: (document.getElementById("acct_fee_treatment") || {}).value || undefined,
        waiver_reason: String((document.getElementById("acct_fee_waiver") || {}).value || "").trim(),
      };
      /* The label has said "required when waiving" all along — this is the
         code that finally means it. A waived fee with no reason is how an
         8,000,000 IQD charge quietly disappears without an audit trail. */
      if (method === "waived" && !txn.fee_override.waiver_reason) {
        txn.__invalid = TT("Add the waiver reason — a waived consultancy fee must say why.",
          "أضف سبب الإعفاء — إعفاء أتعاب الاستشارة يجب أن يوضح السبب.");
      }
    } else if (coll === "funding" && g("waived") === true) {
      var waiverNote = String(g("notes") || "").trim();
      txn.fee_override = { method: "waived", waived: true, waiver_reason: waiverNote };
      if (!waiverNote) {
        txn.__invalid = TT("Add the waiver reason in Notes — a waived consultancy fee must say why.",
          "أضف سبب الإعفاء في الملاحظات — إعفاء أتعاب الاستشارة يجب أن يوضح السبب.");
      }
    }
    return txn;
  }


  /* ======================================================================
     Payroll bridge.

     Payroll, commissions and employee records used to live only in this
     browser's blob. They now have an authoritative home, and this is the
     path to it: every save here also writes the backend record, and the
     backend is what My Pay reads. Nothing is mirrored twice — the local row
     keeps the returned server ids so a second save updates rather than
     duplicates, and a salary becomes a company expense exactly once, when
     the run is approved, server-side.
     ====================================================================== */
  var PAY = { on: false, employees: [], periods: [], commissions: [], mapping: [], hr: [] };

  // The accounting document is shared more widely than payroll. Keep a
  // session-only overlay for verified reads, including editor clones. A
  // normal save must retain the original local row, never the overlay.
  var payOriginals = { payroll: new Map(), employees: new Map() };
  function payOverlay(collection, row, fields) {
    var id = fields.id;
    if (!row || !row._payrollView) payOriginals[collection].set(id, row ? Object.assign({}, row) : null);
    var target = row || {};
    Object.assign(target, fields, { _payrollView: true });
    if (!row) state[collection].push(target);
  }

  function localPayrollRows(source, key) {
    return (source[key] || []).flatMap(function (row) {
      if (!row._payrollView) return [row];
      var before = payOriginals[key].get(row.id);
      return before ? [before] : [];
    });
  }

  ACCT.storageProjection = function (source, previous) {
    var out = Object.assign({}, source);
    Object.keys(payOriginals).forEach(function (key) {
      if (Array.isArray(source[key])) out[key] = localPayrollRows(source, key);
    });
    // Payroll expense mirrors can include the employee email, period and
    // description. These mirrors are regenerated by the ledger on refresh.
    var payrollExpense = function (r) { return r._acctManaged && r._acct?.meta?.payroll_item_id; };
    if (source.expenses?.some(payrollExpense)) {
      var prior = new Map(((previous && JSON.parse(previous)?.expenses) || []).map(function (r) { return [r.id, r]; }));
      out.expenses = source.expenses.flatMap(function (r) {
        if (!payrollExpense(r)) return [r];
        var old = prior.get(r.id) || (r._acct.legacy_id && prior.get(r._acct.legacy_id));
        return old ? [old] : [];
      });
    }
    return out;
  };

  function releasePayrollView() {
    if (!PAY.viewer || (PAY.viewer === myEmailLc() && ACCT.payrollPermitted("payroll_view_all") &&
        (typeof can !== "function" || can("view", "payroll")))) return;
    Object.keys(payOriginals).forEach(function (key) {
      if (Array.isArray(state[key])) state[key] = localPayrollRows(state, key);
      payOriginals[key].clear();
    });
    if (typeof coll0 !== "undefined" && ["payroll", "employees"].includes(coll0) && typeof closeEditor === "function") {
      closeEditor();
    }
    PAY = { on: false, request: (PAY.request || 0) + 1, employees: [], periods: [], commissions: [], mapping: [] };
  }
  ACCT.canUsePayrollView = function () { return PAY.on && PAY.viewer === myEmailLc(); };

  var payInFlight = new Set();
  var payStatuses = {
    draft: "Draft", pending_approval: "Pending Manager Approval", approved: "Approved", rejected: "Rejected",
    paid: "Paid", partially_paid: "Partially Paid", scheduled: "Scheduled", reversed: "Reversed", void: "Void",
  };
  var payFields = [
    "payType", "regularHours", "regularRate", "baseSalary", "overtimeHours", "overtimeRate", "bonus", "allowances",
    "reimbursement", "federalWithholding", "socialSecurityEmployee", "medicareEmployee", "additionalMedicareEmployee",
    "stateTaxEmployee", "otherEmployeeDeductions", "employerSocialSecurity", "employerMedicare", "federalUnemployment",
    "stateUnemployment", "workersComp", "otherEmployerCost", "paymentMethod", "checkOrTransactionRef", "projectId",
    "notes", "taxState", "taxWarning", "calculationMode", "fxRate",
  ];
  function payDetails(row) {
    var result = {};
    payFields.forEach(function (key) {
      if (["number", "string"].includes(typeof row[key])) result[key] = row[key];
    });
    return result;
  }

  ACCT.payrollBusy = function (id) { return payInFlight.has(id); };
  ACCT.payrollPermitted = function (key) {
    if (!ACCT.myPerms && ["Accountant", "Payroll Accountant"].includes(actor().role)) {
      return ["payroll_manage", "payroll_view_all", "payroll_pay", "payroll_publish"].includes(key);
    }
    return myPerm(key);
  };

  function payBindPeriod(row, period) {
    if (period.exchange_rate > 0) row.fxRate = period.exchange_rate;
    Object.assign(row, {
      serverPeriodId: period.id, serverPayrollVersion: period.updated_at, employeeEmail: period.employee_email,
      status: payStatuses[period.status], createdBy: period.created_by_email, createdAt: period.created_at,
      submittedBy: period.submitted_by || "", submittedAt: period.submitted_at || "",
      approvedBy: period.approved_by || "", approvedAt: period.approved_at || "", payrollSyncPending: false,
    });
  }

  // Rebuild only linked single-employee runs. Native portal batches have no
  // editor row. A local draft awaiting confirmation must survive a refresh.
  function payReadPeriod(period, replaceLocal) {
    if (!period.legacy_id || !/^[a-zA-Z0-9_-]+$/.test(period.legacy_id) || !period.employee_email ||
        !period.updated_at || !period.details || !payStatuses[period.status] || payInFlight.has(period.legacy_id)) return;
    var row = state.payroll.find(function (r) { return r.id === period.legacy_id; });
    if (row && ((row.serverPeriodId && row.serverPeriodId !== period.id) ||
        (row.payrollSyncPending && replaceLocal !== true))) return;
    var emp = PAY.employees.find(function (e) { return e.email === period.employee_email; });
    if (!emp) return;
    var employee = state.employees.find(function (e) {
      return String(e.email || "").trim().toLowerCase() === emp.email;
    });
    var snapshot = Object.assign(payDetails(period.details), {
      id: period.legacy_id, employeeId: employee ? employee.id : emp.id, employee: emp.full_name,
      periodStart: period.period_start, periodEnd: period.period_end, payDate: period.pay_date || period.period_end,
      currency: period.currency, region: period.region, serverPaymentId: period.payment_id || null,
    });
    payBindPeriod(snapshot, period);
    // Approval and payment always use the amounts computed from shared items.
    if (![period.gross_pay, period.net_pay, period.total_company_cost].every(Number.isFinite)) return;
    snapshot.regularPay = Core.round2((snapshot.regularHours || 0) * (snapshot.regularRate || 0));
    snapshot.overtimePay = Core.round2((snapshot.overtimeHours || 0) * (snapshot.overtimeRate || 0));
    snapshot.grossPay = snapshot.gross = period.gross_pay;
    snapshot.netPay = snapshot.net = period.net_pay;
    snapshot.totalCompanyCost = period.total_company_cost;
    snapshot.totalEmployeeDeductions = snapshot.deductions = Core.round2(snapshot.grossPay - snapshot.netPay);
    snapshot.totalEmployerTaxes = Core.round2(snapshot.totalCompanyCost - snapshot.grossPay);
    if (typeof xVisible === "function" && !xVisible(snapshot)) return;
    if (!employee) {
      payOverlay("employees", null, { id: emp.id, serverEmployeeId: emp.id, name: emp.full_name, email: emp.email,
        payrollRegion: emp.region, currency: emp.salary_currency, paySchedule: emp.pay_schedule, active: emp.active });
    }
    payOverlay("payroll", row, snapshot);
    return true;
  }

  function payReadCommissions(commissions) {
    // Never infer a payroll link from an amount or a name. Only refresh
    // commissions already linked to a matching, authoritative payroll ID.
    var byId = new Map(commissions.map(function (record) { return [record.id,record]; }));
    (state.commissions || []).forEach(function (row) {
      var saved = row.serverCommissionId && byId.get(row.serverCommissionId);
      if (!saved || !saved.status || saved.original_currency !== (row.currency || "USD") ||
          Number(saved.original_amount) !== Number(row.due)) return;
      if (saved.status === "paid") row.paid = row.due;
      else if (row.serverCommissionStatus === "paid") row.paid = 0;
      row.serverCommissionStatus = saved.status;
      row.status = payStatuses[saved.status] || (saved.status === "pending_review" ? "Pending" : saved.status);
    });
  }

  async function payLoadAdmin() {
    releasePayrollView();
    var email = myEmailLc();
    if (!ACCT.on || !email || !ACCT.payrollPermitted("payroll_view_all") ||
        (typeof can === "function" && !can("view", "payroll"))) return false;
    PAY.viewer = email;
    var request = PAY.request = (PAY.request || 0) + 1;
    try {
      var b = await rpc("pay_admin_overview", { actor: actor(), p_limit: 1000 });
      if (request !== PAY.request || email !== myEmailLc() || !b || !b.ok) return false;
      PAY.on = true;
      PAY.employees = b.employees || [];
      PAY.periods = b.periods || [];
      PAY.commissions = b.commissions || [];
      payReadCommissions(PAY.commissions);
      PAY.mapping = b.mapping_queue || [];
      PAY.periods.forEach(function (period) { payReadPeriod(period); });
      return true;
    } catch (err) {
      if (request === PAY.request) {
        PAY.on = false;
        toast4(TT("Shared payroll could not be refreshed. ", "تعذّر تحديث الرواتب المشتركة. ") + err.message);
      }
      return false;
    }
  }

  // A failed response can mean the server already saved this reference.
  // Reloading is explicit so a competing edit cannot erase the local draft.
  ACCT.reloadPayrollDraft = async function (id) {
    var row = state.payroll.find(function (r) { return r.id === id; });
    if (!row || !row.payrollSyncPending || !payrollCan(row, "sync") || !await payLoadAdmin()) return false;
    var period = PAY.periods.find(function (p) { return p.legacy_id === id; });
    if (!period) {
      toast4(TT("No shared copy found. Retry syncing this draft.", "لم يتم العثور على نسخة مشتركة. أعد مزامنة المسودة."));
      return false;
    }
    if (!state.payroll.includes(row) || !row.payrollSyncPending || !payrollCan(row, "sync")) return false;
    if (!confirm(period.period_no + " · " + period.employee_email + " · " + nmoney(period.net_pay, period.currency) + "\n" +
        TT("Replace your unsynced draft with this shared record? Local changes will be discarded.",
          "استبدال المسودة غير المتزامنة بهذا السجل المشترك؟ سيتم تجاهل التغييرات المحلية."))) return false;
    if (!payReadPeriod(period, true)) return false;
    // The user accepted the shared copy. Do not resurrect the retry flag
    // next time, or copy any new payroll figures into the legacy document.
    var local = payOriginals.payroll.get(id);
    if (local) local.payrollSyncPending = false;
    var saved = save();
    render();
    return saved;
  };

  function payEmployeeEmail(row) {
    if (!row) return "";
    var direct = String(row.email || row.employeeEmail || "").trim().toLowerCase();
    if (direct.indexOf("@") > 0) return direct;
    // The engine stores an employee id on a payroll row; resolve it through
    // the local employee list, and fall back to the roster by name.
    var emp = null;
    try {
      emp = (state.employees || []).filter(function (e) {
        return e.id === (row.employeeId || row.employee_id);
      })[0] || null;
    } catch (e) {}
    if (emp && emp.email) return String(emp.email).trim().toLowerCase();
    var name = String((emp && emp.name) || row.person || row.employee || "").trim().toLowerCase();
    if (!name) return "";
    var hits = acctRoster().filter(function (p) { return String(p.name || "").trim().toLowerCase() === name; });
    // A duplicate name must never silently route pay to the first account.
    return hits.length === 1 ? String(hits[0].email || "").toLowerCase() : "";
  }

  /* An employee record must exist before anything can be paid to it. This is
     an upsert, so re-saving a person is not a second person. */
  function paySyncEmployee(row, done) {
    var email = payEmployeeEmail(row);
    if (!ACCT.on || !email) { if (done) done(null); return; }
    rpc("pay_upsert_employee", { actor: actor(), payload: {
      email: email,
      full_name: row.name || row.employee || email,
      employee_no: row.employeeNo || row.payrollId || null,
      position: row.role || row.position || null,
      department: row.department || null,
      region: row.payrollRegion || row.region || null,
      employment_type: row.employmentType || null,
      pay_schedule: row.paySchedule || null,
      employment_start: row.startDate || null,
      employment_end: row.endDate || null,
      base_salary: Number(row.defaultSalary || row.baseSalary || 0) || null,
      salary_currency: row.currency || "IQD",
      payment_method: row.paymentMethod || null,
      active: row.active !== false,
      legacy_id: row.id || null,
    } }).then(function (res) {
      if (res && res.employee) { row.serverEmployeeId = res.employee.id; }
      if (done) done(res);
    }, function (err) { toast(String(err.message || err)); if (done) done(null); });
  }

  // A single transaction replaces all components, including removed lines.
  // Keep a stable ID across retries, and refuse to overwrite a newer version.
  async function paySyncPayroll(row, submit) {
    var employee = state.employees.find(function (e) { return e.id === row.employeeId; });
    // Never infer a payee by name. Names are not unique in the staff roster.
    var email = String(employee ? employee.email || "" : row.employeeEmail || "").trim().toLowerCase();
    if (row.employeeEmail && row.serverPeriodId && email !== row.employeeEmail) {
      throw new Error(TT("The employee on a shared payroll cannot be changed.", "لا يمكن تغيير الموظف في سجل راتب مشترك."));
    }
    if (email.indexOf("@") <= 0 || !row.periodStart || !row.periodEnd) {
      throw new Error(TT("Check the employee email and period dates.", "تحقق من بريد الموظف وتواريخ الفترة."));
    }
    var parts = [
      ["base_salary", Number(row.baseSalary || 0) + Number(row.regularPay || 0) + Number(row.overtimePay || 0), "Salary"],
      ["bonus", Number(row.bonus || 0), "Bonus"],
      ["allowance", Number(row.allowances || 0), "Allowances"],
      ["deduction", Number(row.totalEmployeeDeductions ?? row.deductions ?? 0), "Deductions"],
      ["reimbursement", Number(row.reimbursement || 0), "Reimbursement"],
      ["employer_cost", Number(row.totalEmployerTaxes || 0), "Employer costs"],
    ];
    if (parts.some(function (p) { return !Number.isFinite(p[1]) || p[1] < 0; })) {
      throw new Error(TT("Payroll amounts cannot be negative.", "لا يجوز أن تكون مبالغ الرواتب سالبة."));
    }
    var items = parts.filter(function (p) { return p[1] > 0; }).map(function (p) {
      return { item_type: p[0], amount: Core.round2(p[1]), description: p[2] };
    });
    var gross = Core.round2(items.reduce(function (n, i) {
      return ["deduction", "employer_cost"].includes(i.item_type) ? n : n + i.amount;
    }, 0));
    if (row.grossPay != null && (gross !== row.grossPay || Core.round2(gross - parts[3][1]) !== row.netPay ||
        Core.round2(gross + parts[5][1]) !== row.totalCompanyCost)) {
      throw new Error(TT("Review the payroll components and amounts before syncing.", "راجع بنود ومبالغ الراتب قبل المزامنة."));
    }
    var editor = actor();
    if (!PAY.employees.some(function (e) { return e.email === email; }) && !row.serverPayrollVersion) {
      var result = await new Promise(function (done) {
        paySyncEmployee(employee || { id: row.employeeId, email: email, name: row.employee || email, currency: row.currency }, done);
      });
      if (!result || !result.employee) throw new Error(TT("Employee not confirmed.", "لم يتم تأكيد الموظف."));
      PAY.employees.push(result.employee);
    }
    if (editor.email !== actor().email) throw new Error(TT("Account changed.", "تغيّر الحساب."));
    return rpc("pay_sync_draft", { actor: editor, payload: {
      legacy_id: row.id, period_id: row.serverPeriodId || null, expected_updated_at: row.serverPayrollVersion || null,
      employee_email: email, period_start: row.periodStart, period_end: row.periodEnd, pay_date: row.payDate || null,
      label: row.period || null, region: row.region || null, currency: row.currency || "IQD",
      project_id: row.projectId || null, exchange_rate: Number(row.fxRate) || null,
      items: items, details: payDetails(row), submit: submit,
    } });
  }

  ACCT.payrollAction = async function (row, action, reason) {
    if (!row || payInFlight.has(row.id)) return false;
    var who = actor();
    var expected = { sync: "draft", submit: "pending_approval", approve: "approved", pay: "paid", reverse: "approved" }[action];
    if (!expected || (typeof payrollCan === "function" && !payrollCan(row, action))) return false;
    payInFlight.add(row.id);
    try {
      if (!ACCT.on) throw new Error(TT("Reconnect to shared payroll.", "أعد الاتصال بالرواتب المشتركة."));
      var result;
      if (action === "sync" || action === "submit") {
        result = await paySyncPayroll(row, action === "submit");
      } else if (action === "approve") {
        result = await rpc("pay_decide_period", {
          actor: who, p_period_id: row.serverPeriodId, p_decision: "approve", p_reason: null,
          p_expected_updated_at: row.serverPayrollVersion,
        });
      } else if (action === "pay") {
        result = await rpc("pay_record_payment", { actor: who, payload: {
          period_id: row.serverPeriodId, employee_email: row.employeeEmail, amount: row.netPay,
          expected_updated_at: row.serverPayrollVersion,
          currency: row.currency, paid_on: row.payDate || null, method: row.paymentMethod || null,
          reference: row.checkOrTransactionRef || null,
        } });
      } else {
        result = await rpc("pay_reverse_payment", { actor: who, p_payment_id: row.serverPaymentId, p_reason: reason });
      }
      var period = result && result.period;
      if (!result || !result.ok || !period || !period.id || !period.updated_at || (!["pay", "reverse"].includes(action) && period.legacy_id !== row.id) ||
          period.status !== expected || (row.serverPeriodId && period.id !== row.serverPeriodId) ||
          (action === "pay" && !result.payment?.id) ||
          (action === "reverse" && result.reversal?.reverses_id !== row.serverPaymentId) ||
          actor().email !== who.email || !state.payroll.includes(row)) {
        throw new Error(TT("Refresh and check the shared payroll record.", "حدّث وتحقق من سجل الرواتب المشترك."));
      }
      PAY.request = (PAY.request || 0) + 1; // Ignore a refresh started before this confirmation.
      if (action === "pay" || action === "reverse") {
        row.status = payStatuses[period.status];
        row.serverPayrollVersion = period.updated_at;
      } else payBindPeriod(row, period);
      if (action === "pay") {
        row.serverPaymentId = result.payment.id;
        row.paidBy = result.payment.created_by;
        row.paidAt = result.payment.created_at;
      }
      if (action === "reverse") {
        row.serverPaymentId = null;
        row.serverReversalId = result.reversal.id;
        row.reversedBy = result.reversal.created_by;
        row.reversedAt = result.reversal.created_at;
        row.paidBy = row.paidAt = "";
      }
      return true;
    } catch (err) {
      var prefix = action === "sync" && row._payrollView ?
        TT("Unsynced changes are only in this tab. Retry before closing it. ", "التغييرات غير المتزامنة متاحة في هذا التبويب فقط. أعد المحاولة قبل إغلاقه. ") :
        action === "sync" ? TT("Draft saved locally. Sync failed. ", "حُفظت المسودة محلياً. تعذّرت المزامنة. ") :
        TT("Payroll change unconfirmed. Refresh before retrying. ", "لم يُؤكد تغيير الراتب. حدّث قبل إعادة المحاولة. ");
      toast4(prefix + String(err.message || err));
      return false;
    } finally {
      payInFlight.delete(row.id);
    }
  };

  /* Commissions carry the rule that produced them. The engine's percentage
     and base are sent as they stand, and the server freezes them onto the
     record, so changing a default later cannot rewrite history. */
  function paySyncCommission(row, done) {
    var email = payEmployeeEmail({ person: row.person, employeeId: row.employeeId });
    if (!ACCT.on || !email) { if (done) done(null); return; }
    // A payment already recorded outside payroll must not be scheduled
    // again for the full amount. Inactive commissions are history only.
    if (row.serverCommissionId) { if (done) done(null); return; }
    if (Number(row.paid) > 0 || !reportCommissionActive(row)) { if (done) done(null); return; }
    var rate = Number(row.rate || 0);
    rpc("pay_record_commission", { actor: actor(), payload: {
      employee_email: email,
      title: row.description || "Commission",
      basis: rate > 0 ? "percent" : "fixed",
      rate: rate > 0 ? rate : null,
      base_amount: Number(row.base || 0) || null,
      base_currency: row.currency || "USD",
      amount: Number(row.due || 0) || 0,
      currency: row.currency || "USD",
      project_id: row.projectId || null,
      client: row.client || null,
      earning_start: row.date || null,
      earning_end: row.date || null,
      status: "pending_review",
    } }).then(function (res) {
      if (res && res.commission) {
        row.serverCommissionId = res.commission.id;
        payReadCommissions([res.commission]);
        if (typeof activeSection !== "undefined" && activeSection === "commissions") render();
      }
      if (done) done(res);
    }, function (err) { toast(String(err.message || err)); if (done) done(null); });
  }

  var PAY_COLLS = { employees: paySyncEmployee, commissions: paySyncCommission };

  var origPaySave = null;
  function wrapPayrollSave() {
    if (origPaySave) return;
    origPaySave = window.saveEditor;
    window.saveEditor = function () {
      var coll = null;
      try { coll = typeof coll0 !== "undefined" ? coll0 : null; } catch (e) {}
      if (coll !== "payroll" && (!ACCT.on || !coll || !PAY_COLLS[coll])) return origPaySave.apply(this, arguments);
      if (coll === "payroll" && !ACCT.payrollPermitted("payroll_manage")) {
        toast4(TT("Payroll editing requires permission.", "يتطلب تعديل الرواتب صلاحية."));
        return false;
      }
      var savedId = null;
      try { savedId = typeof id0 !== "undefined" ? id0 : null; } catch (e) {}
      var previousIds = new Set((state[coll] || []).map(function (r) { return r.id; }));
      return Promise.resolve(origPaySave.apply(this, arguments)).then(function (saved) {
        if (saved !== true) return saved;
        try {
          var rows = (state[coll] || []).filter(function (row) {
            return savedId ? row.id === savedId : !previousIds.has(row.id);
          });
          if (coll === "payroll") {
            if (rows.length !== 1) return false;
            var row = rows[0];
            row.payrollSyncPending = true;
            return ACCT.payrollAction(row, "sync").then(function (confirmed) {
              if (confirmed && !save()) return false;
              render();
              return confirmed;
            });
          }
          if (rows.length === 1) PAY_COLLS[coll](rows[0], function () { try { save(); } catch (e) {} });
        } catch (e) { toast4(String(e.message || e)); }
        return saved;
      });
    };
  }

  /* Salary expenses already in the ledger with no payroll item behind them.
     They are never touched and never copied — an accountant links them, and
     the queue is how they find them. */
  function payMappingCardHTML() {
    if (!PAY.on || !PAY.mapping.length) return "";
    return '<div class="card"><h3>' + TT("Payroll mapping queue", "قائمة ربط الرواتب") + "</h3>" +
      '<p class="muted small">' + TT("Salary entries already in the ledger with no payroll record behind them. Link one to an employee and pay period — the original entry is preserved and never duplicated.",
        "قيود رواتب موجودة في الدفتر بلا سجل رواتب خلفها. اربط القيد بموظف وفترة — القيد الأصلي محفوظ ولا يُكرر.") + "</p>" +
      '<table class="data-table"><thead><tr>' +
      "<th>" + TT("Entry", "القيد") + "</th><th>" + TT("Description", "الوصف") + "</th>" +
      '<th class="right">' + TT("Amount", "المبلغ") + "</th><th>" + TT("Employee", "الموظف") + "</th>" +
      "<th>" + TT("Period", "الفترة") + "</th><th></th></tr></thead><tbody>" +
      PAY.mapping.map(function (m) {
        return "<tr><td>" + esc4(m.txn_no || "") + "</td><td>" + esc4(m.description || "") + "</td>" +
          '<td class="right">' + Number(m.amount || 0).toLocaleString() + " " + esc4(m.currency || "") + "</td>" +
          '<td><select id="paymap_e_' + esc4(m.id) + '">' +
          PAY.employees.map(function (e) {
            return '<option value="' + esc4(e.email) + '"' + (m.suggested_email === e.email ? " selected" : "") + ">" + esc4(e.full_name || e.email) + "</option>";
          }).join("") + "</select></td>" +
          '<td><select id="paymap_p_' + esc4(m.id) + '">' +
          PAY.periods.filter(function (p) { return !p.legacy_id && ["draft", "pending_review"].includes(p.status); }).map(function (p) {
            return '<option value="' + esc4(p.id) + '">' + esc4(p.period_no) + " · " + esc4(p.period_start) + "</option>";
          }).join("") + "</select></td>" +
          '<td><button class="btn sm" onclick="acctPayMap(\'' + esc4(m.id) + "','" + esc4(m.txn_id) + '\')">' +
          TT("Link", "ربط") + "</button></td></tr>";
      }).join("") + "</tbody></table></div>";
  }

  window.acctPayMap = function (queueId, txnId) {
    var emailEl = document.getElementById("paymap_e_" + queueId);
    var periodEl = document.getElementById("paymap_p_" + queueId);
    if (!emailEl || !periodEl || !emailEl.value || !periodEl.value) {
      toast(TT("Choose an employee and a pay period first.", "اختر الموظف والفترة أولاً."));
      return;
    }
    rpc("pay_link_transaction", {
      actor: actor(), p_txn_id: txnId, p_employee_email: emailEl.value,
      p_period_id: periodEl.value, p_note: "Linked from the payroll mapping queue",
    }).then(function () {
      toast(TT("Linked. The original accounting entry is unchanged.", "تم الربط. القيد المحاسبي الأصلي دون تغيير."));
      payLoadAdmin().then(function () { if (typeof render === "function") render(); });
    }, function (err) { toast(String(err.message || err)); });
  };

  var origRenderPayroll = null;
  function wrapPayrollView() {
    if (origRenderPayroll) return;
    var previousRender = window.render;
    if (typeof previousRender === "function") window.render = function () {
      releasePayrollView();
      return previousRender.apply(this, arguments);
    };
    origRenderPayroll = typeof RENDERERS !== "undefined" ? RENDERERS.payroll : window.renderPayrollV312 || window.renderPayroll;
    if (typeof origRenderPayroll !== "function") return;
    var wrapped = function () {
      var out = origRenderPayroll.apply(this, arguments);
      try {
        var view = document.getElementById("view");
        if (ACCT.on && myEmailLc() && PAY.viewer !== myEmailLc()) {
          payLoadAdmin().then(function (loaded) { if (loaded && activeSection === "payroll") render(); });
        }
        if (view && PAY.on && PAY.viewer === myEmailLc() && PAY.mapping.length && !document.getElementById("acct_pay_map")) {
          var d = document.createElement("div");
          d.id = "acct_pay_map";
          d.innerHTML = payMappingCardHTML();
          view.appendChild(d);
        }
      } catch (e) {}
      return out;
    };
    window.renderPayrollV312 = wrapped;
    window.renderPayroll = wrapped;
    if (typeof RENDERERS !== "undefined") RENDERERS.payroll = wrapped;
  }

  var origSaveEditor = null;
  function wrapSaveEditor() {
    if (origSaveEditor) return;
    origSaveEditor = window.saveEditor;
    window.saveEditor = function () {
      var coll = null;
      try { coll = typeof coll0 !== "undefined" ? coll0 : null; } catch (e) {}
      if (ACCT.on && coll === "projects") {
        var editingProject = typeof id0 !== "undefined" ? id0 : null;
        window.__lastSavedProjectId = null;
        var config = readProjectAccounting();
        if (config && config.invalid) {
          var section=document.querySelector("#acct_prj_panel_present .project-budget");
          if(section)section.open=true;
          editorMessage(config.invalid); return false;
        }
        var button = document.querySelector("#modalRoot .modal-foot button:last-child");
        if (button && button.disabled) return false;
        if (button) button.disabled = true;
        return Promise.resolve(origSaveEditor.apply(this, arguments)).then(function (saved) {
          if (saved !== true) return saved;
          var matches = (state.projects || []).filter(function (p) { return p.id === (editingProject || window.__lastSavedProjectId); });
          if (matches.length !== 1) { toast4(TT("Project saved locally; reopen it to sync accounting settings.", "حُفظ المشروع محلياً؛ أعد فتحه لمزامنة الإعدادات.")); return false; }
          return pushProjectAccounting(matches[0], config);
        }).finally(function () { if (button && button.isConnected) button.disabled = false; });
      }
      if (!ACCT.on || !coll || !COLL_KIND[coll]) return origSaveEditor.apply(this, arguments);
      var editingId = null;
      try { editingId = (typeof id0 !== "undefined" && id0) ? id0 : null; } catch (e) {}
      var txn = readModalTxn(coll);
      if (txn.__invalid) { toast4(txn.__invalid); return; }
      delete txn.__invalid;
      if (projectRow(txn.project_id)?.workspace_archived_at && !editingId) { toast4(TT("Restore this project before adding entries.", "استعد المشروع قبل إضافة القيود.")); return false; }
      if (!txn.project_id) { toast4(TT("Choose a project first.", "اختر المشروع أولاً.")); return; }
      if (!Number.isFinite(txn.amount) || txn.amount <= 0) { toast4(TT("Enter a positive amount.", "أدخل مبلغاً موجباً.")); return; }
      if (!entryScopeOk(txn.project_id)) {
        var pAcc = projectRow(txn.project_id);
        toast4(TT("Data entry for this project is assigned to: ", "إدخال بيانات هذا المشروع مُسنَد إلى: ")
          + emailList(pAcc && pAcc.assigned_accountants).join(", "));
        return;
      }
      var projectField = document.getElementById("ed_projectId");
      var draft = transactionDrafts.get(projectField);
      if (draft && draft.inFlight) return;
      var signature = JSON.stringify(txn);
      if (!draft || draft.signature !== signature) {
        draft = { signature: signature, key: uuid4(), inFlight: false };
        transactionDrafts.set(projectField, draft);
      }
      keepContext();
      var done = function (msg) {
        try { closeEditor(); } catch (e) {}
        if (msg) toast4(msg);
        refresh(false);
      };
      if (editingId) {
        var existing = ACCT.txns.filter(function (t) { return t.id === editingId; })[0];
        if (existing && ["posted", "received", "paid", "void", "reversed"].indexOf(existing.status) !== -1) {
          toast4(TT("Posted accounting records are corrected by reversal/replacement — use the void workflow.", "السجلات المرحّلة تُصحّح بالعكس/الاستبدال — استخدم مسار الإلغاء المحمي."));
          return;
        }
        draft.inFlight = true;
        return rpc("acct_update_transaction", { actor: actor(), p_txn_id: editingId, changes: txn })
          .then(function () {
            var newStatus = txn.status;
            if (existing && newStatus && newStatus !== existing.status) {
              return rpc("acct_set_txn_status", { actor: actor(), p_txn_id: editingId, p_status: newStatus, p_note: null });
            }
          })
          .then(function () { done(TT("Saved to the shared accounting ledger", "تم الحفظ في السجل المحاسبي المشترك")); })
          .catch(function (e) { toast4(String(e.message || e)); })
          .finally(function () { draft.inFlight = false; });
      } else {
        draft.inFlight = true;
        txn.client_key = draft.key;
        return rpc("acct_post_transaction", { actor: actor(), txn: txn })
          .then(function (r) {
            var fee = r && r.fee;
            if (coll === "funding" && r && r.receipt) {
              try { closeEditor(); } catch (e) {}
              refresh(false);
              receiptModal(r.receipt, r.txn);   // client-ready proof, printable immediately
              return;
            }
            // Maker-checker: the server stores every new entry as PENDING
            // APPROVAL regardless of the status picked — say so plainly.
            if (r && r.entered_pending) {
              done(TT("Saved as PENDING APPROVAL — the assigned approver (a different user) approves it before it counts.",
                "حُفظ بانتظار الاعتماد — يعتمده المعتمِد المخوّل (مستخدم آخر) قبل أن يُحتسب."));
              return;
            }
            done(fee && fee.fee_amount ? TT("Saved — consultancy fee ", "تم الحفظ — أتعاب استشارية ") + nmoney(Number(fee.fee_amount), fee.currency) + " (" + fee.status + ")"
              : TT("Saved to the shared accounting ledger", "تم الحفظ في السجل المحاسبي المشترك"));
          })
          .catch(function (e) { toast4(String(e.message || e)); })
          .finally(function () { draft.inFlight = false; });
      }
    };
  }

  // Capture controls before the editor closes, then sync the exact saved project.
  var pendingProjectAccounting=new Map();
  function readProjectAccounting() {
    if (!document.getElementById("acct_prj_panel_present")) return null;
    var value = function (id) { return (document.getElementById(id) || {}).value || ""; };
    var number = function (id) { return value(id) === "" ? null : Number(value(id)); };
    var result = { approved_budget: number("acct_prj_budget"), default_exchange_rate: number("acct_prj_fx"),
      budget_currency: value("acct_prj_budget_cur") || value("ed_currency") || null,
      fee_inherit: !!document.getElementById("acct_prj_fee_inherit").checked };
    if (result.approved_budget !== null && (!Number.isFinite(result.approved_budget) || result.approved_budget < 0)) result.invalid = TT("Enter a valid budget.", "أدخل ميزانية صحيحة.");
    if (result.default_exchange_rate !== null && (!Number.isFinite(result.default_exchange_rate) || result.default_exchange_rate <= 0)) result.invalid = TT("Enter a positive exchange rate.", "أدخل سعر صرف موجب.");
    if (!result.fee_inherit) {
      result.fee_method = value("acct_prj_fee_method");
      result.fee_rate = (number("acct_prj_fee_rate") || 0) / 100;
      result.fee_fixed = number("acct_prj_fee_fixed") || 0;
      result.fee_basis = value("acct_prj_fee_basis");
      result.fee_treatment = document.getElementById("acct_prj_panel_present").dataset.treatment;
      if (result.fee_method==="percentage" && number("acct_prj_fee_rate")===null) result.invalid=TT("Enter a fee percentage.","أدخل نسبة الأتعاب.");
      if (result.fee_method.indexOf("fixed_")===0 && !(result.fee_fixed>0)) result.invalid=TT("Enter a fixed fee or select No fee.","أدخل أتعاباً ثابتة أو اختر بدون أتعاب.");
      if (!Number.isFinite(result.fee_rate) || result.fee_rate < 0 || result.fee_rate > 1 || !Number.isFinite(result.fee_fixed) || result.fee_fixed < 0) result.invalid = TT("Enter a valid fee (0–100%) and nonnegative amount.", "أدخل أتعاباً صحيحة ومبلغاً غير سالب.");
    }
    var accs = readPicker("acct_prj_accountants"), apprs = readPicker("acct_prj_approvers");
    if (accs !== null) result.assigned_accountants = accs;
    if (apprs !== null) result.assigned_approvers = apprs;
    return result;
  }
  function pushProjectAccounting(rec, config) {
    var payload = {
      id: rec.id, code: rec.code || derivedProjectCode(rec.name, rec.id),
      name: rec.name || null, client: rec.clientName || null,
      region: rec.region || null, type: rec.type || null, status: rec.status || null,
      currency: rec.currency || null, contract_value: rec.contractValue != null ? rec.contractValue : null,
    };
    if (config) {
      Object.assign(payload, config);
      if (payload.approved_budget === null) delete payload.approved_budget;
    }
    if(config)pendingProjectAccounting.set(rec.id,config);
    return rpc("acct_upsert_project", { actor: actor(), p: payload }).then(function () {
      pendingProjectAccounting.delete(rec.id);
      toast4(TT("Project saved", "تم حفظ المشروع")); refresh(); return true;
    }).catch(function (e) {
      toast4(TT("Project details saved locally, but accounting settings could not sync. Reopen and retry.", "حُفظت تفاصيل المشروع محلياً، وتعذرت مزامنة الإعدادات. أعد فتحه وحاول مجدداً."));
      console.warn("[acct-cloud] project push:", e);
      if(!document.querySelector("#modalRoot .modal")){
        openEditor("projects",rec.id);
        editorMessage(TT("Accounting settings did not sync. Your values are retained; retry Save.","تعذرت مزامنة الإعدادات المحاسبية. تم الاحتفاظ بالقيم؛ حاول الحفظ مجدداً."));
      }
      return false;
    });
  }

  /* One consultancy-fee source of truth. The funding form used to carry
     a second, legacy "Consultancy %" box that sat at 0 and had no say in
     the posted fee — two visible rates for one number. The field is
     removed; the resolved rule panel below the form is the only place a
     rate is shown or overridden. */
  function wrapFundingSchema() {
    try {
      if (typeof SCHEMA === "undefined" || !SCHEMA || !SCHEMA.funding) return;
      SCHEMA.funding = SCHEMA.funding.filter(function (f) {
        return !f || f.k !== "consultancyRate";
      });
    } catch (e) { /* engine not ready; the fee panel still governs */ }
  }

  /* A shorter project form. Fields that duplicated something else, or that
     nobody fills in, are off the form — existing values are kept in the
     record and nothing stored is deleted, so an old project loses nothing.
       code           → explicit project number, still on documents
       priority       → status and phase already say where a project stands
       country        → region is the one the whole system runs on
       team leader    → the responsible engineer and manager cover this
       ClickUp/invoice links → the project files link is enough
       consultancy %  → the accounting panel is the single fee source */
  var PROJECT_FIELDS_OFF = ["priority", "country", "teamLeader",
    "clickUpLink", "invoiceLink", "consultancyRate"];
  function wrapProjectSchema() {
    try {
      if (typeof SCHEMA === "undefined" || !SCHEMA || !SCHEMA.projects) return;
      SCHEMA.projects = SCHEMA.projects.filter(function (f) {
        return !f || PROJECT_FIELDS_OFF.indexOf(f.k) === -1;
      });
    } catch (e) { /* engine not ready; the form simply stays as it was */ }
  }

  /* Receipts, statements and the approval queue all show a project code, so
     one is derived from the name when a project has none. Quiet, stable, and
     never overwrites a code that already exists. */
  function derivedProjectCode(name, id) {
    var words = String(name || "").toUpperCase().replace(/[^A-Z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
    var stem = words.slice(0, 2).map(function (w) { return w.slice(0, 3); }).join("-") || "PRJ";
    var tail = String(id || "").replace(/[^a-zA-Z0-9]/g, "").slice(-4).toUpperCase() || "0001";
    return stem + "-" + tail;
  }

  var origOpenEditor = null;
  function wrapOpenEditor() {
    if (origOpenEditor) return;
    origOpenEditor = window.openEditor;
    window.openEditor = function (coll, id, seed) {
      var previousBody = document.querySelector("#modalRoot .modal-body");
      var out = origOpenEditor.apply(this, arguments);
      try { window.__acctLastProjectId = coll === "projects" ? id : window.__acctLastProjectId; } catch (e) {}
      // The editor is built synchronously. Apply the rate and permission
      // controls before the first possible save, only to the newly opened form.
      if (ACCT.on && document.querySelector("#modalRoot .modal-body") !== previousBody) decorateModal(coll, id);
      return out;
    };
  }

  function feeLabel(value) {
    var labels={
      funding:TT("Client funding","تمويل العميل"),income:TT("Income","الإيراد"),
      total_expenses:TT("Total expenses","إجمالي المصاريف"),materials_only:TT("Materials only","المواد فقط"),
      labor_only:TT("Labor only","العمالة فقط"),expense_categories:TT("Expense categories","فئات المصاريف"),
      deduct_from_funding:TT("Deduct from funding","خصم من التمويل"),project_expense:TT("Project expense","مصروف مشروع"),
      larsa_revenue:TT("Company revenue","إيراد الشركة"),custom:TT("Custom","مخصص")
    };
    return labels[value] || String(value||"—").replace(/_/g," ");
  }
  function projectDefaultFeeCaption(settings, methods) {
    var method = methods.find(function(option){return option[0]===settings.default_fee_method;});
    if(!method)return "";
    var rate=settings.default_fee_rate;
    if(method[0]==="percentage" && typeof rate==="number" && Number.isFinite(rate) && rate>=0 && rate<=1)
      return " ("+Core.round2(rate*100)+"%)";
    return " ("+method[1]+")";
  }
  function decorateModal(coll, id) {
    var body = document.querySelector("#modalRoot .modal-body");
    if (!body) return;
    if (COLL_KIND[coll]) {
      var pid = window.__larsaReturnProjectId || (document.getElementById("ed_projectId") || {}).value || "";
      // Project-locked context: preselect + lock, prefill date/currency/rate/fee.
      var pj = document.getElementById("ed_projectId");
      if (pj && id) {
        // Updating a transaction cannot move it to another ledger project.
        // Show the actual posting project even when a different project is open.
        var saved = ACCT.txns.find(function (t) { return t.id === id; });
        if (saved) {
          pid = saved.project_id;
          pj.value = pid;
          pj.disabled = true;
        }
      } else if (pj && window.__larsaReturnProjectId) {
        pj.value = window.__larsaReturnProjectId;
        pj.setAttribute("data-acct-locked", "1");
        pj.disabled = true;
        pid = window.__larsaReturnProjectId;
      }
      var d = document.getElementById("ed_date");
      if (d && !d.value) { try { d.value = today(); } catch (e) {} }
      var proj = projectRow(pid);
      var cur = document.getElementById("ed_currency");
      if (cur && proj && !id) cur.value = proj.currency || cur.value;
      var fx = document.getElementById("ed_fxRate");
      var rr = resolvedRateFor(pid);
      var editingRec = id ? ACCT.txns.find(function (t) { return t.id === id; }) : null;
      if (fx && !fx.hasAttribute("data-acct-prefill")) {
        var initialRate = editingRec ? Number(editingRec.exchange_rate) : rr.rate;
        fx.value = initialRate;
        fx.setAttribute("data-acct-prefill", String(initialRate));
        if (!id && pj) pj.addEventListener("change", function () {
          var previous = Number(fx.getAttribute("data-acct-prefill"));
          var next = resolvedRateFor(pj.value).rate;
          if (!fx.value || Number(fx.value) === previous) fx.value = next;
          fx.setAttribute("data-acct-prefill", String(next));
        });
      }
      // Maker-checker: entry and approval are two different people.
      // Hide the counted statuses this actor cannot lawfully set on this
      // record (the server enforces the same rule regardless).
      try {
        var stSel = document.getElementById("ed_status");
        if (stSel && stSel.options) {
          var mineRec = !id || !editingRec || String(editingRec.created_by_email || "").toLowerCase() === myEmailLc();
          var mayCount = myPerm("approve") && (!mineRec || myPerm("self_approve"))
            && approverScope(pid, COLL_KIND[coll]).ok;
          if (!mayCount) {
            for (var oi = stSel.options.length - 1; oi >= 0; oi--) {
              var mappedSt = LEGACY_TO_STATUS[stSel.options[oi].value] || "draft";
              if (["approved", "posted", "received", "paid"].indexOf(mappedSt) !== -1) stSel.remove(oi);
            }
            if (!stSel.options.length) {
              var dOpt = document.createElement("option");
              dOpt.value = "Pending Approval"; dOpt.text = TT("Pending Approval", "بانتظار الاعتماد");
              stSel.add(dOpt);
            }
            // New entries default to Pending Approval — entered by one
            // person, approved by another (Draft stays available for
            // deliberately unfinished work).
            if (!id) {
              for (var qi = 0; qi < stSel.options.length; qi++) {
                if (stSel.options[qi].value === "Pending Approval" || stSel.options[qi].value === "Pending") {
                  stSel.value = stSel.options[qi].value;
                  break;
                }
              }
            }
            if (!document.getElementById("acct_mkchk_hint")) {
              var hint = document.createElement("p");
              hint.id = "acct_mkchk_hint";
              hint.className = "muted small";
              hint.textContent = TT("Entries are saved as Pending Approval — the assigned approver (a different user) reviews and approves them before they count.",
                "القيود تُحفظ بانتظار الاعتماد — يراجعها ويعتمدها المعتمِد المخوّل (مستخدم آخر) قبل أن تُحتسب.");
              var hostEl = (stSel.closest && stSel.closest(".field")) || stSel.parentNode;
              var grid=hostEl&&hostEl.closest&&hostEl.closest('.form-grid'),modal=body.closest&&body.closest('.ledger-entry-editor');
              if(modal&&grid&&grid.parentNode===body){
                body.insertBefore(hint,grid);
                var described=(stSel.getAttribute('aria-describedby')||'').split(/\s+/).filter(Boolean);
                if(!described.includes(hint.id))described.push(hint.id);
                stSel.setAttribute('aria-describedby',described.join(' '));
              }else if(hostEl&&hostEl.appendChild)hostEl.appendChild(hint);
            }
          }
        }
      } catch (e) {}
      // Fee panel: resolved rule + authorized transaction-level override.
      if (!document.getElementById("acct_fee_panel")) {
        var kind = COLL_KIND[coll];
        var newFundingPreview = coll === "funding" && !id;
        var catEl = document.getElementById("ed_materialCategory") || document.getElementById("ed_category") || document.getElementById("ed_expenseType");
        var rule = resolvedFeeRuleFor(pid, kind, catEl ? catEl.value : null);
        var eligible = Core.feeEligible(kind, catEl ? catEl.value : null, rule);
        if (coll==="funding") document.getElementById("ed_fundprev")?.remove();
        var div = document.createElement("div");
        div.id = "acct_fee_panel";
        if (newFundingPreview) div.dataset.acctNewFunding = "1";
        div.className = "preview";
        // The single fee source of truth, stated in full: what rate applies,
        // where the rate comes from, what it is charged on, how it is
        // treated, and — live as the amount is typed — the fee and the net
        // construction funding that results.
        var RULE_SOURCE_TEXT = {
          transaction_override: TT("this entry's override", "تجاوز خاص بهذا القيد"),
          category_override: TT("category rule", "قاعدة البند"),
          project_default: TT("project default", "افتراضي المشروع"),
          platform_default: TT("platform default", "افتراضي المنصة"),
        };
        div.innerHTML =
          "<b>" + TT("Consultancy fee rule", "قاعدة أتعاب الاستشارة") + "</b>" +
          '<div class="form-grid" style="margin-top:4px">' +
          '<div class="field"><label class="small">' + TT("Effective rate", "النسبة الفعلية") + '</label><div><b id="acct_fee_rule_rate">'  +
            esc4(rule.method === "percentage" ? Core.round2(rule.rate * 100) + "%" : (rule.method === "waived" ? TT("Waived", "معفاة") : nmoney(rule.fixed || 0, (proj || {}).currency || "IQD"))) + "</b></div></div>" +
          '<div class="field"><label class="small">' + TT("Rule source", "مصدر القاعدة") + '</label><div id="acct_fee_rule_source">'  +
            esc4(RULE_SOURCE_TEXT[rule.source] || rule.source || "—") + "</div></div>" +
          '<div class="field"><label class="small">' + TT("Fee basis", "أساس الاحتساب") + '</label><div id="acct_fee_rule_basis">'  + esc4(feeLabel(rule.basis)) + "</div></div>" +
          '<div class="field"><label class="small">' + TT("How the fee is recorded", "طريقة تسجيل الأتعاب") + '</label><div id="acct_fee_rule_treatment">'  + esc4(feeLabel(rule.treatment)) + "</div></div>" +
          '<div class="field"><label class="small">' + TT("Fee amount", "مبلغ الأتعاب") + '</label><div><b id="acct_fee_amt">—</b></div></div>' +
          '<div class="field"><label class="small">' + TT("Net construction funding", "صافي أموال التنفيذ") + '</label><div><b id="acct_fee_net">—</b></div></div>' +
          "</div>" +
          ((eligible && !newFundingPreview) ? "" : '<p id="acct_fee_ineligible" class="muted small"' + (eligible ? ' hidden' : '') + '>' + TT("This fee rule does not apply to this entry.", "لا تنطبق قاعدة الأتعاب على هذا القيد.") + "</p>") +
          (newFundingPreview ? '<p id="acct_fee_review_hint" class="muted small" role="status" hidden></p>' : "") +
          (canWriteAcct()
            ? '<label class="small" style="display:block;margin-top:6px"><input type="checkbox" id="acct_fee_ov_on"> ' + TT("Override for this transaction only", "تجاوز لهذه الحركة فقط") + "</label>" +
              '<div id="acct_fee_ov" style="display:none;margin-top:6px" class="form-grid">' +
              '<div class="field"><label>' + TT("Method", "الطريقة") + '</label><select id="acct_fee_method"><option value="percentage">Percentage</option><option value="fixed_per_transaction">Fixed per transaction</option><option value="fixed_per_project">Fixed per project</option><option value="waived">Waived</option></select></div>' +
              '<div class="field"><label>' + TT("Rate %", "النسبة %") + '</label><input id="acct_fee_rate" type="number" step="0.1" value="' + Core.round2(rule.rate * 100) + '"></div>' +
              '<div class="field"><label>' + TT("Fixed amount", "مبلغ ثابت") + '</label><input id="acct_fee_fixed" type="number" value="' + (rule.fixed || 0) + '"></div>' +
              '<div class="field"><label>' + TT("Record fee as", "تسجيل الأتعاب") + '</label><select id="acct_fee_treatment">' +
              ["deduct_from_funding", "project_expense", "larsa_revenue", "custom"].map(function (t) { return '<option value="' + t + '"' + (t === rule.treatment ? " selected" : "") + ">" + esc4(feeLabel(t)) + "</option>"; }).join("") +
              "</select></div>" +
              '<div class="field wide"><label>' + TT("Waiver reason (required when waiving)", "سبب الإعفاء (إلزامي عند الإعفاء)") + '</label><input id="acct_fee_waiver"></div>' +
              "</div>"
            : "");
        body.appendChild(div);
        var ov = document.getElementById("acct_fee_ov_on");
        var fundingDefaultScope = null;
        function fundingScope(t) { return JSON.stringify([t.project_id,t.kind,t.category]); }
        function fundingDefaults(t) {
          var project=projectRow(t.project_id); if (!project) return;
          var scope=fundingScope(t); if (fundingDefaultScope===scope) return;
          var defaults=resolvedFeeRuleFor(t.project_id,t.kind,t.category);
          var values={acct_fee_method:defaults.method,acct_fee_rate:Core.round2(defaults.rate*100),acct_fee_fixed:defaults.fixed||0,acct_fee_treatment:defaults.treatment,acct_fee_waiver:""};
          Object.keys(values).forEach(function(id){var el=document.getElementById(id);if(el)el.value=String(values[id]);});
          fundingDefaultScope=scope;
        }
        if (ov) ov.onchange = function () {
          if (newFundingPreview) {
            var t=readModalTxn(coll);
            if (!ov.checked) {
              if (ov.dataset.acctFundingInvalidated==="1" || (ov.dataset.acctFundingScope && ov.dataset.acctFundingScope!==fundingScope(t))) fundingDefaultScope=null;
              delete ov.dataset.acctFundingInvalidated;
              delete ov.dataset.acctFundingScope;
              fundingDefaults(t);
            } else if (!ov.dataset.acctFundingScope && !ov.dataset.acctFundingInvalidated) {
              fundingDefaults(t);
              if (projectRow(t.project_id)) ov.dataset.acctFundingScope=fundingScope(t);
            }
          }
          var p = document.getElementById("acct_fee_ov");
          if (p) p.style.display = ov.checked ? "" : "none";
          recalcFeePreview();
        };
        var recalcFeePreview = function () {
          var amtEl = document.getElementById("ed_amount");
          var curEl = document.getElementById("ed_currency");
          var amt = amtEl ? Number(amtEl.value || 0) : 0;
          var c = (curEl ? curEl.value : (proj || {}).currency) || "IQD";
          var live = rule;
          var ovOnEl = document.getElementById("acct_fee_ov_on");
          var usable=true;
          if (newFundingPreview) {
            var t=readModalTxn(coll), target=projectRow(t.project_id), hint=document.getElementById("acct_fee_review_hint");
            if (ovOnEl && ovOnEl.checked && ovOnEl.dataset.acctFundingScope!==fundingScope(t)) ovOnEl.dataset.acctFundingInvalidated="1";
            if (!ovOnEl || !ovOnEl.checked) fundingDefaults(t);
            usable=!!target&&!t.__invalid;
            if (hint) { hint.hidden=usable;hint.textContent=usable?"":(t.__invalid||TT("Choose a project first.", "اختر المشروع أولاً.")); }
            if (target) {
              live=Core.resolveFeeRule(ACCT.settings||{},target,t.kind,t.category,t.fee_override);
              eligible=Core.feeEligible(t.kind,t.category,live);
            }
            var summary={acct_fee_rule_rate:usable?(live.method==="percentage"?Core.round2(live.rate*100)+"%":live.method==="waived"?TT("Waived","معفاة"):nmoney(live.fixed||0,c)):"—",acct_fee_rule_source:usable?(RULE_SOURCE_TEXT[live.source]||live.source||"—"):"—",acct_fee_rule_basis:usable?feeLabel(live.basis):"—",acct_fee_rule_treatment:usable?feeLabel(live.treatment):"—"};
            Object.keys(summary).forEach(function(id){var el=document.getElementById(id);if(el)el.textContent=summary[id];});
            var notice=document.getElementById("acct_fee_ineligible");if(notice)notice.hidden=!usable||eligible;
          } else if (ovOnEl && ovOnEl.checked) {
            live = {
              method: (document.getElementById("acct_fee_method") || {}).value || "percentage",
              rate: Number((document.getElementById("acct_fee_rate") || {}).value || 0) / 100,
              fixed: Number((document.getElementById("acct_fee_fixed") || {}).value || 0),
              treatment: (document.getElementById("acct_fee_treatment") || {}).value || rule.treatment,
              basis: rule.basis,
            };
          }
          var feeAmt = 0;
          if (eligible && amt > 0) {
            if (live.method === "percentage") feeAmt = Core.round2(amt * Number(live.rate || 0));
            else if (live.method === "fixed_per_transaction") feeAmt = Core.round2(Number(live.fixed || 0));
            else if (live.method === "fixed_per_project") feeAmt = Core.round2(Number(live.fixed || 0));
          }
          var feeEl = document.getElementById("acct_fee_amt");
          var netEl = document.getElementById("acct_fee_net");
          if (feeEl) feeEl.textContent = usable && amt > 0 ? nmoney(feeAmt, c) : "—";
          if (netEl) {
            netEl.textContent = usable && amt > 0
              ? nmoney(Core.round2(amt - (live.treatment === "deduct_from_funding" ? feeAmt : 0)), c)
              : "—";
          }
        };
        ["ed_amount", "ed_currency", "acct_fee_rate", "acct_fee_fixed", "acct_fee_method", "acct_fee_treatment"].concat(newFundingPreview ? ["ed_projectId", "ed_fundingSource", "ed_waived", "ed_notes", "acct_fee_waiver", "ed_fxRate"] : [])
          .forEach(function (elId) {
            var el = document.getElementById(elId);
            if (el) { el.addEventListener("input", recalcFeePreview); el.addEventListener("change", recalcFeePreview); }
          });
        recalcFeePreview();
      }
    }
    if (coll === "projects" && !document.getElementById("acct_prj_panel_present")) {
      var ap = id ? projectRow(id) : null;
      if(id&&pendingProjectAccounting.has(id))ap=Object.assign({},ap||{},pendingProjectAccounting.get(id));
      var s = ACCT.settings || {};
      var inherit = !ap || ap.fee_inherit !== false;
      var wrap = document.createElement("div");
      wrap.id = "acct_prj_panel_present";
      wrap.className = "acct-project-settings";
      var methodOptions = [["percentage", TT("Percentage", "نسبة مئوية")], ["fixed_per_project", TT("Fixed per project", "مبلغ ثابت للمشروع")], ["fixed_per_transaction", TT("Fixed per transaction", "مبلغ ثابت لكل حركة")], ["waived", TT("No fee", "بدون أتعاب")]];
      var basisOptions = [["funding", TT("Client funding", "تمويل العميل")], ["income", TT("Income", "الإيراد")], ["total_expenses", TT("Total expenses", "إجمالي المصاريف")], ["materials_only", TT("Materials only", "المواد فقط")], ["labor_only", TT("Labor only", "العمالة فقط")], ["expense_categories", TT("Expense categories", "فئات المصاريف")], ["custom", TT("Custom", "مخصص")]];
      // Only present category rules that have configured categories.
      var basis = (ap && ap.fee_basis) || s.default_fee_basis || "funding";
      basisOptions = basisOptions.filter(function(opt){return opt[0]===basis || !["expense_categories","custom"].includes(opt[0]);});
      wrap.dataset.treatment = (ap && ap.fee_treatment) || s.default_fee_treatment || "deduct_from_funding";
      function options(list, selected) {
        return list.map(function (item) { return '<option value="' + item[0] + '"' + (selected === item[0] ? " selected" : "") + ">" + esc4(item[1]) + "</option>"; }).join("");
      }
      wrap.innerHTML =
        '<details class="project-budget"><summary>' + TT("Contract, budget & consultancy fee", "العقد والميزانية وأتعاب الاستشارة") + "</summary>" +
        '<div class="acct-project-grid">' +
        '<div class="field"><label for="acct_prj_budget">' + TT("Approved Budget", "الموازنة المعتمدة") + '</label><input id="acct_prj_budget" type="number" min="0" step="0.01" value="' + (ap && ap.approved_budget != null ? ap.approved_budget : "") + '"></div>' +
        '<div class="field"><label for="acct_prj_budget_cur">' + TT("Budget Currency", "عملة الموازنة") + '</label><select id="acct_prj_budget_cur"><option value="">' + TT("Project currency", "عملة المشروع") + "</option>" +
        options([["IQD","IQD"],["USD","USD"]], ap && ap.budget_currency) + "</select></div>" +
        '<div class="field"><label for="acct_prj_fx">' + TT("Exchange Rate (IQD/USD)", "سعر الصرف (دينار/دولار)") + '</label><input id="acct_prj_fx" type="number" min="0" step="any" placeholder="' + esc4(TT("Default: ", "الافتراضي: ") + (s.default_exchange_rate || "")) + '" value="' + (ap && ap.default_exchange_rate != null ? ap.default_exchange_rate : "") + '"></div></div>' +
        '<label class="acct-fee-toggle"><input type="checkbox" id="acct_prj_fee_inherit"' + (inherit ? " checked" : "") + '> ' + TT("Use default consultancy fee", "استخدام أتعاب الاستشارة الافتراضية") + esc4(projectDefaultFeeCaption(s, methodOptions)) + "</label>" +
        '<div id="acct_prj_fee_cfg" class="acct-project-grid"' + (inherit ? " hidden" : "") + '>' +
        '<div class="field"><label for="acct_prj_fee_method">' + TT("Fee Method", "طريقة الأتعاب") + '</label><select id="acct_prj_fee_method">' + options(methodOptions, (ap && ap.fee_method) || s.default_fee_method || "percentage") + "</select></div>" +
        '<div class="field"><label for="acct_prj_fee_rate">' + TT("Fee Rate (%)", "نسبة الأتعاب (%)") + '</label><input id="acct_prj_fee_rate" type="number" min="0" max="100" step="0.01" value="' + (ap && ap.fee_rate != null ? Number((ap.fee_rate * 100).toFixed(8)) : Number(((s.default_fee_rate || 0) * 100).toFixed(8))) + '"></div>' +
        '<div class="field"><label for="acct_prj_fee_fixed">' + TT("Fixed Amount", "المبلغ الثابت") + '</label><input id="acct_prj_fee_fixed" type="number" min="0" step="0.01" value="' + (ap && ap.fee_fixed != null ? ap.fee_fixed : (s.default_fee_fixed || 0)) + '"></div>' +
        '<div class="field"><label for="acct_prj_fee_basis">' + TT("Calculate fee on", "احتساب الأتعاب على") + '</label><select id="acct_prj_fee_basis">' + options(basisOptions, basis) + "</select></div>" +
        '</div></details><details class="project-access"><summary>' + TT("Accountants & approvers", "المحاسبون والمعتمدون") + "</summary>" +
        '<div class="acct-project-grid acct-project-people">' +
        '<div class="field"><label>' + TT("Accountants", "المحاسبون") + "</label>" + rosterPicker("acct_prj_accountants", ap && ap.assigned_accountants) + "</div>" +
        '<div class="field"><label>' + TT("Approvers", "المعتمِدون") + "</label>" + rosterPicker("acct_prj_approvers", ap && ap.assigned_approvers) + "</div></div>" +
        '<p class="muted small">' + TT("Entry and approval must be done by different users. Changes affect future entries only.", "يجب أن يكون المدخل والمعتمد مستخدمين مختلفين. تنطبق التغييرات على القيود المستقبلية فقط.") + "</p></details>";
      var contract = document.getElementById("ed_contractValue")?.closest(".field");
      if (contract) wrap.querySelector(".acct-project-grid").prepend(contract);
      body.querySelector(".form-grid").after(wrap);
      var inhEl = document.getElementById("acct_prj_fee_inherit");
      var cfgEl = document.getElementById("acct_prj_fee_cfg");
      var method = document.getElementById("acct_prj_fee_method");
      function updateFeeFields() {
        cfgEl.hidden = inhEl.checked;
        var percentage = method.value === "percentage", fixed = method.value.indexOf("fixed_") === 0;
        document.getElementById("acct_prj_fee_rate").closest(".field").hidden = !percentage;
        document.getElementById("acct_prj_fee_fixed").closest(".field").hidden = !fixed;
        var feeOn = document.getElementById("acct_prj_fee_basis").closest(".field");
        feeOn.hidden = method.value === "waived";
        feeOn.querySelector("label").textContent = percentage ? TT("Calculate fee on","احتساب الأتعاب على") : TT("Apply fee to","تطبيق الأتعاب على");
      }
      inhEl.addEventListener("change", updateFeeFields);
      method.addEventListener("change", updateFeeFields);
      updateFeeFields();
    }
  }

  var origDelRec = null;
  function wrapDelRec() {
    if (origDelRec) return;
    origDelRec = window.delRec;
    window.delRec = function (coll, id) {
      if (coll === "projects" && ACCT.on) { toast4(TT("Use Archive to keep financial history.", "استخدم الأرشيف للحفاظ على السجل المالي.")); return; }
      if (!ACCT.on || !COLL_KIND[coll]) return origDelRec.apply(this, arguments);
      var txnRow = ACCT.txns.filter(function (t) { return t.id === id; })[0];
      if (!txnRow) return origDelRec.apply(this, arguments);
      if (["posted", "received", "paid"].indexOf(txnRow.status) !== -1) {
        protectedActionModal("void_posted_transaction",
          TT("Void posted transaction ", "إلغاء حركة مرحّلة ") + txnRow.txn_no, txnRow.project_id,
          { txn_id: id },
          TT("Posted records are never erased — this voids ", "السجلات المرحّلة لا تُمحى أبداً — سيتم إلغاء ") + esc4(txnRow.txn_no) +
          " (" + nmoney(Number(txnRow.original_amount), txnRow.original_currency) + ")" +
          TT(" and reverses its consultancy fee. Restorable later.", " مع عكس أتعابها الاستشارية. قابل للاسترجاع لاحقاً."));
        return;
      }
      var reason = prompt(TT("Reason for deleting this draft (kept in the audit history):", "سبب حذف هذه المسودة (يُحفظ في سجل التدقيق):"));
      if (reason == null) return;
      if (!String(reason).trim()) { toast4(TT("A reason is required.", "السبب إلزامي.")); return; }
      keepContext();
      rpc("acct_soft_delete", { actor: actor(), p_txn_id: id, p_reason: reason })
        .then(function () { toast4(TT("Moved to deleted (restorable) records.", "نُقل إلى السجلات المحذوفة (قابلة للاسترجاع).")); refresh(false); })
        .catch(function (e) { toast4(String(e.message || e)); });
    };
  }

  // Approval authorises an expected sale. Its cash is counted only after
  // a reviewer explicitly confirms receipt against the approved amount.
  var receiving = new Set();
  window.acctReceiveRevenue = function (id) {
    var txn = ACCT.txns.find(function (r) { return r.id === id; });
    if (!ACCT.on || !txn || txn.kind !== "revenue" || txn.status !== "approved" ||
        txn.deleted_at || receiving.has(id) || !visibleProject(txn.project_id) || !myPerm("approve") ||
        !approverScope(txn.project_id, txn.kind).ok ||
        (String(txn.created_by_email || "").toLowerCase() === myEmailLc() && !myPerm("self_approve"))) return;
    var label = txn.txn_no + " · " + nmoney(txn.original_amount, txn.original_currency);
    if (!confirm(label + "\n" + TT("Have you received this payment in full?", "هل استلمت هذه الدفعة كاملة؟"))) return;
    receiving.add(id);
    keepContext();
    return rpc("acct_set_txn_status", { actor: actor(), p_txn_id: id, p_status: "received", p_note: "Payment received in full" })
      .then(function () { return refresh(false); })
      .catch(function (e) { toast4(String(e.message || e)); })
      .finally(function () { receiving.delete(id); });
  };

  var origXApprove = null;
  function wrapApprove() {
    if (origXApprove) return;
    origXApprove = window.xApprove;
    if (typeof origXApprove !== "function") return;
    window.xApprove = function (coll, id) {
      if (!ACCT.on || !COLL_KIND[coll]) return origXApprove.apply(this, arguments);
      var t = ACCT.txns.filter(function (x) { return x.id === id; })[0];
      if (!t) return origXApprove.apply(this, arguments);
      // Maker-checker guard (the server enforces the same rules):
      if (!myPerm("approve")) {
        toast4(TT("Your permissions do not include approving entries.", "صلاحياتك لا تشمل اعتماد القيود."));
        return;
      }
      var scope = approverScope(t.project_id, t.kind);
      if (!scope.ok) {
        toast4(TT("Approval for ", "الاعتماد لـ") + scope.what + TT(" is assigned to: ", " مُسنَد إلى: ") + scope.who);
        return;
      }
      if (String(t.created_by_email || "").toLowerCase() === myEmailLc() && !myPerm("self_approve")) {
        toast4(TT("You entered this record — a different authorized user must approve it.",
          "أنت من أدخل هذا القيد — يجب أن يعتمده مستخدم آخر مخوّل."));
        return;
      }
      keepContext();
      var target = t.kind === "funding" ? "received" : "approved";
      rpc("acct_set_txn_status", { actor: actor(), p_txn_id: id, p_status: target, p_note: null })
        .then(function () { refresh(false); })
        .catch(function (e) { toast4(String(e.message || e)); });
    };
  }

  /* ---------------- project workspace: §4 summary + progress + refunds ---------------- */
  function pct(v) { return v == null ? TT("Not Available", "غير متاح") : (Core.round2(v) + "%"); }
  function iqd(v) { return nmoney(Core.round2(v), "IQD"); }

  function kindReviewInfo(pid, kinds) {
    var statuses = [], pending = 0, correction = 0, working = 0, approved = 0;
    ACCT.txns.forEach(function (t) {
      if (t.project_id !== pid || t.deleted_at) return;
      if (["void", "reversed", "rejected"].indexOf(t.status) !== -1) return;
      if (kinds.indexOf(t.kind) === -1) return;
      statuses.push(t.review_status);
      working = Core.round2(working + Number(t.amount_iqd || 0));
      if (t.review_status === "approved") approved = Core.round2(approved + Number(t.amount_iqd || 0));
      else if (t.review_status === "needs_correction") correction = Core.round2(correction + Number(t.amount_iqd || 0));
      else pending = Core.round2(pending + Number(t.amount_iqd || 0));
    });
    return { status: Core.aggregateStatus(statuses), working: working, approved: approved, pending: pending, correction: correction };
  }
  function statusDot(st) {
    if (!st) return "";
    var color = st === "green" ? "#1a7f37" : st === "yellow" ? "#b58900" : "#c62828";
    var label = st === "green" ? TT("Approved", "مُعتمد") : st === "yellow" ? TT("Pending review", "قيد المراجعة") : TT("Needs correction", "يحتاج تصحيحاً");
    return ' <span title="' + label + '" style="color:' + color + '">●</span>';
  }
  /* Sample records are marked wherever they appear, so a demonstration
     figure is never mistaken for a real one. */
  function convertedProjects() {
    // Only these IDs were created by acct_seed_sample_data. Converting a
    // sample clears its flag and leaves its history and ID intact.
    var seeded = new Set(["prj_sample_villa", "prj_sample_alnoor", "prj_sample_warehouse"]);
    return ACCT.projects.filter(function (p) {
      return seeded.has(p.id) && p.is_sample === false && !p.archived_at && visibleProject(p.id);
    });
  }
  window.acctShowLedgerNotes = function (section, host) {
    if (!ACCT.on || !host || !["dashboard","master","reports"].includes(section)) return;
    var old = document.getElementById("acct_ledger_notes");
    if (old) old.remove();
    var messages = [];
    if (section === "reports") {
      ((FIN.company && FIN.company.rows) || []).forEach(function (p) {
        var fx = Number((p.company || {}).fx_adjustment_iqd);
        if (fx && visibleProject(p.project_id)) messages.push(p.project_name + " · " +
          (fx > 0 ? TT("Refund exchange loss", "خسارة صرف عند الإرجاع") : TT("Refund exchange gain", "ربح صرف عند الإرجاع")) +
          " " + nmoney(Math.abs(fx), "IQD") + " " +
          TT("(all dates, separate from client funds and operating profit)", "(كل الفترات، منفصل عن أموال العميل والربح التشغيلي)"));
      });
    }
    if (!messages.length) return;
    var box = document.createElement("div");
    box.id = "acct_ledger_notes";
    box.className = "card small";
    box.style.borderColor = "#b58900";
    messages.forEach(function (m) {
      var line = document.createElement("div");
      line.textContent = m;
      box.appendChild(line);
    });
    host.prepend(box);
  };
  function sampleBadge(isSample) {
    return isSample
      ? ' <span class="acct-sample-badge" title="' + TT("Demonstration record — removable through the protected action in Settings", "سجل تجريبي — يُزال عبر الإجراء المحمي في الإعدادات") +
        '" style="display:inline-block;font-size:9.5px;font-weight:700;letter-spacing:.05em;padding:1px 5px;border-radius:3px;background:#eef2ff;color:#3949ab;border:1px solid #c5cae9;vertical-align:middle">' +
        TT("SAMPLE", "تجريبي") + "</span>"
      : "";
  }

  function summaryCardHTML(p) {
    var s = Core.projectSummary(p._acct || { id: p.id, currency: p.currency, approved_budget: p.approvedBudget, budget_currency: p.budgetCurrency, contract_value: p.contractValue }, ACCT.txns, ACCT.fees, ACCT.progress, ACCT.refunds);
    var fin = finFor(p.id);
    if (fin) return authoritativeSummaryHTML(p, fin, s);
    var rv = {
      funding: kindReviewInfo(p.id, ["funding"]),
      material: kindReviewInfo(p.id, ["material"]),
      labor: kindReviewInfo(p.id, ["labor"]),
      expense: kindReviewInfo(p.id, ["expense"]),
      cost: kindReviewInfo(p.id, ["material", "labor", "expense"]),
      all: kindReviewInfo(p.id, ["funding", "material", "labor", "expense", "revenue", "refund"]),
    };
    var row = function (label, val, cls) {
      return '<tr><td>' + label + '</td><td class="right ' + (cls || "") + '">' + val + "</td></tr>";
    };
    var budgetTxt = s.approved_budget
      ? nmoney(s.approved_budget, s.budget_currency)
      : TT("Not Available", "غير متاح");
    var costTxt = s.cost_progress_pct == null
      ? TT("Not Available (no approved budget)", "غير متاح (لا توجد موازنة معتمدة)")
      : Core.round2(s.cost_progress_pct) + "% — " +
        (s.budget_currency === "IQD" ? iqd(s.actual_construction_cost_iqd) : nmoney(s.actual_construction_cost_usd, "USD")) +
        TT(" of ", " من ") + nmoney(s.approved_budget, s.budget_currency);
    var schedTxt = s.schedule_progress_pct == null
      ? TT("No updates yet", "لا توجد تحديثات بعد")
      : Core.round2(s.schedule_progress_pct) + "% · " + esc4(s.schedule_progress_date || "") +
        (s.schedule_progress_by ? " · " + esc4(s.schedule_progress_by) : "");
    return (
      '<div class="card" id="acct_summary_card"><h3>' + TT("Project Financial Summary (authoritative ledger)", "الملخص المالي للمشروع (السجل المعتمد)") + "</h3>" +
      '<div class="table-wrap"><table><tbody>' +
      row(TT("Contract Value", "قيمة العقد"), s.contract_value != null ? nmoney(s.contract_value, p.currency || "IQD") : "—") +
      row(TT("Approved Project Budget", "الموازنة المعتمدة"), budgetTxt) +
      row(TT("Gross Funding Received", "إجمالي التمويل المستلم") + statusDot(rv.funding.status), iqd(s.gross_funding_iqd) + ' <span class="muted small">/ ' + nmoney(s.gross_funding_usd, "USD") + "</span>") +
      row(TT("Initial Consultancy Fee", "أتعاب الاستشارة الأولية"), iqd(s.initial_fee_iqd)) +
      row(TT("Net Construction Funding", "صافي تمويل التنفيذ"), iqd(s.net_construction_funding_iqd)) +
      row(TT("Materials", "المواد") + statusDot(rv.material.status), iqd(s.materials_iqd)) +
      row(TT("Labor", "العمالة") + statusDot(rv.labor.status), iqd(s.labor_iqd)) +
      row(TT("Other Project Expenses", "مصاريف المشروع الأخرى") + statusDot(rv.expense.status), iqd(s.other_expenses_iqd)) +
      row("<b>" + TT("Actual Construction Cost", "كلفة التنفيذ الفعلية") + "</b>" + statusDot(rv.cost.status), "<b>" + iqd(s.actual_construction_cost_iqd) + "</b>") +
      row(TT("Total Used", "إجمالي المستخدم"), iqd(s.total_used_iqd)) +
      row(TT("Remaining Unused Balance", "الرصيد غير المستخدم"), iqd(s.remaining_unused_iqd)) +
      row(TT("Refundable Consultancy Fee", "أتعاب الاستشارة القابلة للإرجاع"), iqd(s.refundable_fee_iqd)) +
      row("<b>" + TT("Total Refund Due to Client", "إجمالي المسترجع المستحق للعميل") + "</b>", "<b>" + iqd(s.total_refund_due_iqd) + "</b>") +
      row(TT("Final Consultancy Fee Retained by Larsa", "أتعاب الاستشارة النهائية المحتفظ بها"), iqd(s.final_fee_retained_iqd)) +
      row(TT("Fee recorded as separate Larsa revenue", "أتعاب مسجلة كإيراد منفصل لـ لارسا"), iqd(s.fee_as_larsa_revenue_iqd)) +
      row(TT("Pending Commitments", "الالتزامات المعلقة"), iqd(s.pending_commitments_iqd)) +
      row(TT("Refunded so far (principal)", "المسترجع حتى الآن (أصل)"), iqd(s.refunded_principal_iqd)) +
      row("<b>" + TT("Cost Progress", "التقدم الكلفوي") + "</b>" + statusDot(rv.cost.status), costTxt) +
      row("<b>" + TT("Schedule / Physical Progress", "التقدم الزمني/الفعلي") + "</b>", schedTxt) +
      "</tbody></table></div>" +
      (rv.all.status && rv.all.status !== "green"
        ? '<p class="muted small" style="color:' + (rv.all.status === "red" ? "#c62828" : "#b58900") + '">' +
          (rv.all.correction > 0 ? TT("Contains ", "يحتوي ") + iqd(rv.all.correction) + TT(" needing correction. ", " بحاجة إلى تصحيح. ") : "") +
          (rv.all.pending > 0 ? TT("Contains ", "يحتوي ") + iqd(rv.all.pending) + TT(" pending approval.", " بانتظار الموافقة.") : "") +
          " " + TT("Amounts are complete Working Totals — approval changes reliability, never the numbers.",
            "المبالغ إجماليات عمل كاملة — الاعتماد يغيّر الموثوقية لا الأرقام.") + "</p>"
        : "") +
      '<div class="rpt-actions" style="margin-top:8px">' +
      (canWriteAcct() || engineUser().role === "Project Manager" || engineUser().role === "Construction Engineer"
        ? '<button class="btn sm" onclick="acctUpdateProgress(\'' + p.id + '\')">' + TT("Update Progress", "تحديث التقدم") + "</button>" : "") +
      (canWriteAcct() && s.total_refund_due_iqd > 0
        ? '<button class="btn sm ghost" onclick="acctRefundModal(\'' + p.id + '\')">' + TT("Refund unused funding…", "إرجاع التمويل غير المستخدم…") + "</button>" : "") +
      '<button class="btn sm ghost" onclick="acctFundingStatementPrint(\'' + p.id + '\')">' + TT("Funding Statement", "كشف التمويل") + "</button>" +
      '<button class="btn sm ghost" onclick="acctShowHistory(\'' + p.id + '\')">' + TT("Accounting History", "السجل المحاسبي") + "</button>" +
      "</div></div>"
    );
  }

  /* ---------------- the authoritative project summary card ----------------
     Two clearly separated blocks. Client construction funds are money
     held and managed for the project; Larsa company accounting is what
     the company actually earned. Approved and Working figures are shown
     side by side — approval changes reliability, never the amount. */
  function reliabilityBanner(review) {
    var st = (review || {}).status || "green";
    if (st === "green") {
      return '<p class="small" style="color:#1a7f37;margin:6px 0 0">✔ ' +
        TT("All entries approved.", "جميع القيود معتمدة.") + "</p>";
    }
    var icon = st === "red" ? "✖" : "⏳";
    var color = st === "red" ? "#c62828" : "#b58900";
    return '<p class="small" style="color:' + color + ';margin:6px 0 0">' + icon + " " +
      esc4((review || {}).label || "") + " — " +
      TT("Working Totals include every saved entry. Approval changes reliability, never the amounts.",
        "الإجماليات العملية تشمل كل قيد محفوظ. الاعتماد يغيّر الموثوقية لا المبالغ.") + "</p>";
  }

  function authoritativeSummaryHTML(p, fin, s) {
    var cf = fin.client_funds || {}, ap = cf.approved || {}, wk = cf.working || {},
        pn = cf.pending || {}, co = fin.company || {}, rev = fin.review || {};
    var rv = {
      funding: kindReviewInfo(p.id, ["funding"]),
      material: kindReviewInfo(p.id, ["material"]),
      labor: kindReviewInfo(p.id, ["labor"]),
      expense: kindReviewInfo(p.id, ["expense"]),
      cost: kindReviewInfo(p.id, ["material", "labor", "expense"]),
    };
    var row = function (label, val, cls) {
      return "<tr><td>" + label + '</td><td class="right ' + (cls || "") + '">' + val + "</td></tr>";
    };
    var pair = function (label, approvedVal, workingVal, dot) {
      return "<tr><td>" + label + (dot || "") + '</td><td class="right">' + approvedVal +
        '<div class="muted small">' + TT("working: ", "عملي: ") + workingVal + "</div></td></tr>";
    };
    var grp = function (title) {
      return '<tr class="grp-row"><td colspan="2"><b>' + title + "</b></td></tr>";
    };
    var budgetCur = fin.budget_currency || p.currency || "IQD";
    var costTxt = fin.cost_progress_pct == null
      ? TT("Not Available (no approved budget)", "غير متاح (لا توجد موازنة معتمدة)")
      : Core.round2(fin.cost_progress_pct) + "% - " + nmoney(ap[budgetCur === "USD" ? "construction_cost_usd" : "construction_cost_iqd"], budgetCur) +
        TT(" of ", " من ") + nmoney(fin.approved_budget, budgetCur);
    var schedTxt = fin.schedule_progress_pct == null
      ? TT("No updates yet", "لا توجد تحديثات بعد")
      : Core.round2(fin.schedule_progress_pct) + "% · " + esc4(fin.schedule_progress_date || "") +
        (fin.schedule_progress_by ? " · " + esc4(fin.schedule_progress_by) : "");
    var byCur = fin.by_currency || {};
    var curLine = Object.keys(byCur).length > 1
      ? '<p class="muted small">' + TT("Original-currency totals (never added together): ", "الإجماليات بالعملة الأصلية (لا تُجمع معاً): ") +
        Object.keys(byCur).map(function (c) {
          return "<b>" + esc4(c) + "</b> " + nmoney(byCur[c].gross_funding_working, c);
        }).join(" · ") + "</p>"
      : "";

    return (
      '<div class="card" id="acct_summary_card"><h3>' +
        TT("Project Financial Summary (authoritative ledger)", "الملخص المالي للمشروع (السجل المعتمد)") +
        sampleBadge(fin.is_sample) + "</h3>" +
      '<p class="muted small">' +
        TT("Client construction funds are held and managed for the project. They are not Larsa revenue.",
          "أموال تنفيذ العميل محتجزة ومُدارة للمشروع، وليست إيراداً لـ لارسا.") + "</p>" +
      '<div class="table-wrap"><table><tbody>' +
      row(TT("Contract Value", "قيمة العقد"), fin.contract_value != null ? nmoney(fin.contract_value, p.currency || "IQD") : "—") +
      row(TT("Approved Project Budget", "الموازنة المعتمدة"),
        fin.approved_budget ? nmoney(fin.approved_budget, fin.budget_currency || p.currency || "IQD") : TT("Not Available", "غير متاح")) +

      grp(TT("A · Client Fund Control", "أ · حسابات أموال العميل")) +
      row(TT("Gross Client Funding", "إجمالي تمويل العميل") + statusDot(rv.funding.status), iqd(ap.gross_funding_iqd)) +
      row(TT("Initial Consultancy Fee", "أتعاب الاستشارة الأولية"), iqd(ap.initial_fee_iqd)) +
      row("<b>" + TT("Net Construction Funding", "صافي تمويل التنفيذ") + "</b>", "<b>" + iqd(ap.net_construction_funding_iqd) + "</b>") +
      row(TT("Materials", "المواد") + statusDot(rv.material.status), iqd(ap.materials_iqd)) +
      row(TT("Labor", "العمالة") + statusDot(rv.labor.status), iqd(ap.labor_iqd)) +
      row(TT("Other Construction Costs", "تكاليف التنفيذ الأخرى") + statusDot(rv.expense.status), iqd(ap.other_costs_iqd)) +
      row(TT("Approved Actual Cost", "الكلفة الفعلية المعتمدة") + statusDot("green"), "<b>" + iqd(ap.construction_cost_iqd) + "</b>") +
      row(TT("Pending / Unapproved Cost", "الكلفة المعلقة/غير المعتمدة") + statusDot(pn.construction_cost_iqd > 0 ? "yellow" : "green"), iqd(pn.construction_cost_iqd)) +
      row("<b>" + TT("Working Actual Cost", "الكلفة الفعلية العملية") + "</b>" + statusDot(rv.cost.status), "<b>" + iqd(wk.construction_cost_iqd) + "</b>") +
      row(TT("Total Used (incl. fee charged to project)", "إجمالي المستخدم (شامل الأتعاب المحمّلة)"), iqd(ap.total_used_iqd)) +
      row("<b>" + TT("Approved Remaining Client Balance", "رصيد العميل المتبقي المعتمد") + "</b>", "<b>" + iqd(ap.remaining_balance_iqd) + "</b>") +
      row("<b>" + TT("Working Remaining Client Balance", "رصيد العميل المتبقي العملي") + "</b>", "<b>" + iqd(wk.remaining_balance_iqd) + "</b>") +
      row(TT("Refundable Principal", "أصل المبلغ القابل للإرجاع"), iqd(cf.refundable_principal_iqd)) +
      row(TT("Refundable Consultancy Fee", "أتعاب الاستشارة القابلة للإرجاع"), iqd(cf.refundable_fee_iqd)) +
      row("<b>" + TT("Total Refund Due to Client", "إجمالي المسترجع المستحق للعميل") + "</b>", "<b>" + iqd(cf.total_refund_due_iqd) + "</b>") +
      row(TT("Refunded so far (principal)", "المسترجع حتى الآن (أصل)"), iqd(cf.refunded_principal_to_date_iqd)) +

      grp(TT("B · Larsa Company Accounting", "ب · حسابات شركة لارسا")) +
      row(TT("Consultancy Fee Revenue", "إيراد أتعاب الاستشارة"), iqd(co.consultancy_fee_revenue_iqd)) +
      row(TT("Engineering Revenue", "الإيراد الهندسي"), iqd(co.engineering_revenue_iqd)) +
      row(TT("Other Larsa Revenue", "إيرادات لارسا الأخرى"), iqd(co.other_revenue_iqd)) +
      row("<b>" + TT("Larsa Revenue", "إيراد لارسا") + "</b>", "<b>" + iqd(co.larsa_revenue_iqd) + "</b>") +
      row(TT("Larsa Operating Expenses", "مصاريف تشغيل لارسا"), iqd(co.operating_expenses_iqd)) +
      row(TT("Larsa-attributable Project Costs", "تكاليف المشروع على لارسا"), iqd(co.larsa_attributable_project_costs_iqd)) +
      row(TT("Refund / Reversal of Consultancy Fees", "إرجاع/عكس أتعاب الاستشارة"), iqd(co.fee_refunds_reversals_iqd)) +
      row("<b>" + TT("Company Net Profit", "صافي ربح الشركة") + "</b>", "<b>" + iqd(co.company_net_profit_iqd) + "</b>") +

      grp(TT("C · Progress", "ج · التقدم")) +
      row("<b>" + TT("Cost Progress", "التقدم الكلفوي") + "</b>", costTxt) +
      row("<b>" + TT("Schedule / Physical Progress", "التقدم الزمني/الفعلي") + "</b>", schedTxt) +
      "</tbody></table></div>" +
      curLine +
      reliabilityBanner(rev) +
      '<div class="rpt-actions" style="margin-top:8px">' +
      (canWriteAcct() || engineUser().role === "Project Manager" || engineUser().role === "Construction Engineer"
        ? '<button class="btn sm" onclick="acctUpdateProgress(\'' + p.id + '\')">' + TT("Update Progress", "تحديث التقدم") + "</button>" : "") +
      (canWriteAcct() && Number(cf.total_refund_due_iqd) > 0
        ? '<button class="btn sm ghost" onclick="acctRefundModal(\'' + p.id + '\')">' + TT("Refund unused funding…", "إرجاع التمويل غير المستخدم…") + "</button>" : "") +
      '<button class="btn sm ghost" onclick="acctFundingStatementPrint(\'' + p.id + '\')">' + TT("Funding Statement", "كشف التمويل") + "</button>" +
      '<button class="btn sm ghost" onclick="acctClientStatement(\'' + p.id + '\')">' + TT("Internal Accounting Statement", "كشف المحاسبة الداخلي") + "</button>" +
      '<button class="btn sm ghost" onclick="acctShowHistory(\'' + p.id + '\')">' + TT("Accounting History", "السجل المحاسبي") + "</button>" +
      "</div></div>"
    );
  }

  window.acctUpdateProgress = function (pid) {
    var root = document.getElementById("modalRoot");
    if (!root) return;
    var t = today ? today() : new Date().toISOString().slice(0, 10);
    root.innerHTML =
      '<div class="modal-back" onclick="if(event.target===this)closeEditor()"><div class="modal">' +
      '<div class="modal-head"><h3>' + TT("Update Schedule / Physical Progress", "تحديث التقدم الزمني/الفعلي") + '</h3><button class="mini" onclick="closeEditor()">✕</button></div>' +
      '<div class="modal-body"><div class="form-grid">' +
      '<div class="field"><label>' + TT("Completion %", "نسبة الإنجاز %") + '</label><input id="acct_pg_pct" type="number" min="0" max="100" step="0.5"></div>' +
      '<div class="field"><label>' + TT("Update date", "تاريخ التحديث") + '</label><input id="acct_pg_date" type="date" value="' + t + '"></div>' +
      '<div class="field wide"><label>' + TT("Note (optional)", "ملاحظة (اختياري)") + '</label><input id="acct_pg_note"></div>' +
      '</div><p class="muted small">' + TT("Every update is kept permanently in the progress history.", "يُحفظ كل تحديث بشكل دائم في سجل التقدم.") + "</p></div>" +
      '<div class="modal-foot"><button class="btn ghost" onclick="closeEditor()">' + TT("Cancel", "إلغاء") + '</button><button class="btn" id="acct_pg_go">' + TT("Save Progress", "حفظ التقدم") + "</button></div></div></div>";
    document.body.classList.add("modal-open");
    document.getElementById("acct_pg_go").onclick = function () {
      var pctV = Number(document.getElementById("acct_pg_pct").value);
      if (!(pctV >= 0 && pctV <= 100)) { toast4(TT("Percent must be 0–100.", "النسبة بين ٠ و١٠٠.")); return; }
      keepContext();
      rpc("acct_record_progress", {
        actor: actor(), p_project_id: pid, p_percent: pctV,
        p_date: document.getElementById("acct_pg_date").value || null,
        p_note: document.getElementById("acct_pg_note").value || null,
      }).then(function () { try { closeEditor(); } catch (e) {} refresh(false); })
        .catch(function (e) { toast4(String(e.message || e)); });
    };
  };

  window.acctRefundModal = function (pid) {
    rpc("acct_compute_refund", { p_project_id: pid, p_refund_amount_iqd: null, p_manual_allocations: null }).then(function (calc) {
      var root = document.getElementById("modalRoot");
      if (!root) return;
      root.innerHTML =
        '<div class="modal-back" onclick="if(event.target===this)closeEditor()"><div class="modal">' +
        '<div class="modal-head"><h3>' + TT("Client Refund — Unused Funding", "إرجاع للعميل — تمويل غير مستخدم") + '</h3><button class="mini" onclick="closeEditor()">✕</button></div>' +
        '<div class="modal-body"><div class="preview">' +
        TT("Unused Net Funding", "صافي التمويل غير المستخدم") + ": <b>" + iqd(calc.unused_net_funding_iqd) + "</b><br>" +
        TT("Refundable Consultancy Fee", "الأتعاب القابلة للإرجاع") + ": <b>" + iqd(calc.refundable_fee_iqd) + "</b><br>" +
        TT("Total Client Refund", "إجمالي المسترجع للعميل") + ": <b>" + iqd(calc.total_refund_iqd) + "</b><br>" +
        TT("Final Fee Retained", "الأتعاب النهائية المحتفظ بها") + ": <b>" + iqd(calc.retained_fee_iqd) + "</b></div>" +
        '<div class="form-grid"><div class="field"><label>' + TT("Partial refund amount (IQD, blank = all unused)", "مبلغ الإرجاع الجزئي (دينار، فارغ = الكل)") + '</label><input id="acct_rf_amt" type="number"></div>' +
        '<div class="field"><label>' + TT("Settlement exchange rate (optional)", "سعر صرف التسوية (اختياري)") + '</label><input id="acct_rf_rate" type="number" step="0.01"></div>' +
        '<div class="field wide"><label>' + TT("Reason", "السبب") + '</label><input id="acct_rf_reason"></div></div>' +
        '<p class="muted small">' + TT("Allocation uses documented FIFO across funding entries at each entry's own snapshotted consultancy rate and exchange rate. Posting requires the protected approval workflow.", "التوزيع يعتمد FIFO الموثق على دفعات التمويل بنسبة الأتعاب وسعر الصرف المثبتين لكل دفعة. الترحيل يتطلب مسار الموافقة المحمي.") + "</p>" +
        '<div id="acct_rf_msg" class="muted small"></div></div>' +
        '<div class="modal-foot"><button class="btn ghost" onclick="closeEditor()">' + TT("Cancel", "إلغاء") + '</button><button class="btn" id="acct_rf_go">' + TT("Draft settlement & request approval", "إعداد التسوية وطلب الموافقة") + "</button></div></div></div>";
      document.body.classList.add("modal-open");
      document.getElementById("acct_rf_go").onclick = function () {
        var amt = Number(document.getElementById("acct_rf_amt").value) || null;
        var srate = Number(document.getElementById("acct_rf_rate").value) || null;
        var reason = document.getElementById("acct_rf_reason").value || "";
        rpc("acct_create_refund_settlement", {
          actor: actor(), p_project_id: pid, p_refund_amount_iqd: amt,
          p_manual_allocations: null, p_settlement_rate: srate, p_reason: reason,
        }).then(function (r) {
          var sid = r && r.settlement && r.settlement.id;
          try { closeEditor(); } catch (e) {}
          protectedActionModal("post_refund", TT("Post client refund", "ترحيل الإرجاع للعميل"), pid,
            { settlement_id: sid },
            TT("Total refund: ", "إجمالي الإرجاع: ") + "<b>" + iqd(r.settlement.total_refund) + "</b> (" +
            TT("principal ", "الأصل ") + iqd(r.settlement.unused_net_funding) + " + " +
            TT("refundable fee ", "أتعاب قابلة للإرجاع ") + iqd(r.settlement.refundable_fee) + ")");
        }).catch(function (e) {
          var el = document.getElementById("acct_rf_msg"); if (el) el.textContent = String(e.message || e);
        });
      };
    }).catch(function (e) { toast4(String(e.message || e)); });
  };

  window.acctShowHistory = function (pid) {
    rpc("acct_get_audit", { p_project_id: pid, p_before: null, p_limit: 200 }).then(function (rows) {
      var root = document.getElementById("modalRoot");
      if (!root) return;
      var body = (rows || []).map(function (r) {
        return "<tr><td>" + esc4(String(r.at || "").replace("T", " ").slice(0, 16)) + "</td><td>" + esc4(r.actor_email || "") +
          '<div class="muted small">' + esc4(r.actor_role || "") + "</div></td><td><b>" + esc4(r.action || "") + "</b>" +
          '<div class="muted small">' + esc4(r.details || r.reason || "") + "</div></td></tr>";
      }).join("") || '<tr><td colspan="3" class="muted">' + TT("No accounting events yet.", "لا توجد أحداث محاسبية بعد.") + "</td></tr>";
      root.innerHTML =
        '<div class="modal-back" onclick="if(event.target===this)closeEditor()"><div class="modal" style="max-width:760px">' +
        '<div class="modal-head"><h3>' + TT("Permanent Accounting History", "السجل المحاسبي الدائم") + '</h3><button class="mini" onclick="closeEditor()">✕</button></div>' +
        '<div class="modal-body"><p class="muted small">' + TT("Append-only and backend-controlled: history cannot be edited or deleted from the app.", "سجل إلحاقي يتحكم به الخادم: لا يمكن تعديل التاريخ أو حذفه من التطبيق.") + "</p>" +
        '<div class="table-wrap"><table><thead><tr><th>' + TT("When (UTC)", "التوقيت (UTC)") + "</th><th>" + TT("Who", "من") + "</th><th>" + TT("What", "ماذا") + "</th></tr></thead><tbody>" + body + "</tbody></table></div></div>" +
        '<div class="modal-foot"><button class="btn ghost" onclick="closeEditor()">' + TT("Close", "إغلاق") + "</button></div></div></div>";
      document.body.classList.add("modal-open");
    }).catch(function (e) { toast4(String(e.message || e)); });
  };

  var origXRenderProject = null;
  /* ---------------- the project workspace: everything on one page ----------------
     Opening a project gives you the whole project: the financial
     summary, and every ledger you can record into — funding,
     materials, labour, expenses, revenue — with its own Add button,
     all on the project page. Nothing here needs a trip to another
     section, and the project stays locked in the editor so an entry
     can never land on the wrong project. */
  var WORKSPACE_KINDS = [
    { coll: "funding", perm: "funding",
      en: "Funding received", ar: "التمويل المستلم",
      addEn: "Add funding", addAr: "إضافة تمويل" },
    { coll: "materials", perm: "materials",
      en: "Materials", ar: "المواد",
      addEn: "Add material", addAr: "إضافة مادة" },
    { coll: "projectLabor", perm: "labor",
      en: "Workforce / Labour", ar: "العمالة",
      addEn: "Add labour", addAr: "إضافة عمالة" },
    { coll: "expenses", perm: "expenses",
      en: "Other costs", ar: "التكاليف الأخرى",
      addEn: "Add cost", addAr: "إضافة تكلفة" },
    { coll: "revenue", perm: "revenue",
      en: "Revenue", ar: "الإيرادات",
      addEn: "Add revenue", addAr: "إضافة إيراد" },
  ];

  function canCreateColl(coll) {
    try { if (typeof can === "function") return can("create", coll === "projectLabor" ? "labor" : coll); }
    catch (e) {}
    return canWriteAcct();
  }
  /* Opens the editor with this project locked in, and returns here on save.
     Uses the engine's own linked-add path so the existing behaviour and
     permission checks are preserved exactly. */
  window.acctAddHere = function (coll, pid) {
    var backToWorkspace = function () {
      // Come back to the one-page project workspace, not to the single
      // ledger tab for whatever was just added.
      try { window.__larsaReturnProjectTab = "summary"; } catch (e) {}
    };
    try {
      if (typeof window.addLinked310 === "function") {
        var r = window.addLinked310(coll, pid);
        backToWorkspace();
        return r;
      }
      if (typeof window.addLinked === "function") {
        var r2 = window.addLinked(coll, pid);
        backToWorkspace();
        return r2;
      }
    } catch (e) {}
    window.__larsaReturnProjectId = pid;
    backToWorkspace();
    try { window.xAdd(coll, pid); } catch (e) { try { openEditor(coll, null); } catch (e2) {} }
  };

  function workspaceRows(coll, pid) {
    var list = (state[coll] || []).filter(function (r) { return r.projectId === pid; });
    list.sort(function (a, b) { return String(b.date).localeCompare(String(a.date)); });
    return list;
  }
  function workspaceTable(coll, rows) {
    try {
      if (coll === "expenses" && typeof xExpenseTable === "function") return xExpenseTable(rows);
      if (coll === "materials" && typeof xMaterialTable === "function") return xMaterialTable(rows);
      if (coll === "projectLabor" && typeof xLaborTable === "function") return xLaborTable(rows);
      if (coll === "funding" && typeof xLedger === "function") {
        return xLedger("funding", rows, [
          { label: TT("Date", "التاريخ"), get: function (r) { return r.date; } },
          { label: TT("Payer", "الدافع"), get: function (r) { return esc4(r.payerName || r.description || "—"); } },
          { label: TT("Gross", "الإجمالي"), r: 1, get: function (r) { return nmoney(r.amount, r.currency); } },
          { label: TT("Fee", "الأتعاب"), r: 1, get: function (r) { return r.waived ? TT("Waived", "معفى") : nmoney(r.consultancyFee, r.currency); } },
          { label: TT("Net construction", "صافي التنفيذ"), r: 1, get: function (r) { return nmoney(r.netConstruction, r.currency); } },
          { label: TT("Status", "الحالة"), get: function (r) { return '<span class="pill">' + esc4(r.status) + "</span>"; } },
        ]);
      }
      if (typeof xLedger === "function") {
        return xLedger(coll, rows, [
          { label: TT("Date", "التاريخ"), get: function (r) { return r.date; } },
          { label: TT("Description", "الوصف"), get: function (r) { return esc4(r.description || r.itemName || r.notes || "—"); } },
          { label: TT("Amount", "المبلغ"), r: 1, get: function (r) { return nmoney(r.amount, r.currency); } },
          { label: TT("Status", "الحالة"), get: function (r) { return '<span class="pill">' + esc4(r.status) + "</span>"; } },
        ]);
      }
    } catch (e) { console.warn("[acct-cloud] workspace table:", e); }
    return '<p class="muted small">' + TT("Unable to render this ledger.", "تعذر عرض هذا السجل.") + "</p>";
  }

  function projectWorkspaceHTML(p) {
    var html = '<div id="acct_workspace"><h3>' + TT("Project entries", "قيود المشروع") + "</h3></div>";
    WORKSPACE_KINDS.forEach(function (k) {
      var rows = workspaceRows(k.coll, p.id);
      html += '<div class="card acct-ws-card"><h3>' + TT(k.en, k.ar) +
        ' <span class="muted small">(' + rows.length + ")</span></h3>" +
        (rows.length
          ? workspaceTable(k.coll, rows)
          : '<p class="muted small">' + TT("Nothing recorded yet.", "لا توجد قيود بعد.") + "</p>") +
        "</div>";
    });
    return html;
  }

  // Workspace archive intentionally does not set the old financial-delete
  // archived_at field: all historical accounting totals remain unchanged.
  var showProjectArchive = false;
  var projectListOverride = null;
  window.acctBeforeSectionChange = function(id){
    if(ACCT.on&&id==="projects")showProjectArchive=projectListOverride===null?false:projectListOverride;
  };
  function openProjectListMode(archive){
    projectListOverride=!!archive;try{showSection("projects");}finally{projectListOverride=null;}
  }
  window.acctOpenFundingProjects = function(){
    if(typeof can!=="function" || !can("create","funding") || !can("view","projects"))return;
    showSection("projects");
  };
  function archivedProject(id) { var p=projectRow(id); return !!(p && p.workspace_archived_at); }
  window.acctBackToProjectList=function(id){
    var archive=null;
    if(ACCT.on&&id&&window.xProject===id){
      try{var p=projectRow(id);if(p&&visibleProject(id))archive=!!p.workspace_archived_at;}catch(_){}
    }
    if(archive!==null)openProjectListMode(archive);else showSection("projects");
  };
  function manageProjectDialog(id, action) {
    var p=projectRow(id), root=document.getElementById("modalRoot"), request=window.__larsaAccountingProjectRequest;
    if(!root || !p || engineUser().role!=="Owner / Super Admin")return;
    var version=p.updated_at, deleting=action==="delete", restoring=action==="restore";
    var title=deleting?TT("Permanently delete project?","حذف المشروع نهائياً؟"):restoring?TT("Restore project?","استعادة المشروع؟"):TT("Archive project?","أرشفة المشروع؟");
    var label=deleting?TT("Delete permanently","حذف نهائي"):restoring?TT("Restore","استعادة"):TT("Archive","أرشفة");
    var copy=deleting?TT("This permanently deletes the project. You cannot undo this.","سيُحذف المشروع نهائياً ولا يمكن التراجع عن ذلك."):
      restoring?TT("Return this project to Projects.","إعادة هذا المشروع إلى قائمة المشاريع."):
      TT("Move this project to Archived Projects. You can restore it anytime. Financial records stay in place.","نقل المشروع إلى الأرشيف مع حفظ السجلات المالية. يمكنك استعادته في أي وقت.");
    root.innerHTML='<div class="modal-back"><div class="modal" style="max-width:460px"><div class="modal-head"><h3></h3></div><div class="modal-body"><strong></strong><p class="archive-copy"></p><p class="editor-inline-error" hidden role="alert"></p></div><div class="modal-foot"><button class="btn ghost"></button><button class="btn archive-go" disabled></button></div></div></div>';
    document.body.classList.add("modal-open");
    root.querySelector("h3").textContent=title;
    root.querySelector("strong").textContent=[p.code,p.name].filter(Boolean).join(" · ");
    root.querySelector(".archive-copy").textContent=copy;
    var go=root.querySelector(".archive-go"),cancel=root.querySelector(".ghost"),notice=root.querySelector(".editor-inline-error");
    cancel.textContent=TT("Cancel","إلغاء");
    cancel.onclick=function(){closeEditor();};
    go.textContent=TT("Checking…","جارٍ التحقق…");
    if(deleting)go.classList.add("project-delete");
    var heading=root.querySelector("h3"), description=root.querySelector(".archive-copy");
    var modal=go.closest(".modal"), verification=null;
    var transactions=ACCT.txns.filter(function(t){return t.project_id===id;}).length;
    var receipts=ACCT.receipts.filter(function(r){return r.project_id===id;}).length;
    function explainLinked(){
      if(!go.isConnected)return;
      heading.textContent=TT("This project has records","للمشروع سجلات مرتبطة");
      var counts=[];
      if(transactions)counts.push(transactions+" "+TT(transactions===1?"transaction":"transactions","حركة مالية"));
      if(receipts)counts.push(receipts+" "+TT(receipts===1?"receipt":"receipts","إيصال"));
      description.textContent=(counts.length ? counts.join(" · ")+". " : "")+
        (p.workspace_archived_at ? TT("This project is already archived. Its records prevent permanent deletion.","المشروع مؤرشف بالفعل. لا يمكن حذفه نهائياً لوجود سجلات مرتبطة.") :
          TT("You can archive this project to hide it from Projects and keep its history. Linked records prevent permanent deletion.","يمكنك أرشفة المشروع لإخفائه مع حفظ سجلاته. لا يمكن حذفه نهائياً لوجود سجلات مرتبطة."));
      notice.hidden=true;go.classList.remove("project-delete");
      if(p.workspace_archived_at)go.remove();
      go.textContent=TT("Review archive","مراجعة الأرشفة");
      go.disabled=false;
      go.onclick=function(){manageProjectDialog(id,"archive");};
      cancel.textContent=TT("Close","إغلاق");
    }
    function verify(failed){
      if(!go.isConnected)return;
      heading.textContent=TT("Confirm your access","تأكيد صلاحيتك");
      description.textContent=TT("Enter your Larsa password to continue. You’ll review the project before any changes are made.","أدخل كلمة مرور لارسا للمتابعة. ستراجع المشروع قبل إجراء أي تغيير.");
      go.classList.remove("project-delete");
      if(!verification){
        var field=document.createElement("label");
        field.className="field";
        field.textContent=TT("Larsa password","كلمة مرور لارسا");
        verification=document.createElement("input");
        verification.type="password";
        verification.autocomplete="current-password";
        verification.style.minHeight="44px";
        // This is a temporary verification field, never an editable project value.
        ["input","change"].forEach(function(name){verification.addEventListener(name,function(e){e.stopPropagation();});});
        verification.addEventListener("keydown",function(e){
          if(e.key==="Enter"){e.preventDefault();if(!e.repeat&&!go.disabled)go.click();}
        });
        field.appendChild(verification);notice.before(field);
      }
      go.textContent=TT("Verify","تحقق");go.disabled=false;
      notice.hidden=!failed;
      if(failed)notice.textContent=TT("Couldn’t verify access. Check your password and connection, then try again.","تعذّر التحقق. راجع كلمة المرور والاتصال ثم حاول مرة أخرى.");
      go.onclick=function(){
        if(go.disabled||!verification)return;
        if(!verification.value.trim()){verification.focus();return;}
        var password=verification.value;
        verification.value="";verification.disabled=true;
        go.disabled=true;go.textContent=TT("Checking…","جارٍ التحقق…");notice.hidden=true;
        run(true,password);
      };
      verification.disabled=false;verification.focus();
    }
    function fail(message){
      if(!notice.isConnected)return;
      modal.removeAttribute("aria-busy");
      if(verification)verification.closest("label").remove();
      verification=null;go.remove();cancel.disabled=false;
      cancel.textContent=TT("Close","إغلاق");
      notice.hidden=false;notice.textContent=String(message);
    }
    async function run(check,password){
      try{
        if(typeof request!=="function")throw new Error(TT("Reopen Accounting from Larsa Control.","افتح المحاسبة من منصة لارسا."));
        var result=await request(check?"access":action,id,version,password);
        if(result&&result.needsVerification){
          modal.removeAttribute("aria-busy");cancel.disabled=false;
          return verify(result.failed);
        }
        if(!result || result.ok!==true)throw new Error(TT("Project change was not confirmed. Refresh Projects.","لم يتم التأكيد. حدّث صفحة المشاريع."));
        if(check){
          if(!go.isConnected)return;
          if(verification){
            verification.closest("label").remove();verification=null;
            heading.textContent=title;description.textContent=copy;notice.hidden=true;
            cancel.focus();
          }
          if(deleting && result.can_delete!==true)return explainLinked();
          go.classList.toggle("project-delete",deleting);
          go.textContent=label;go.disabled=false;go.onclick=submitChange;return;
        }
        if(deleting){
          if(result.deleted!==id)throw new Error(TT("Deletion was not confirmed.","لم يتم تأكيد الحذف."));
          ACCT.projects=ACCT.projects.filter(function(row){return row.id!==id;});
          state.projects=state.projects.filter(function(row){return row.id!==id;});
          pendingProjectAccounting.delete(id);
          window.forgetDeletedProject?.(id);
        }else{
          if(!result.project||result.project.id!==id||!!result.project.workspace_archived_at===restoring)throw new Error(TT("Refresh Projects to check the result.","حدّث قائمة المشاريع للتحقق."));
          Object.assign(projectRow(id)||p,result.project);
          var local=(state.projects||[]).find(function(row){return row.id===id;});
          if(local)local._acct=result.project;
          showProjectArchive=!restoring;
        }
        if(go.isConnected){
          closeEditor(); window.xProject=null; window.xTab=null; openProjectListMode(showProjectArchive);
        }
        refresh();
        toast4(deleting?TT("Project deleted","تم حذف المشروع"):restoring?TT("Project restored","تمت استعادة المشروع"):TT("Project archived","تمت أرشفة المشروع"));
      }catch(err){fail(err.message||err);}
    }
    function submitChange(){
      if(go.disabled||verification)return;
      modal.setAttribute("aria-busy","true");go.disabled=true;cancel.disabled=true;
      go.textContent=TT("Saving…","جارٍ الحفظ…");run(false);
    }
    // Existing ledger rows prove a deletion is unavailable. Only the server can allow it.
    if(deleting&&(transactions||receipts))explainLinked();
    else run(true);
  }
  function projectAction(id,action){
    var button=document.createElement("button");
    button.type="button";button.className="mini project-"+action;
    button.textContent=action==="delete"?TT("Delete permanently","حذف نهائي"):action==="restore"?TT("Restore","استعادة"):TT("Archive","أرشفة");
    button.addEventListener("click",function(e){e.stopPropagation();manageProjectDialog(id,action);});
    return button;
  }
  function wrapProjectList() {
    if(typeof RENDERERS==="undefined"||typeof RENDERERS.projects!=="function")return;
    var original=RENDERERS.projects;
    var wrapped=function(){
      if(!ACCT.on)return original.apply(this,arguments);
      var all=state.projects;
      try{
        state.projects=all.filter(function(p){
          var row=projectRow(p.id);
          return !!row&&visibleProject(row.id)&&(showProjectArchive?!!row.workspace_archived_at:!row.workspace_archived_at&&!row.archived_at);
        });
        original.apply(this,arguments);
      } finally { state.projects=all; }
      var view=document.getElementById("view"), header=view&&view.querySelector(".page-head");
      if(!header)return;
      var heading=header.querySelector("h1");
      if(heading)heading.textContent=showProjectArchive?TT("Archived Projects","المشاريع المؤرشفة"):TT("Construction Projects","مشاريع التنفيذ");
      var tabs=document.createElement("div");tabs.className="seg big";
      tabs.setAttribute("role","group");tabs.setAttribute("aria-label",TT("Project list","قائمة المشاريع"));
      [false,true].forEach(function(archive){
        var button=document.createElement("button");button.type="button";
        button.textContent=archive?TT("Archived Projects","المشاريع المؤرشفة"):TT("Active Projects","المشاريع النشطة");
        button.className=archive===showProjectArchive?"on":"";
        button.setAttribute("aria-pressed",String(archive===showProjectArchive));
        button.onclick=function(){if(showProjectArchive!==archive){showProjectArchive=archive;render();}};
        tabs.appendChild(button);
      });
      header.appendChild(tabs);
      if(showProjectArchive){
        header.querySelectorAll("button[onclick*='addNew']").forEach(function(b){b.remove();});
      }
      view.querySelectorAll("tr[onclick]").forEach(function(row){
        var match=(row.getAttribute("onclick")||"").match(/openProjectDetail\('([^']+)'\)/);
        if(!match)return;
        var id=match[1], cell=row.lastElementChild;
        if(!cell)return;
        if(showProjectArchive)cell.querySelectorAll("button").forEach(function(b){if(!/^(Open|فتح)$/.test(b.textContent.trim()))b.remove();});
        if(engineUser().role==="Owner / Super Admin"&&projectRow(id)){
          var actions=document.createElement("div"); actions.className="project-actions";
          while(cell.firstChild)actions.appendChild(cell.firstChild);
          actions.append(projectAction(id,showProjectArchive?"restore":"archive"),projectAction(id,"delete"));
          cell.appendChild(actions);
        }
      });
    };
    RENDERERS.projects=wrapped;
    window.renderProjects=wrapped;
  }
  function projectAssignmentNames(assigned,roster,empty){
    if(!Array.isArray(assigned))return TT('Assignment information unavailable','معلومات التعيين غير متاحة');
    var ids=Array.from(new Set(emailList(assigned))),names=[],unknown=0;
    if(!ids.length)return assigned.length?TT('Assignment information unavailable','معلومات التعيين غير متاحة'):empty;
    ids.forEach(function(id){var match=roster.find(function(p){return p.email===id;}),name=match&&typeof match.name==='string'?match.name.trim():'';
      if(!name||name.indexOf('@')!==-1||name.toLowerCase()===id||name.length>200){unknown++;return;}names.push(name);});
    if(unknown)names.push(TT('Name unavailable','الاسم غير متاح')+(unknown>1?' ('+unknown+')':''));
    return names.join(' · ');
  }
  function projectAssignmentStrip(pid,view){
    var p=projectRow(pid),m=ACCT.myPerms;
    if(!ACCT.on||window.__larsaProductionMode!==true||typeof window.__larsaCanProject!=='function'||window.xProject!==pid||!p||p.archived_at||!visibleProject(pid)||typeof can!=='function'||!can('view','projects')||!m||m.view!==true||!view)return;
    var header=view.querySelector('.page-head');if(!header||view.querySelector('#acct-project-assignment-strip'))return;
    var roster=acctRoster(),projectApprovers=Array.isArray(p.assigned_approvers)?Array.from(new Set(emailList(p.assigned_approvers))):null,area=(ACCT.settings||{}).area_approvers||{},lines=[];
    if(projectApprovers!==null)[['funding','Funding','التمويل'],['material','Materials','المواد'],['labor','Labor','العمالة'],['expense','Expenses','المصاريف'],['revenue','Revenue','الإيرادات'],['adjustment','Adjustments','التسويات']].forEach(function(k){var a=Array.from(new Set(emailList(area[k[0]])));if(!a.length)return;var match=projectApprovers.length?a.filter(function(id){return projectApprovers.includes(id);}):a;
      lines.push('<li><strong>'+esc4(TT(k[1],k[2]))+':</strong> '+esc4(projectAssignmentNames(match,roster,TT('No matching named approver — review setup','لا يوجد معتمِد مطابق — راجع الإعدادات')))+'</li>');});
    var strip=document.createElement('section');strip.id='acct-project-assignment-strip';strip.className='card small';strip.setAttribute('aria-label',TT('Configured project assignments','تعيينات المشروع'));
    strip.innerHTML='<div style="display:flex;flex-wrap:wrap;gap:8px 24px;overflow-wrap:anywhere"><div><strong>'+esc4(TT('Assigned accountant','المحاسب المعيّن'))+'</strong><div>'+esc4(projectAssignmentNames(p.assigned_accountants,roster,TT('No named accountant','لا يوجد محاسب معيّن')))+'</div></div><div><strong>'+esc4(TT('Assigned approver','المعتمِد المعيّن'))+'</strong><div>'+esc4(projectAssignmentNames(projectApprovers,roster,TT('No named project approver','لا يوجد معتمِد مشروع معيّن')))+'</div></div></div>'+(lines.length?'<details style="margin-top:8px"><summary>'+esc4(TT('Configured area approval assignments','تعيينات الاعتماد حسب القسم'))+'</summary><ul>'+lines.join('')+'</ul></details>':'')+'<p class="muted small">'+esc4(TT('Assignment does not grant permission. Existing approval rules still apply.','التعيين لا يمنح الصلاحية. تبقى قواعد الاعتماد الحالية مطبقة.'))+'</p>';
    header.after(strip);
  }
  function wrapProjectView() {
    if (origXRenderProject) return;
    origXRenderProject = window.xRenderProject;
    if (typeof origXRenderProject !== "function") return;
    window.xRenderProject = function () {
      var out = origXRenderProject.apply(this, arguments);
      try {
        if (!ACCT.on) return out;
        var pid = window.xProject;
        var view = document.getElementById("view");
        addApprovedClientStatementButton(pid,view);
        projectAssignmentStrip(pid,view);
        var tab = window.xTab || "summary";
        if (!pid || (tab !== "summary" && tab !== "financials")) return out;
        var p = (state.projects || []).filter(function (x) { return x.id === pid; })[0];
        if (!p) return out;
        if (!view || document.getElementById("acct_summary_card")) return out;
        var holder = document.createElement("div");
        holder.innerHTML = summaryCardHTML(p) + projectWorkspaceHTML(p);
        var firstCard = view.querySelector(".card");
        var anchor = firstCard && firstCard.parentNode ? firstCard.nextSibling : null;
        while (holder.firstChild) {
          var node = holder.firstChild;
          if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(node, anchor);
          else view.appendChild(node);
        }
      } catch (e) { console.warn("[acct-cloud] project workspace:", e); }
      return out;
    };
  }

  /* ---------------- settings: platform defaults, sample data, approvals ---------------- */
  function settingsCardsHTML() {
    var s = ACCT.settings || {};
    var pending = ACCT.approvals.filter(function (x) { return x.status === "pending"; });
    var sampleCount = ACCT.txns.filter(function (t) { return t.is_sample; }).length;
    var html = '<div class="card"><h3>' + TT("Accounting Platform Defaults", "الإعدادات الافتراضية للمحاسبة (المنصة)") + "</h3>" +
      '<p class="muted small">' + TT("Defined by the Platform Super Admin (the software owner). Changing them never recalculates historical records.", "يحددها مشرف المنصة (مالك النظام). تغييرها لا يعيد احتساب السجلات التاريخية أبداً.") + "</p>" +
      '<div class="form-grid">' +
      '<div class="field"><label>' + TT("Default exchange rate (1 USD = X IQD)", "سعر الصرف الافتراضي") + '</label><input id="acct_ps_rate" type="number" step="0.01" value="' + (s.default_exchange_rate || "") + '"' + (ACCT.isPlatformAdmin ? "" : " disabled") + "></div>" +
      '<div class="field"><label>' + TT("Default consultancy fee %", "نسبة أتعاب الاستشارة الافتراضية %") + '</label><input id="acct_ps_fee" type="number" step="0.1" value="' + Core.round2((s.default_fee_rate || 0) * 100) + '"' + (ACCT.isPlatformAdmin ? "" : " disabled") + "></div>" +
      '<div class="field"><label>' + TT("Default basis", "الأساس الافتراضي") + '</label><select id="acct_ps_basis"' + (ACCT.isPlatformAdmin ? "" : " disabled") + ">" +
      ["funding", "income", "total_expenses", "materials_only", "labor_only"].map(function (b) { return '<option value="' + b + '"' + (s.default_fee_basis === b ? " selected" : "") + ">" + esc4(feeLabel(b)) + "</option>"; }).join("") + "</select></div>" +
      '<div class="field"><label>' + TT("Record fees as", "تسجيل الأتعاب") + '</label><select id="acct_ps_treat"' + (ACCT.isPlatformAdmin ? "" : " disabled") + ">" +
      ["deduct_from_funding", "project_expense", "larsa_revenue"].map(function (t) { return '<option value="' + t + '"' + (s.default_fee_treatment === t ? " selected" : "") + ">" + esc4(feeLabel(t)) + "</option>"; }).join("") + "</select></div>" +
      "</div>" +
      '<h4 style="margin:10px 0 2px">' + TT("Area approvers (dual control)", "معتمِدو الأقسام (رقابة مزدوجة)") + "</h4>" +
      '<p class="muted small">' + TT("Who approves each area. The approver must be someone other than whoever entered it.",
        "من يعتمد كل قسم. يجب أن يكون المعتمِد شخصاً غير من أدخل القيد.") + "</p>" +
      '<div class="form-grid">' +
      [["funding", TT("Funding", "التمويل")], ["material", TT("Materials", "المواد")], ["labor", TT("Labor", "العمالة")],
       ["expense", TT("Expenses", "المصاريف")], ["revenue", TT("Revenue", "الإيرادات")], ["adjustment", TT("Adjustments", "التسويات")]].map(function (a) {
        var cur_ = ((s.area_approvers || {})[a[0]] || []);
        return '<div class="field wide"><label>' + a[1] + "</label>" +
          rosterPicker("acct_area_" + a[0], cur_) + "</div>";
      }).join("") +
      "</div>" +
      (ACCT.isPlatformAdmin
        ? '<div class="rpt-actions"><button class="btn sm" onclick="acctSavePlatform()">' + TT("Save platform defaults (email code)", "حفظ إعدادات المنصة (رمز بريدي)") + "</button></div>"
        : '<p class="muted small">' + TT("Read-only: you are not a Platform Super Admin.", "للقراءة فقط: لست مشرف المنصة.") + "</p>") +
      "</div>";

    html += '<div class="card"><h3>' + TT("Sample Accounting Data", "بيانات المحاسبة التجريبية") + "</h3>";
    if (s.sample_state === "seeded" && sampleCount > 0) {
      html += '<p class="muted small">' + sampleCount + TT(" sample records are active (marked internally). They behave like real records and are removed only through the protected workflow. Removal never touches real records and sample data is never seeded again.", " سجلاً تجريبياً فعالاً (معلّمة داخلياً). تعمل كسجلات حقيقية وتُزال فقط عبر المسار المحمي. الإزالة لا تمس السجلات الحقيقية ولن تُزرع البيانات التجريبية مجدداً.") + "</p>" +
        (canWriteAcct() ? '<button class="btn sm danger" onclick="acctRemoveSamples()">' + TT("Remove Sample Data", "إزالة البيانات التجريبية") + "</button>" : "");
    } else if (convertedProjects().length) {
      html += '<p class="muted small">' + TT("Converted example projects are included in the ledger. Verify their source documents.",
        "المشاريع التجريبية المحوّلة مدرجة في السجلات. تحقق من مستنداتها الأصلية.") + "</p>";
    } else if (s.sample_state === "removed") {
      html += '<p class="muted small">' + TT("Sample data was removed on ", "أُزيلت البيانات التجريبية في ") + esc4(String(s.sample_removed_at || "").slice(0, 10)) + TT(" and will not be seeded again.", " ولن تُزرع مجدداً.") + "</p>";
    } else {
      var localRecords = blobHasAccountingData();
      html += '<p class="muted small">' + (localRecords
        ? TT("Existing accounting records are still stored in this browser. The empty shared ledger can import them.", "لا تزال سجلات المحاسبة الحالية محفوظة في هذا المتصفح. يمكن استيرادها إلى الدفتر المشترك الفارغ.")
        : TT("Sample records can be added to an empty shared ledger from this page.", "يمكن إضافة سجلات تجريبية إلى الدفتر المشترك الفارغ من هذه الصفحة.")) + "</p>";
      if (emptySharedLedger() && canWriteAcct() && (localRecords || s.sample_state === "never_seeded")) {
        html += '<button class="btn sm" onclick="acctInitializeLedger(' + localRecords + ')">' +
          (localRecords ? TT("Import Local Records", "استيراد السجلات المحلية") : TT("Add Sample Records", "إضافة سجلات تجريبية")) + "</button>";
      }
    }
    html += "</div>";

    var PERM_KEYS = ["view","create","edit_own_unapproved","edit_any_unapproved","submit_review","review","approve","reject",
      "print_receipts","reprint_receipts","post_refunds","approve_refunds","reopen_approved","export_working","export_approved","self_approve"];
    html += '<div class="card"><h3>' + TT("Accounting Permissions (per accountant)", "صلاحيات المحاسبة (لكل محاسب)") + "</h3>" +
      '<p class="muted small">' + TT("Role defaults apply automatically (an Accountant enters and submits; Management reviews and approves). Explicit per-user grants below override the defaults — configured only by the Platform Super Admin with an email code. A creator never approves their own entry unless the separate self-approval permission is granted.",
        "تُطبَّق افتراضيات الأدوار تلقائياً (المحاسب يُدخل ويُرسل؛ الإدارة تراجع وتعتمد). المنح الصريحة أدناه تتجاوز الافتراضيات — يضبطها مشرف المنصة فقط برمز بريدي. لا يعتمد المُدخل قيده إلا بصلاحية الاعتماد الذاتي المنفصلة.") + "</p>";
    if (ACCT.permissions.length) {
      html += '<div class="table-wrap"><table><thead><tr><th>' + TT("Accountant", "المحاسب") + "</th><th>" + TT("Explicit grants", "المنح الصريحة") + "</th></tr></thead><tbody>" +
        ACCT.permissions.map(function (perm) {
          var g = perm.grants || {};
          var txt = Object.keys(g).map(function (k) { return (g[k] ? "+" : "−") + k; }).join(", ") || "—";
          return "<tr><td>" + esc4(perm.email) + "</td><td class=\"muted small\">" + esc4(txt) + "</td></tr>";
        }).join("") + "</tbody></table></div>";
    }
    if (ACCT.isPlatformAdmin) {
      var roster = acctRoster();
      html += '<div class="form-grid"><div class="field wide"><label>' + TT("Accountant", "المحاسب") + "</label>" +
        (roster.length
          ? '<select id="acct_perm_email"><option value="">' + TT("Choose a person…", "اختر شخصاً…") + "</option>" +
            roster.map(function (p) {
              return '<option value="' + esc4(p.email) + '">' + esc4(p.name) + (p.role ? " — " + esc4(p.role) : "") + "</option>";
            }).join("") + "</select>"
          : '<input id="acct_perm_email" type="email" placeholder="name@larsaeng.com">') +
        "</div></div>" +
        '<div class="form-grid">' + PERM_KEYS.map(function (k) {
          return '<div class="field"><label class="small"><input type="checkbox" class="acct-perm-box" data-perm="' + k + '"> ' + k + "</label></div>";
        }).join("") + "</div>" +
        '<div class="rpt-actions"><button class="btn sm" onclick="acctSavePerms()">' + TT("Save permissions (email code)", "حفظ الصلاحيات (رمز بريدي)") + "</button></div>";
    }
    html += "</div>";
    html += '<div class="card"><h3>' + TT("Protected Accounting Approvals", "موافقات المحاسبة المحمية") + "</h3>";
    if (!pending.length) html += '<p class="muted small">' + TT("No pending requests.", "لا توجد طلبات معلقة.") + "</p>";
    else {
      html += '<div class="table-wrap"><table><thead><tr><th>' + TT("Action", "الإجراء") + "</th><th>" + TT("Requested by", "مقدم الطلب") + "</th><th>" + TT("Reason", "السبب") + "</th><th></th></tr></thead><tbody>" +
        pending.map(function (q) {
          return "<tr><td><b>" + esc4(q.action) + "</b><div class=\"muted small\">" + esc4(q.project_id || "") + "</div></td><td>" + esc4(q.requester_email) + "</td><td>" + esc4(q.reason || "") + "</td><td class=\"right nowrap\">" +
            (ACCT.isPlatformAdmin && (q.requester_email || "").toLowerCase() !== (actor().email || "").toLowerCase()
              ? '<button class="mini" onclick="acctDecide(\'' + q.id + "',true)\">" + TT("Approve", "موافقة") + '</button> <button class="mini" onclick="acctDecide(\'' + q.id + "',false)\">" + TT("Reject", "رفض") + "</button>"
              : '<span class="muted small">' + TT("Awaiting Platform Super Admin", "بانتظار مشرف المنصة") + "</span>") + "</td></tr>";
        }).join("") + "</tbody></table></div>";
    }
    html += "</div>";
    return html;
  }
  window.acctSavePlatform = function () {
    var a = actor();
    edgeFn("auth-code", { op: "send", email: a.email, purpose: "verify", name: a.name }).then(function (r) {
      if (!(r && r.ok)) { toast4(String((r && r.error) || TT("Could not send the code.", "تعذر إرسال الرمز."))); return; }
      var code = prompt(TT("A code was sent to ", "أُرسل رمز إلى ") + a.email + TT(". Enter it to confirm the platform change:", ". أدخله لتأكيد تغيير إعدادات المنصة:"));
      if (!code) return;
      rpc("acct_save_platform_settings", {
        actor: a, p_code: String(code).trim(),
        changes: {
          default_exchange_rate: Number((document.getElementById("acct_ps_rate") || {}).value || "") || null,
          default_fee_rate: (function () { var v = (document.getElementById("acct_ps_fee") || {}).value; return v === "" ? null : Number(v) / 100; })(),
          default_fee_basis: (document.getElementById("acct_ps_basis") || {}).value || null,
          default_fee_treatment: (document.getElementById("acct_ps_treat") || {}).value || null,
          area_approvers: (function () {
            var out = {};
            ["funding", "material", "labor", "expense", "revenue", "adjustment"].forEach(function (kind) {
              var picked = readPicker("acct_area_" + kind);
              if (picked !== null) out[kind] = picked;
            });
            return out;
          })(),
        },
      }).then(function () { toast4(TT("Platform accounting defaults saved (future entries only).", "حُفظت إعدادات المنصة (للقيود المستقبلية فقط).")); refresh(); })
        .catch(function (e) { toast4(String(e.message || e)); });
    });
  };
  window.acctSavePerms = function () {
    var email = ((document.getElementById("acct_perm_email") || {}).value || "").trim().toLowerCase();
    if (!email || email.indexOf("@") < 0) { toast4(TT("Enter the accountant's email.", "أدخل بريد المحاسب.")); return; }
    var grants = {};
    Array.prototype.forEach.call(document.querySelectorAll(".acct-perm-box"), function (box) {
      grants[box.getAttribute("data-perm")] = !!box.checked;
    });
    var a = actor();
    edgeFn("auth-code", { op: "send", email: a.email, purpose: "verify", name: a.name }).then(function (r) {
      if (!(r && r.ok)) { toast4(String((r && r.error) || TT("Could not send the code.", "تعذر إرسال الرمز."))); return; }
      var code = prompt(TT("A code was sent to ", "أُرسل رمز إلى ") + a.email + TT(". Enter it to save these permissions:", ". أدخله لحفظ الصلاحيات:"));
      if (!code) return;
      rpc("acct_set_permissions", { actor: a, p_code: String(code).trim(), p_email: email, p_grants: grants, p_note: null })
        .then(function () { toast4(TT("Permissions saved.", "حُفظت الصلاحيات.")); refresh(); })
        .catch(function (e) { toast4(String(e.message || e)); });
    });
  };
  window.acctRemoveSamples = function () {
    protectedActionModal("remove_sample_data", TT("Remove Sample Data", "إزالة البيانات التجريبية"), null, { },
      TT("Only records marked as samples are removed. Real records are never touched, an archive snapshot is kept, and samples are never seeded again.", "تُزال السجلات المعلّمة كتجريبية فقط. لا تُمس السجلات الحقيقية، وتُحفظ نسخة أرشيفية، ولن تُزرع البيانات التجريبية مجدداً."));
  };

  /* ---------------- permanent accounting history browser ----------------
     The backend append-only history is the authoritative audit. It is
     never truncated here: filters and paging only choose what to show,
     and the total always reports the whole history. */
  var HIST = { rows: [], total: 0, actions: [], before: null, pages: [] };
  var HF = { project: "", search: "", action: "", actor: "", from: "", to: "" };
  ACCT.history = HIST;

  function loadHistory(then) {
    return rpc("acct_audit_page", {
      p_project_id: HF.project || null,
      p_search: HF.search || null,
      p_action: HF.action || null,
      p_actor: HF.actor || null,
      p_from: HF.from || null,
      p_to: HF.to || null,
      p_record_type: null,
      p_before: HIST.before,
      p_limit: 50,
    }).then(function (a) {
      if (!a) return;
      HIST.rows = a.rows || [];
      HIST.total = a.total || 0;
      HIST.actions = a.actions || [];
      if (then) then();
    }).catch(function (e) { console.warn("[acct-cloud] history:", e); });
  }
  window.acctHistFilter = function (key, value) {
    HF[key] = value; HIST.before = null; HIST.pages = [];
    loadHistory(function () { renderHistoryInto(document.getElementById("acct_hist_body")); });
  };
  window.acctHistPage = function (dir) {
    if (dir === "next") {
      var last = HIST.rows[HIST.rows.length - 1];
      if (!last) return;
      HIST.pages.push(HIST.before);
      HIST.before = last.id;
    } else {
      HIST.before = HIST.pages.pop() || null;
    }
    loadHistory(function () { renderHistoryInto(document.getElementById("acct_hist_body")); });
  };

  function changedFieldsHTML(list) {
    if (!list || !list.length) return "";
    return '<div class="muted small">' + list.slice(0, 6).map(function (c) {
      return esc4(c.field) + ": " + esc4(String(c.before == null ? "—" : c.before)).slice(0, 40) +
        " → " + esc4(String(c.after == null ? "—" : c.after)).slice(0, 40);
    }).join(" · ") + (list.length > 6 ? " · +" + (list.length - 6) : "") + "</div>";
  }

  function renderHistoryInto(host) {
    if (!host) return;
    host.innerHTML =
      '<div class="table-wrap"><table><thead><tr><th>' + TT("When", "الوقت") + "</th><th>" + TT("Who", "من") +
        "</th><th>" + TT("Action", "الإجراء") + "</th><th>" + TT("Record / change", "السجل / التغيير") +
        "</th><th>" + TT("Reason", "السبب") + "</th></tr></thead><tbody>" +
      (HIST.rows.length ? HIST.rows.map(function (r) {
        return "<tr><td class=\"nowrap\">" + esc4(tzStamp(r.at, (ACCT.settings || {}).display_timezone)) + "</td>" +
          "<td>" + esc4(r.actor_name || r.actor_email || "—") + '<div class="muted small">' + esc4(r.actor_role || "") + "</div></td>" +
          "<td>" + esc4(r.action || "") + "</td>" +
          "<td>" + esc4(r.details || r.record_id || "") + changedFieldsHTML(r.changed_fields) +
            (r.approval_id ? '<div class="muted small">' + TT("Approval ref: ", "مرجع الموافقة: ") + esc4(String(r.approval_id).slice(0, 8)) + "</div>" : "") + "</td>" +
          "<td>" + esc4(r.reason || "") + "</td></tr>";
      }).join("") : '<tr><td colspan="5" class="muted small">' + TT("No events match these filters.", "لا توجد أحداث مطابقة.") + "</td></tr>") +
      "</tbody></table></div>" +
      '<div class="rpt-actions"><button class="btn sm ghost" onclick="acctHistPage(\'prev\')">← ' + TT("Newer", "أحدث") + '</button>' +
      '<button class="btn sm ghost" onclick="acctHistPage(\'next\')">' + TT("Older", "أقدم") + " →</button>" +
      '<span class="muted small">' + TT("Showing ", "عرض ") + HIST.rows.length + TT(" of ", " من ") + HIST.total + TT(" permanent events", " حدثاً دائماً") + "</span></div>";
  }

  function historyCardHTML() {
    return '<div class="card"><h3>' + TT("Permanent Accounting History", "سجل المحاسبة الدائم") + "</h3>" +
      '<p class="muted small">' + TT("The authoritative append-only accounting audit. Events are never edited or deleted; filters and paging only choose what is shown.",
        "سجل التدقيق المحاسبي الدائم غير القابل للتعديل. لا تُحذف الأحداث أو تُعدّل؛ عوامل التصفية والصفحات تختار المعروض فقط.") + "</p>" +
      '<div class="form-grid">' +
      '<div class="field wide"><label class="small">' + TT("Search", "بحث") + '</label><input value="' + esc4(HF.search) + '" placeholder="' + TT("description, reference, person…", "وصف، مرجع، شخص…") + '" onchange="acctHistFilter(\'search\',this.value)"></div>' +
      '<div class="field"><label class="small">' + TT("Project", "المشروع") + '</label><select onchange="acctHistFilter(\'project\',this.value)"><option value="">' + TT("All", "الكل") + "</option>" +
        ACCT.projects.map(function (p) { return '<option value="' + esc4(p.id) + '"' + (HF.project === p.id ? " selected" : "") + ">" + esc4(p.name || p.id) + "</option>"; }).join("") + "</select></div>" +
      '<div class="field"><label class="small">' + TT("Action", "الإجراء") + '</label><select onchange="acctHistFilter(\'action\',this.value)"><option value="">' + TT("All", "الكل") + "</option>" +
        HIST.actions.map(function (a) { return '<option value="' + esc4(a) + '"' + (HF.action === a ? " selected" : "") + ">" + esc4(a) + "</option>"; }).join("") + "</select></div>" +
      '<div class="field"><label class="small">' + TT("Person", "الشخص") + '</label><input value="' + esc4(HF.actor) + '" onchange="acctHistFilter(\'actor\',this.value)"></div>' +
      '<div class="field"><label class="small">' + TT("From", "من") + '</label><input type="date" value="' + esc4(HF.from) + '" onchange="acctHistFilter(\'from\',this.value)"></div>' +
      '<div class="field"><label class="small">' + TT("To", "إلى") + '</label><input type="date" value="' + esc4(HF.to) + '" onchange="acctHistFilter(\'to\',this.value)"></div>' +
      "</div><div id=\"acct_hist_body\"></div></div>";
  }

  /* ---------------- production hygiene ----------------
     Inside the authenticated Larsa Control work area the engine's own
     local-prototype plumbing is not just redundant, it is dangerous:
     it offers to replace the production ledger from a serialized blob
     and shows a local audit trail beside the authoritative one. When
     the parent signals production, those cards are removed. */
  function inProduction() {
    try { if (window.__larsaProductionMode === true) return true; } catch (e) {}
    return ACCT.on === true;
  }
  /* Inside the authenticated Larsa Control shell the engine's own top bar
     repeats controls the global header already provides — branding, the
     theme switch, the signed-in user and Sign out. Those are suppressed so
     there is one shell, not two. The currency and language toggles stay:
     they are accounting's own, and Arabic receipts depend on them. */
  function suppressEmbeddedShell() {
    if (!inProduction()) return;
    if (document.getElementById("acct-shell-tidy")) return;
    var css = document.createElement("style");
    css.id = "acct-shell-tidy";
    css.textContent = [
      "#appTitle,#themeBtn,#signOutBtn,.topbar .user-chip{display:none!important}",
      /* What remains is accounting's own: section nav, currency, language. */
      ".topbar{min-height:0;padding-top:6px;padding-bottom:6px;gap:10px}",
      ".topbar .tb-right{gap:8px;margin-inline-start:auto}",
      ".topbar .tb-left{gap:8px}",
      /* The project title was disappearing under the sticky bar. */
      ".view-scroll{scroll-padding-top:64px}",
      ".page-head h1{scroll-margin-top:72px}",
    ].join("\n");
    (document.head || document.documentElement).appendChild(css);
  }

  /* The people dropdowns. Styled here rather than in the engine's stylesheet
     because this whole layer is additive: the engine file stays untouched. */
  function pickerStyles() {
    if (document.getElementById("acct-dd-style")) return;
    var css = document.createElement("style");
    css.id = "acct-dd-style";
    css.textContent = [
      ".acct-dd{border:1px solid var(--line,#d9d9d9);border-radius:8px;background:var(--panel,#fff)}",
      ".acct-dd-head{display:flex;align-items:center;justify-content:space-between;gap:8px;",
      "padding:9px 11px;cursor:pointer;font-size:13px;font-weight:650;list-style:none}",
      ".acct-dd-head::-webkit-details-marker{display:none}",
      /* One chevron, drawn here, so the control reads as a dropdown when shut. */
      '.acct-dd-head::after{content:"";width:7px;height:7px;flex:none;margin-inline-start:auto;',
      "border-right:2px solid currentColor;border-bottom:2px solid currentColor;",
      "transform:rotate(45deg) translate(-2px,-2px);opacity:.55;transition:transform .15s ease}",
      ".acct-dd[open] .acct-dd-head::after{transform:rotate(-135deg) translate(-2px,-2px)}",
      ".acct-dd-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
      ".acct-dd-list{max-height:190px;overflow-y:auto;overflow-x:hidden;padding:4px 11px 9px;",
      "border-top:1px solid var(--line,#e6e6e6)}",
      /* A grid, not a flex row: the engine's own form styling sets every input
         to width:100%, which blew the checkbox out to the full width of the
         card and left the name a sliver to wrap one word at a time inside.
         The box gets a fixed track and the name gets a track that is allowed
         to shrink, so a long name truncates instead of stacking. */
      ".acct-dd-row{display:grid;grid-template-columns:16px minmax(0,1fr) auto;align-items:center;",
      "gap:9px;padding:6px 0;font-size:13px;cursor:pointer}",
      ".acct-dd-row input[type=checkbox]{width:16px;min-width:16px;max-width:16px;height:16px;margin:0;padding:0;flex:none}",
      ".acct-dd-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}",
      /* The role is context, not the answer to "who": one short word, on the
         same line, never a second column of wrapped text. */
      /* A px cap, not a percentage: a percentage max-width on an auto grid
         track resolves against the track itself, which collapsed "Owner" to
         a single letter. shortRole already keeps this to one word. */
      ".acct-dd-role{max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;",
      "padding:2px 8px;border-radius:999px;background:rgba(23,24,27,.06);",
      "font-size:10.5px;font-weight:800;letter-spacing:.02em;color:var(--muted,#6b7280)}",
    ].join("\n");
    (document.head || document.documentElement).appendChild(css);
  }

  var LEGACY_SETTINGS_CARDS = [
    /supabase\s*sync/i, /production\s*setup/i, /restore\s*points?/i,
    /local[-\s]?first/i, /audit\s*trail/i, /audit\s*log/i,
  ];
  function stripLegacySettings(view) {
    if (!inProduction() || !view) return;
    Array.prototype.forEach.call(view.querySelectorAll(".card"), function (card) {
      var head = card.querySelector("h1,h2,h3,h4");
      var title = head ? (head.textContent || "") : "";
      if (!title) return;
      if (LEGACY_SETTINGS_CARDS.some(function (re) { return re.test(title); })) {
        card.setAttribute("data-acct-legacy-removed", title.trim());
        card.remove();
      }
    });
    // Any stray push/pull/replace control that lived outside a card.
    Array.prototype.forEach.call(view.querySelectorAll("button,a"), function (b) {
      var fn = String(b.getAttribute("onclick") || "");
      if (/v35(Push|Pull)StateToSupabase|v35PullStateFromSupabase|v35SaveSupabaseSettings/.test(fn)) {
        var host = b.closest ? (b.closest(".card") || b.parentNode) : b.parentNode;
        if (host && host.remove) host.remove(); else b.remove();
      }
    });
  }

  var origRenderSettings = null;
  function wrapSettings() {
    if (origRenderSettings) return;
    origRenderSettings = window.renderSettingsEnterprise;
    if (typeof origRenderSettings !== "function") return;
    window.renderSettingsEnterprise = function () {
      var out = origRenderSettings.apply(this, arguments);
      try {
        if (!ACCT.on) return out;
        var view = document.getElementById("view");
        stripLegacySettings(view);
        if (view && !document.getElementById("acct_settings_flag")) {
          var d = document.createElement("div");
          d.id = "acct_settings_flag";
          d.innerHTML = settingsCardsHTML() + historyCardHTML();
          view.appendChild(d);
          renderHistoryInto(document.getElementById("acct_hist_body"));
          loadHistory(function () { renderHistoryInto(document.getElementById("acct_hist_body")); });
        }
      } catch (e) { console.warn(e); }
      return out;
    };
  }

  /* ---------------- the Accounting Approval Queue ----------------
     Distinct from the severity/risk queue the engine already had (now
     shown under its real name, Flags / Risk Reviews). This one lists
     the records actually waiting for an accounting decision, with the
     ONE outstanding action each of them needs. */
  var QUEUE = { rows: [], total: 0, by_kind: {}, loading: false };
  var QF = { project: "", kind: "", accountant: "", approver: "", age: "", status: "" };
  ACCT.queue = QUEUE;

  function loadQueue(then) {
    QUEUE.loading = true;
    return rpc("acct_approval_queue", {
      p_project_id: QF.project || null,
      p_kind: QF.kind || null,
      p_created_by: QF.accountant || null,
      p_approver: QF.approver || null,
      p_min_age_days: QF.age ? Number(QF.age) : null,
      p_status: QF.status || null,
      p_limit: 500,
    }).then(function (q) {
      QUEUE.loading = false;
      if (!q) return;
      QUEUE.rows = q.rows || [];
      QUEUE.total = q.total || 0;
      QUEUE.by_kind = q.by_kind || {};
      if (then) then();
    }).catch(function (e) { QUEUE.loading = false; console.warn("[acct-cloud] queue:", e); });
  }
  ACCT.reloadQueue = loadQueue;

  window.acctQueueFilter = function (key, value) {
    QF[key] = value;
    loadQueue(function () { renderQueueInto(document.getElementById("acct_queue_body")); });
  };
  window.acctQueueAct = function (id, action) {
    if (action === "approve_entry") {
      var t = ACCT.txns.filter(function (x) { return x.id === id; })[0];
      if (t && typeof window.xApprove === "function") { window.xApprove(KIND_COLL[t.kind] || "expenses", id); return; }
    }
    if (action === "review_entry") { window.acctReviewEntry(id, "approved"); return; }
    if (action === "decide_protected") {
      var req = ACCT.approvals.filter(function (x) { return x.id === id; })[0];
      if (req) { approvalCodeModal(req, true); return; }
    }
    toast4(TT("Open the record to complete this action.", "افتح السجل لإتمام هذا الإجراء."));
  };

  function queueRowHTML(r) {
    var amount = r.amount != null && r.currency
      ? nmoney(Number(r.amount), r.currency)
      : (r.amount != null ? nmoney(Number(r.amount), "IQD") : "—");
    var mine = String(r.entered_by || "").toLowerCase() === myEmailLc();
    var canAct = r.action === "approve_entry" ? (myPerm("approve") && (!mine || myPerm("self_approve")))
      : r.action === "review_entry" ? myPerm("approve")
      : ACCT.isPlatformAdmin;
    var blocked = mine && !myPerm("self_approve") && r.action !== "decide_protected";
    return "<tr>" +
      "<td><b>" + esc4(r.reference || "") + "</b><div class=\"muted small\">" + esc4(r.project_name || r.project_id || "") + "</div></td>" +
      "<td>" + esc4(r.record_kind || "") + "<div class=\"muted small\">" + esc4(r.description || r.category || "") + "</div></td>" +
      "<td class=\"right\">" + esc4(amount) + "</td>" +
      "<td>" + esc4(r.entered_by_name || r.entered_by || "—") + "</td>" +
      "<td>" + esc4(r.assigned_approver || "—") + "</td>" +
      "<td class=\"right\">" + esc4(String(r.age_days == null ? "—" : r.age_days + "d")) + "</td>" +
      "<td>" + esc4(r.action === "approve_entry" && r.record_kind === "revenue"
        ? TT("Approve expected revenue", "اعتماد الإيراد المتوقع") : r.action_label || "") + "</td>" +
      "<td class=\"right nowrap\">" +
        (blocked
          ? '<span class="muted small">' + TT("You entered this", "أنت من أدخله") + "</span>"
          : canAct
            ? '<button class="mini" onclick="acctQueueAct(\'' + r.id + "','" + esc4(r.action) + "')\">" + TT("Approve", "اعتماد") + "</button>"
            : '<span class="muted small">' + TT("Not yours to decide", "ليس من صلاحيتك") + "</span>") +
      "</td></tr>";
  }

  function renderQueueInto(host) {
    if (!host) return;
    host.innerHTML = QUEUE.rows.length
      ? '<div class="table-wrap"><table><thead><tr>' +
        "<th>" + TT("Reference", "المرجع") + "</th><th>" + TT("Type", "النوع") + '</th><th class="right">' + TT("Amount", "المبلغ") + "</th>" +
        "<th>" + TT("Entered by", "أدخله") + "</th><th>" + TT("Approver", "المعتمِد") + '</th><th class="right">' + TT("Waiting", "الانتظار") + "</th>" +
        "<th>" + TT("Action needed", "الإجراء المطلوب") + "</th><th></th></tr></thead><tbody>" +
        QUEUE.rows.map(queueRowHTML).join("") + "</tbody></table></div>"
      : '<p class="muted small">' + TT("Nothing is waiting for an accounting decision.", "لا يوجد ما ينتظر قراراً محاسبياً.") + "</p>";
  }

  function approvalQueueHTML() {
    var projOpts = '<option value="">' + TT("All projects", "كل المشاريع") + "</option>" +
      ACCT.projects.map(function (p) {
        return '<option value="' + esc4(p.id) + '"' + (QF.project === p.id ? " selected" : "") + ">" + esc4(p.name || p.id) + "</option>";
      }).join("");
    var kindOpts = '<option value="">' + TT("All types", "كل الأنواع") + "</option>" +
      ["funding", "material", "labor", "expense", "revenue", "refund", "adjustment"].map(function (k) {
        return '<option value="' + k + '"' + (QF.kind === k ? " selected" : "") + ">" + k + "</option>";
      }).join("");
    var counts = Object.keys(QUEUE.by_kind).map(function (k) {
      return esc4(k) + " " + QUEUE.by_kind[k];
    }).join(" · ");
    return '<div class="card"><h3>' + TT("Accounting Approval Queue", "قائمة الاعتماد المحاسبي") +
      ' <span class="muted small">(' + QUEUE.total + ")</span></h3>" +
      '<p class="muted small">' + TT("Records waiting for an accounting decision — funding, expenses, materials, labour, revenue, fee and rate overrides, refunds and protected actions. Each record shows the one action it still needs.",
        "السجلات التي تنتظر قراراً محاسبياً — التمويل والمصاريف والمواد والعمالة والإيرادات وتجاوزات الأتعاب والأسعار والمستردات والإجراءات المحمية. يعرض كل سجل الإجراء الوحيد المتبقي له.") +
      (counts ? " · " + counts : "") + "</p>" +
      '<div class="form-grid">' +
      '<div class="field"><label class="small">' + TT("Project", "المشروع") + '</label><select onchange="acctQueueFilter(\'project\',this.value)">' + projOpts + "</select></div>" +
      '<div class="field"><label class="small">' + TT("Type", "النوع") + '</label><select onchange="acctQueueFilter(\'kind\',this.value)">' + kindOpts + "</select></div>" +
      '<div class="field"><label class="small">' + TT("Accountant (entered by)", "المحاسب (المُدخِل)") + '</label><input value="' + esc4(QF.accountant) + '" placeholder="name@larsaeng.com" onchange="acctQueueFilter(\'accountant\',this.value)"></div>' +
      '<div class="field"><label class="small">' + TT("Approver", "المعتمِد") + '</label><input value="' + esc4(QF.approver) + '" placeholder="name@larsaeng.com" onchange="acctQueueFilter(\'approver\',this.value)"></div>' +
      '<div class="field"><label class="small">' + TT("Waiting at least (days)", "الانتظار على الأقل (أيام)") + '</label><input type="number" min="0" value="' + esc4(QF.age) + '" onchange="acctQueueFilter(\'age\',this.value)"></div>' +
      '<div class="field"><label class="small">' + TT("Status", "الحالة") + '</label><select onchange="acctQueueFilter(\'status\',this.value)">' +
        '<option value="">' + TT("Any", "أي") + "</option>" +
        ["draft", "pending", "approved", "received", "paid"].map(function (s) {
          return '<option value="' + s + '"' + (QF.status === s ? " selected" : "") + ">" + s + "</option>";
        }).join("") + "</select></div>" +
      "</div>" +
      '<div id="acct_queue_body"></div></div>';
  }

  /* ---------------- review section: approval queue, risk flags, deleted ---------------- */
  var origRenderReview = null;
  function wrapReview() {
    if (origRenderReview) return;
    origRenderReview = window.renderReviewEnterprise;
    if (typeof origRenderReview !== "function") return;
    window.renderReviewEnterprise = function () {
      var out = origRenderReview.apply(this, arguments);
      try {
        if (!ACCT.on) return out;
        var view = document.getElementById("view");
        if (!view || document.getElementById("acct_review_flag")) return out;
        // The engine's own queue is a severity/risk-flag list, not an
        // approval list. Say so, so the two are never confused again.
        try {
          Array.prototype.forEach.call(view.querySelectorAll("h1, h2, h3"), function (h) {
            if (/^\s*(Review Queue|Open flags by severity)\s*$/i.test(h.textContent || "")) {
              h.textContent = TT("Flags / Risk Reviews", "التنبيهات / مراجعات المخاطر");
            }
          });
          var pageH1 = view.querySelector(".page-head h1");
          if (pageH1 && /review/i.test(pageH1.textContent || "") && !/flag/i.test(pageH1.textContent || "")) {
            pageH1.textContent = TT("Flags / Risk Reviews", "التنبيهات / مراجعات المخاطر");
          }
        } catch (e) {}

        var open = ACCT.review;
        var deleted = ACCT.txns.filter(function (t) { return t.deleted_at; });
        var d = document.createElement("div");
        d.id = "acct_review_flag";
        var h = approvalQueueHTML();
        h += '<div class="card"><h3>' + TT("Flags / Risk Reviews (server)", "التنبيهات / مراجعات المخاطر (الخادم)") + "</h3>";
        h += open.length
          ? '<div class="table-wrap"><table><thead><tr><th>' + TT("Type", "النوع") + "</th><th>" + TT("Note", "الملاحظة") + "</th><th></th></tr></thead><tbody>" +
            open.map(function (q) {
              return "<tr><td>" + esc4(q.source) + " · " + esc4(q.record_type || "") + "</td><td>" + esc4(q.note || "") + "</td><td class=\"right\">" +
                (canWriteAcct() ? '<button class="mini" onclick="acctResolveReview(\'' + q.id + "',false)\">" + TT("Resolve", "حل") + '</button> <button class="mini" onclick="acctResolveReview(\'' + q.id + "',true)\">" + TT("Dismiss", "تجاهل") + "</button>" : "") + "</td></tr>";
            }).join("") + "</tbody></table></div>"
          : '<p class="muted small">' + TT("Nothing waiting for review.", "لا يوجد ما ينتظر المراجعة.") + "</p>";
        h += "</div>";
        h += '<div class="card"><h3>' + TT("Deleted (restorable) accounting records", "السجلات المحاسبية المحذوفة (قابلة للاسترجاع)") + "</h3>";
        h += deleted.length
          ? '<div class="table-wrap"><table><thead><tr><th>#</th><th>' + TT("Record", "السجل") + "</th><th>" + TT("Reason", "السبب") + "</th><th></th></tr></thead><tbody>" +
            deleted.map(function (t) {
              return "<tr><td>" + esc4(t.txn_no) + "</td><td>" + esc4(t.kind) + " · " + nmoney(Number(t.original_amount), t.original_currency) + "</td><td>" + esc4(t.delete_reason || "") + "</td><td class=\"right\">" +
                (canWriteAcct() ? '<button class="mini" onclick="acctRestore(\'' + t.id + "')\">" + TT("Restore", "استرجاع") + "</button>" : "") + "</td></tr>";
            }).join("") + "</tbody></table></div>"
          : '<p class="muted small">' + TT("No deleted records.", "لا توجد سجلات محذوفة.") + "</p>";
        h += "</div>";
        d.innerHTML = h;
        view.appendChild(d);
        renderQueueInto(document.getElementById("acct_queue_body"));
        loadQueue(function () { renderQueueInto(document.getElementById("acct_queue_body")); });
      } catch (e) { console.warn(e); }
      return out;
    };
  }
  window.acctResolveReview = function (id, dismiss) {
    var note = prompt(TT("Resolution note:", "ملاحظة الحل:")) || "";
    keepContext();
    rpc("acct_resolve_review", { actor: actor(), p_id: id, p_resolution: note, p_dismiss: !!dismiss })
      .then(function () { refresh(false); }).catch(function (e) { toast4(String(e.message || e)); });
  };
  window.acctRestore = function (id) {
    keepContext();
    rpc("acct_restore_record", { actor: actor(), p_txn_id: id, p_reason: null })
      .then(function () { refresh(false); }).catch(function (e) { toast4(String(e.message || e)); });
  };

  /* ---------------- client funding receipts + funding statement ----------------
     The receipt renders ONLY from the immutable server snapshot, so later
     changes to names, defaults, or settings never rewrite an issued receipt. */
  function tzStamp(iso, tz) {
    try {
      return new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: tz || "Asia/Baghdad" }).format(new Date(iso || Date.now()));
    } catch (e) { return String(iso || ""); }
  }
  function nfmt(v, cur) {
    return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(Number(v) || 0) + " " + (cur || "");
  }
  function approvalPhrase(status) {
    return status === "approved"
      ? "Payment Received — Approved / تم استلام المبلغ — مُعتمد"
      : "Payment Received — Pending Internal Review / تم استلام المبلغ — بانتظار المراجعة الداخلية";
  }
  /* ---------------- the funding receipt document ----------------
     A Larsa statement, not a long table: the official logo, a company
     block, then labelled sections. Language follows the engine (EN /
     AR / bilingual) with the document direction set to match, and the
     page is sized so A4 and US Letter both hold it on one sheet.
     Every value comes from the immutable server snapshot. */
  /* The real Larsa logo asset, unaltered, addressed absolutely so it also
     resolves inside a print window opened with document.write. */
  var RECEIPT_LOGO = (function () {
    try { return window.location.origin + "/icons/larsa-logo.svg"; }
    catch (e) { return "/icons/larsa-logo.svg"; }
  })();
  function receiptLang() {
    try { if (window.__acctReceiptLang) return window.__acctReceiptLang; } catch (e) {}
    return "both";
  }
  function RL(en, ar) {
    var L = receiptLang();
    if (L === "en") return en;
    if (L === "ar") return ar;
    return en + " / " + ar;
  }
  function receiptSection(title, rows) {
    var body = rows.filter(Boolean).map(function (r) {
      return '<tr><th scope="row">' + esc4(r[0]) + "</th><td" + (r[2] ? ' class="strong"' : "") + ">" +
        (r[3] ? r[1] : esc4(r[1])) + "</td></tr>";
    }).join("");
    if (!body) return "";
    return '<section class="rc-sec"><h2>' + esc4(title) + "</h2>" +
      '<table class="rc-tbl"><tbody>' + body + "</tbody></table></section>";
  }
  function acctReceiptHTML(sn, currentStatus, printMeta) {
    var tz = sn.timezone || "Asia/Baghdad";
    var lang = receiptLang();
    var dir = lang === "ar" ? "rtl" : "ltr";
    var approved = (currentStatus || sn.review_status_at_issue) === "approved";
    var co = (ACCT.settings || {});
    var contact = [co.company_address, co.company_phone, co.company_email, co.company_website]
      .filter(Boolean).join("  ·  ");

    var head =
      '<header class="rc-head">' +
        '<div class="rc-brand">' +
          '<img class="rc-logo" src="' + RECEIPT_LOGO + '" alt="Larsa Engineering">' +
          '<div class="rc-co"><div class="rc-name">Larsa Engineering</div>' +
            '<div class="rc-ar">شركة لارسا للهندسة</div>' +
            (contact ? '<div class="rc-contact">' + esc4(contact) + "</div>" : "") +
          "</div>" +
        "</div>" +
        '<div class="rc-title"><h1>Funding Receipt</h1><div class="rc-title-ar">وصل استلام تمويل</div>' +
          '<div class="rc-no">' + esc4(sn.receipt_no || "") + "</div></div>" +
      "</header>";

    var statusChip = '<div class="rc-status ' + (approved ? "ok" : "wait") + '">' +
      esc4(approvalPhrase(currentStatus || sn.review_status_at_issue)) + "</div>";

    var corrected = sn.kind === "corrected" && sn.corrects_receipt_no
      ? '<div class="rc-corrected">CORRECTED RECEIPT — replaces ' + esc4(sn.corrects_receipt_no) +
        " / وصل مُصحح يحل محل الوصل المذكور</div>"
      : "";
    var reprint = printMeta && printMeta.isReprint
      ? '<div class="rc-reprint">REPRINT — original receipt number preserved / إعادة طباعة مع الحفاظ على رقم الوصل الأصلي</div>'
      : "";
    // An unapproved receipt is still valid proof of payment, and says so
    // plainly across the page so it can never be mistaken for a reviewed one.
    var watermark = approved ? "" :
      '<div class="rc-wm"><span>PENDING REVIEW · بانتظار المراجعة</span></div>';

    var docSec = receiptSection(RL("Document", "المستند"), [
      [RL("Receipt No.", "رقم الوصل"), sn.receipt_no || "—", true],
      [RL("Transaction No.", "رقم الحركة"), sn.txn_no || "—"],
      [RL("Transaction Date", "تاريخ الحركة"), String(sn.txn_date || "—")],
      [RL("Issued", "تاريخ الإصدار"), tzStamp(sn.issued_at || sn.received_at, tz)],
      [RL("Approval Status", "حالة الاعتماد"),
        approved ? RL("Approved", "مُعتمد") : RL("Pending internal review", "بانتظار المراجعة الداخلية")],
    ]);
    var partySec = receiptSection(RL("Client & Project", "العميل والمشروع"), [
      [RL("Client / Payer", "العميل / الدافع"), sn.payer_name || sn.client_name || "—"],
      [RL("Project", "المشروع"), sn.project_name || "—"],
      [RL("Project Code", "رمز المشروع"), sn.project_code || "—"],
    ]);
    var paySec = receiptSection(RL("Payment", "الدفع"), [
      [RL("Payment Method", "طريقة الدفع"), sn.payment_method || "—"],
      [RL("Payment Reference", "مرجع الدفع"), sn.payment_ref || "—"],
      [RL("Time Received", "وقت الاستلام"), tzStamp(sn.received_at, tz)],
    ]);

    var feeRows = [];
    if (Number(sn.fee_amount) > 0) {
      feeRows.push([RL("Consultancy Fee Rate", "نسبة أتعاب الاستشارة"),
        (Core.round2(Number(sn.fee_rate || 0) * 100)) + "%"]);
      feeRows.push([RL("Consultancy Fee", "أتعاب الاستشارة"), nfmt(sn.fee_amount, sn.currency)]);
      if ((sn.fee_treatment || "") === "deduct_from_funding") {
        feeRows.push([RL("Net Construction Funding", "صافي تمويل التنفيذ"),
          nfmt(sn.net_after_fee, sn.currency), true]);
      }
    }
    var amountSec = receiptSection(RL("Amount", "المبلغ"), [
      [RL("Gross Amount Received", "إجمالي المبلغ المستلم"), nfmt(sn.amount, sn.currency), true],
    ].concat(feeRows));

    var curSec = receiptSection(RL("Currency & Exchange Rate", "العملة وسعر الصرف"), [
      [RL("Currency", "العملة"), sn.currency || "—"],
      [RL("Exchange Rate (snapshot)", "سعر الصرف (لقطة دائمة)"),
        "1 USD = " + nfmt(sn.exchange_rate, "IQD") + " (" + (sn.rate_source || "") + ")"],
      [RL("IQD Equivalent", "المعادل بالدينار"), nfmt(sn.amount_iqd, "IQD")],
      [RL("USD Equivalent", "المعادل بالدولار"), nfmt(sn.amount_usd, "USD")],
    ]);

    var wordsSec =
      '<section class="rc-sec rc-words"><h2>' + esc4(RL("Amount in Words", "المبلغ كتابةً")) + "</h2>" +
      '<div class="rc-word-en"><small>English</small>' + esc4(Core.amountInWords(sn.amount, sn.currency, "en")) + "</div>" +
      '<div class="rc-word-ar" dir="rtl"><small>بالعربية</small>' + esc4(Core.amountInWords(sn.amount, sn.currency, "ar")) + "</div>" +
      "</section>";

    var peopleSec = receiptSection(RL("Handled By", "الجهات المسؤولة"), [
      [RL("Received By", "استلمه"), sn.received_by || "—"],
      [RL("Entered By", "أدخله"), (sn.entered_by_name || "—") + (sn.entered_by_role ? " — " + sn.entered_by_role : "")],
      [RL("Reviewed By", "راجعه"), sn.reviewed_by || (approved ? "—" : RL("Pending", "قيد المراجعة"))],
      [RL("Approved By", "اعتمده"), sn.approved_by || (approved ? "—" : RL("Pending", "قيد الاعتماد"))],
    ]);
    var noteSec = receiptSection(RL("Notes & Verification", "ملاحظات والتحقق"), [
      [RL("Notes", "ملاحظات"), sn.notes || "—"],
      [RL("Verification Code", "رمز التحقق"), sn.verify_code || "—"],
    ]);

    var signs =
      '<section class="rc-signs"><div><span></span>' + esc4(RL("Client / Payer Signature", "توقيع العميل / الدافع")) + "</div>" +
      '<div><span></span>' + esc4(RL("Larsa Receiver Signature", "توقيع المستلم")) + "</div>" +
      '<div class="rc-stamp"><span></span>' + esc4(RL("Company Stamp", "ختم الشركة")) + "</div></section>";

    var css =
      "<style>" +
      "@page{size:A4;margin:14mm}" +
      "@media print{.rc-doc{box-shadow:none;margin:0}}" +
      ".rc-doc{max-width:190mm;margin:0 auto;color:#111;font-size:11.5px;line-height:1.45}" +
      ".rc-head{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;" +
        "border-bottom:2.5px solid #111;padding-bottom:10px;margin-bottom:4px}" +
      ".rc-brand{display:flex;align-items:center;gap:12px}" +
      ".rc-logo{height:52px;width:auto;max-width:170px;object-fit:contain}" +
      ".rc-name{font-size:15px;font-weight:700;letter-spacing:.02em}" +
      ".rc-ar{font-size:12px;color:#333}" +
      ".rc-contact{font-size:9.5px;color:#666;margin-top:3px;max-width:260px}" +
      ".rc-title{text-align:right}" +
      ".rc-title h1{font-size:17px;margin:0;letter-spacing:.01em}" +
      ".rc-title-ar{font-size:13px;color:#333}" +
      ".rc-no{margin-top:4px;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px;font-weight:700;" +
        "border:1px solid #111;display:inline-block;padding:2px 8px}" +
      ".rc-status{margin:9px 0;padding:6px 10px;font-weight:700;font-size:11px;border-radius:3px}" +
      ".rc-status.ok{background:#e8f5ec;border:1px solid #1a7f37;color:#12592a}" +
      ".rc-status.wait{background:#fdf6e3;border:1px solid #b58900;color:#7a5b00}" +
      ".rc-corrected{border:1.5px solid #b00;color:#b00;padding:6px 10px;margin:8px 0;font-weight:700;font-size:11px}" +
      ".rc-reprint{color:#555;font-size:10px;margin:4px 0}" +
      ".rc-grid{display:grid;grid-template-columns:1fr 1fr;gap:0 18px}" +
      ".rc-sec{break-inside:avoid;margin-top:9px}" +
      ".rc-sec h2{font-size:10px;text-transform:uppercase;letter-spacing:.09em;color:#666;margin:0 0 3px;" +
        "border-bottom:1px solid #ddd;padding-bottom:2px;font-weight:700}" +
      ".rc-tbl{width:100%;border-collapse:collapse}" +
      ".rc-tbl th{text-align:inherit;font-weight:400;color:#555;padding:2.5px 0;width:47%;vertical-align:top}" +
      ".rc-tbl td{padding:2.5px 0;font-weight:600;vertical-align:top}" +
      ".rc-tbl td.strong{font-size:13px;font-weight:700}" +
      ".rc-words{grid-column:1/-1;background:#fafafa;border:1px solid #e3e3e3;padding:7px 10px}" +
      ".rc-words small{display:block;font-size:9px;color:#888;text-transform:uppercase;letter-spacing:.06em}" +
      ".rc-word-en,.rc-word-ar{font-weight:600;margin-top:2px}" +
      ".rc-signs{display:grid;grid-template-columns:repeat(3,1fr);gap:22px;margin-top:34px;" +
        "text-align:center;font-size:10.5px;color:#333;break-inside:avoid}" +
      ".rc-signs span{display:block;border-top:1px solid #333;margin-bottom:5px;height:34px}" +
      ".rc-stamp span{border:1px dashed #999;border-radius:4px;height:52px}" +
      ".rc-foot{margin-top:16px;border-top:1px solid #ddd;padding-top:6px;color:#777;font-size:9px;" +
        "display:flex;justify-content:space-between;gap:12px}" +
      ".rc-wm{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none;z-index:0}" +
      ".rc-wm span{transform:rotate(-24deg);font-size:52px;font-weight:800;color:rgba(181,137,0,.13);" +
        "letter-spacing:.06em;white-space:nowrap;border:5px solid rgba(181,137,0,.13);padding:10px 26px;border-radius:8px}" +
      ".rc-body{position:relative;z-index:1}" +
      "</style>";

    return css + '<div class="rc-doc" dir="' + dir + '">' + watermark +
      '<div class="rc-body">' + head + corrected + reprint + statusChip +
      '<div class="rc-grid">' + docSec + partySec + amountSec + curSec + wordsSec + paySec + peopleSec + noteSec + "</div>" +
      signs +
      '<div class="rc-foot"><span>' + esc4(RL("Printed", "طُبع")) + ": " + esc4(tzStamp(new Date().toISOString(), tz)) + "</span>" +
      "<span>Larsa Engineering · " + esc4(sn.receipt_no || "") + "</span></div>" +
      "</div></div>";
  }

  /* Print the document itself rather than handing it to the engine's
     generic print wrapper: the receipt carries its own page setup, and
     printing waits for the logo so preview, print and saved PDF are the
     same page. */
  function openPrintWindow(title, inner) {
    try {
      var w = window.open("", "_blank");
      if (!w) throw new Error("popup blocked");
      w.document.write(
        '<!doctype html><html><head><meta charset="utf-8"><title>' + esc4(title) + "</title>" +
        '<meta name="viewport" content="width=device-width,initial-scale=1">' +
        "<style>body{margin:0;padding:12mm;background:#fff;" +
        "font-family:'Segoe UI',Tahoma,'Noto Naskh Arabic',Arial,sans-serif}</style>" +
        "</head><body>" + inner + "</body></html>");
      w.document.close();
      var img = w.document.querySelector("img"), printed = false, timer = null;
      var go = function () {
        if (printed) return;
        printed = true;
        if (timer !== null) clearTimeout(timer);
        if (img) { img.removeEventListener("load", go); img.removeEventListener("error", go); }
        try { if (!w.closed) { w.focus(); w.print(); } } catch (e) {}
      };
      var waiting = img && !img.complete;
      timer = setTimeout(go, waiting ? 2500 : 120);
      if (waiting) {
        img.addEventListener("load", go);
        img.addEventListener("error", go);
        if (img.complete) go();
      }
      return;
    } catch (e) { /* fall through to the engine's printer */ }
    try { printDoc(title, inner); }
    catch (e2) { toast4(TT("Pop-up blocked — allow pop-ups to print.", "منع النافذة المنبثقة — اسمح بالنوافذ للطباعة.")); }
  }

  function receiptRecordFor(txnId) {
    var originals = ACCT.receipts.filter(function (r) { return r.txn_id === txnId && !r.voided_at; });
    originals.sort(function (a, b) { return String(b.created_at).localeCompare(String(a.created_at)); });
    return originals[0] || null;
  }

  window.acctPrintReceipt = function (txnId, isReprint) {
    var rec = receiptRecordFor(txnId);
    if (!rec) { toast4(TT("No receipt exists for this entry.", "لا يوجد وصل لهذا القيد.")); return; }
    if (!myPerm(isReprint ? "reprint_receipts" : "print_receipts")) {
      toast4(TT("Your permissions do not include printing receipts.", "صلاحياتك لا تشمل طباعة الوصولات.")); return;
    }
    var txn = ACCT.txns.filter(function (t) { return t.id === txnId; })[0];
    var status = txn ? txn.review_status : rec.status_at_issue;
    rpc("acct_log_receipt_print", { actor: actor(), p_receipt_id: rec.id, p_is_reprint: !!isReprint, p_reason: null })
      .catch(function () { /* the print itself must still work offline */ });
    openPrintWindow("Funding Receipt " + rec.receipt_no,
      acctReceiptHTML(rec.snapshot || {}, status, { isReprint: !!isReprint }));
  };

  function receiptModal(receipt, txn) {
    var root = document.getElementById("modalRoot");
    if (!root || !receipt) return;
    var sn = receipt.snapshot || {};
    root.innerHTML =
      '<div class="modal-back" onclick="if(event.target===this)closeEditor()"><div class="modal">' +
      '<div class="modal-head"><h3>' + TT("Funding saved — receipt ready", "تم حفظ التمويل — الوصل جاهز") + '</h3><button class="mini" onclick="closeEditor()">✕</button></div>' +
      '<div class="modal-body"><div class="preview">' +
      TT("Receipt ", "وصل رقم ") + "<b>" + esc4(receipt.receipt_no) + "</b> — " + nfmt(sn.amount, sn.currency) +
      '<div class="muted small">' + esc4(approvalPhrase(sn.review_status_at_issue)) + "</div></div>" +
      '<p class="muted small">' + TT("Print it now and hand it to the client as proof that Larsa received the amount. Internal review continues separately and never blocks this receipt.",
        "اطبعه الآن وسلّمه للعميل كإثبات باستلام لارسا للمبلغ. تستمر المراجعة الداخلية بشكل منفصل ولا تمنع هذا الوصل.") + "</p></div>" +
      '<div class="modal-foot">' +
      '<label class="small" style="margin-inline-end:auto">' + TT("Language", "اللغة") +
        ' <select id="acct_rcpt_lang" onchange="window.__acctReceiptLang=this.value">' +
        '<option value="both">' + TT("Bilingual", "ثنائي اللغة") + "</option>" +
        '<option value="en">English</option><option value="ar">العربية</option></select></label>' +
      '<button class="btn ghost" onclick="closeEditor()">' + TT("Close", "إغلاق") + "</button>" +
      '<button class="btn ghost" onclick="acctFundingStatementPrint(\'' + esc4(sn.project_id || (txn && txn.project_id) || "") + '\')">' + TT("Print Funding Statement", "طباعة كشف التمويل") + "</button>" +
      '<button class="btn ghost" onclick="acctPrintReceipt(\'' + esc4(receipt.txn_id) + '\', false)">' + TT("Save as PDF", "حفظ PDF") + "</button>" +
      '<button class="btn" onclick="acctPrintReceipt(\'' + esc4(receipt.txn_id) + '\', false)">' + TT("Print Receipt", "طباعة الوصل") + "</button>" +
      "</div></div></div>";
    document.body.classList.add("modal-open");
  }

  window.acctFundingStatementPrint = function (pid) {
    if (!myPerm("export_working")) { toast4(TT("Your permissions do not include exporting statements.", "صلاحياتك لا تشمل تصدير الكشوفات.")); return; }
    rpc("acct_funding_statement", { p_project_id: pid, p_from: null, p_to: null }).then(function (st) {
      var rows = (st.entries || []).map(function (e) {
        var m = Core.reviewMeta(e.review_status);
        return "<tr><td>" + esc4(e.receipt_no || "—") + "</td><td>" + esc4(e.txn_no) + "</td><td>" + esc4(String(e.date)) + "</td><td>" + esc4(e.payer || "") + "</td>" +
          "<td class=\"right\">" + nfmt(e.amount, e.currency) + "</td><td class=\"right\">" + nfmt(e.exchange_rate, "IQD") + "</td>" +
          "<td class=\"right\">" + nfmt(e.amount_iqd, "IQD") + "</td><td class=\"right\">" + nfmt(e.amount_usd, "USD") + "</td>" +
          "<td class=\"right\">" + nfmt(e.fee_amount, e.fee_currency) + "</td><td class=\"right\">" + nfmt(e.net_construction, e.currency) + "</td>" +
          "<td>" + m.icon + " " + esc4(m.en) + "</td></tr>";
      }).join("");
      var pendingBanner = st.contains_pending
        ? '<div style="border:1.5px solid #b58900;color:#7a5c00;background:#fff8e1;padding:6px 10px;margin:8px 0;font-weight:700">' + esc4(st.pending_label) + " / يحتوي قيوداً بانتظار الموافقة الداخلية</div>"
        : "";
      var totals =
        '<h2 class="sec">Totals / الإجماليات</h2><table><tbody>' +
        receiptRowsHTML([
          ["Total Funding (IQD equivalent)", nfmt(st.total_funding_iqd, "IQD"), true],
          ["Total Funding (USD equivalent)", nfmt(st.total_funding_usd, "USD")],
          ["Approved Funding", nfmt(st.approved_funding_iqd, "IQD")],
          ["Pending / Unreviewed Funding", nfmt(st.pending_funding_iqd, "IQD")],
          ["Total Consultancy Fee", nfmt(st.total_fee_iqd, "IQD")],
          ["Total Net Construction Funding", nfmt(st.total_net_funding_iqd, "IQD")],
          ["Total Project Expenses (approved)", nfmt(st.total_expenses_iqd, "IQD")],
          ["Remaining Balance", nfmt(st.remaining_balance_iqd, "IQD")],
          ["Refundable to Client (incl. refundable fee)", nfmt(st.refundable_to_client_iqd, "IQD"), true],
        ]) + "</tbody></table>" +
        '<div style="color:#777;font-size:11px;margin-top:10px">Generated by ' + esc4(actor().name || actor().email) + " — " + esc4(tzStamp(st.generated_at, st.timezone)) + "</div>";
      openPrintWindow("Project Funding Statement — " + (st.project_name || ""),
        pendingBanner +
        '<h2 class="sec">' + esc4(st.project_name || "") + " (" + esc4(st.project_code || "") + ") — " + esc4(st.client || "") + "</h2>" +
        '<table><thead><tr><th>Receipt</th><th>Txn</th><th>Date</th><th>Payer</th><th class="right">Amount</th><th class="right">Rate</th><th class="right">IQD</th><th class="right">USD</th><th class="right">Fee</th><th class="right">Net</th><th>Review</th></tr></thead>' +
        "<tbody>" + rows + "</tbody></table>" + totals);
    }).catch(function (e) { toast4(String(e.message || e)); });
  };

  /* ---------------- the client statement ----------------
     Built from the authoritative model, so it can no longer report
     "Actual Spending: 0" while approved spending exists, and its
     balance always matches the project summary and the project cards. */
  function statementSection(title, rows) {
    return '<h2 class="sec">' + esc4(title) + '</h2><table class="rc-tbl"><tbody>' +
      rows.filter(Boolean).map(function (r) {
        return "<tr><th scope=\"row\" style=\"text-align:inherit;font-weight:400;color:#555;width:58%\">" +
          esc4(r[0]) + "</th><td style=\"text-align:end;font-weight:" + (r[2] ? "700" : "600") + "\">" +
          esc4(r[1]) + "</td></tr>";
      }).join("") + "</tbody></table>";
  }
  /* A client copy is not the internal working statement. Only the current
     authorized, server-approved project totals are rendered. */
  function approvedClientStatementAllowed(pid) {
    var p=projectRow(pid),u=engineUser(),m=ACCT.myPerms;
    return !!(ACCT.on&&window.__larsaProductionMode===true&&typeof window.__larsaCanProject==='function'&&
      typeof can==='function'&&can('view','clients')&&can('export','clients')&&u&&u.id&&u.email&&m&&
      m.view===true&&m.export_working===true&&m.export_approved===true&&p&&p.type==='Construction'&&!p.archived_at&&visibleProject(pid));
  }
  function approvedClientStatementBody(f,pid,detail,basis,currency) {
    currency=currency===undefined?"both":currency;if(!["iqd","usd","both"].includes(currency))return null;
    var showIQD=currency!=="usd",showUSD=currency!=="iqd";
    if(detail!==undefined&&detail!=="brief"&&detail!=="summary")return null;
    if(basis!==undefined&&basis!=='approved'&&basis!=='working')return null;
    var brief=detail==="brief",working=basis==='working';
    var a=f&&f.client_funds&&f.client_funds.approved;
    var keys=['gross_funding','initial_fee','net_construction_funding','materials','labor','other_costs','construction_cost','total_used','remaining_balance'];
    if(!f||f.project_id!==pid||f.accounting_mode!=='client_funded'||!a||keys.some(function(k){return ['iqd','usd'].some(function(c){return typeof a[k+'_'+c]!=='number'||!Number.isFinite(a[k+'_'+c]);});}))return null;
    var cf=f.client_funds, extra=['refunded_principal_to_date','adjustments'];
    if(extra.some(function(k){return ['iqd','usd'].some(function(c){return typeof cf[k+'_'+c]!=='number'||!Number.isFinite(cf[k+'_'+c]);});}))return null;
    var values=Object.assign({},a);extra.forEach(function(k){['iqd','usd'].forEach(function(c){values[k+'_'+c]=cf[k+'_'+c];});});
    if(working){
      var w=cf.working,p=cf.pending,count=f.review&&f.review.unapproved_entries,workingKeys=keys.filter(function(k){return k!=='initial_fee'&&k!=='net_construction_funding';});
      if(!w||!p||typeof count!=='number'||!Number.isInteger(count)||count<0||p.entries!==count||workingKeys.some(function(k){return ['iqd','usd'].some(function(c){return typeof w[k+'_'+c]!=='number'||!Number.isFinite(w[k+'_'+c]);});})||['gross_funding_iqd','construction_cost_iqd','construction_cost_usd'].some(function(k){return typeof p[k]!=='number'||!Number.isFinite(p[k]);}))return null;
      workingKeys.forEach(function(k){['iqd','usd'].forEach(function(c){values['approved_'+k+'_'+c]=a[k+'_'+c];values[k+'_'+c]=w[k+'_'+c];});});
      values.pending_funding_iqd=p.gross_funding_iqd;values.pending_cost_iqd=p.construction_cost_iqd;values.pending_cost_usd=p.construction_cost_usd;
    }
    var money=function(k,c){if(k==='pending_funding'&&c==='usd')return '—';return new Intl.NumberFormat('en-US',{maximumFractionDigits:2}).format(values[k+'_'+c]);};
    var block=function(title,rows){return '<section class="ac-cs-section"><h2>'+esc4(title)+'</h2><table><thead><tr><th scope="col">Description / البيان</th>'+(showIQD?'<th scope="col">IQD</th>':'')+(showUSD?'<th scope="col">USD</th>':'')+'</tr></thead><tbody>'+rows.map(function(r){var tone=r[1]==='pending_funding'||r[1]==='pending_cost'?'ac-cs-pending':working&&r[1].indexOf('approved_')===0?'ac-cs-approved':'';return '<tr'+(r[2]||tone?' class="'+(r[2]?'ac-cs-total ':'')+tone+'"':'')+'><th scope="row">'+esc4(r[0])+'</th>'+(showIQD?'<td>'+esc4(money(r[1],'iqd'))+'</td>':'')+(showUSD?'<td>'+esc4(money(r[1],'usd'))+'</td>':'')+'</tr>';}).join('')+'</tbody></table></section>';};
    var balanceSign=function(c){var amount=values["remaining_balance_"+c];return amount>0?"balance-positive":amount<0?"balance-negative":"balance-zero";};
    var metric=function(label,key,tone){var cls=function(c){return key==="remaining_balance"?' class="'+balanceSign(c)+'"':"";};return '<div class="ac-cs-metric '+tone+'"><span>'+esc4(label)+'</span>'+(showIQD?'<b'+cls('iqd')+'>'+esc4(money(key,'iqd'))+' <small>IQD</small></b>':'')+(showUSD?'<strong'+cls('usd')+'>'+esc4(money(key,'usd'))+' <small>USD</small></strong>':'')+'</div>';};
    var headline='<div class="ac-cs-metrics" aria-label="'+(working?'Working financial highlights':'Approved financial highlights')+'">'+metric(working?'Working gross funding / إجمالي التمويل المسجل':'Gross funding / إجمالي التمويل','gross_funding','funding')+metric(working?'Working total used / إجمالي المستخدم المسجل':'Total used / إجمالي المستخدم','total_used','used')+metric(working?'Working balance against approved funds / الرصيد العملي مقابل التمويل المعتمد':'Remaining balance / الرصيد المتبقي','remaining_balance',balanceSign('iqd')==='balance-positive'&&balanceSign('usd')==='balance-positive'?'balance':balanceSign('iqd')==='balance-negative'&&balanceSign('usd')==='balance-negative'?'negative':'used')+'</div>';
    return '<div class="ac-cs-paper" dir="ltr" data-currency="'+currency+'"><style>'+ 
      '.ac-cs-paper{color:#18263b;background:#fff;padding:16px;overflow-wrap:anywhere;font-family:Segoe UI,Tahoma,Arial,sans-serif;line-height:1.42}'+
      '.ac-cs-paper *{box-sizing:border-box}.ac-cs-brand{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:0 0 14px;border-bottom:3px solid #243e5e;flex-wrap:wrap}'+
      '.ac-cs-brand img{max-width:128px;max-height:58px}.ac-cs-brand h1{font-size:21px;line-height:1.2;margin:0;color:#243e5e}.ac-cs-brand p{margin:5px 0 0;letter-spacing:.02em;font-size:12px;color:#526175}'+
      '.ac-cs-meta{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin:16px 0}.ac-cs-meta>div{padding:9px 11px;border:1px solid #dde4ed;border-radius:7px}.ac-cs-meta span{display:block;font-size:11px;color:#566478}.ac-cs-meta b{font-size:14px;color:#18263b}'+
      '.ac-cs-metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin:12px 0 18px}.ac-cs-metric{border:1px solid #d7e4f1;background:#eef5fc;border-radius:10px;padding:12px;color:#173b5d;break-inside:avoid}.ac-cs-metric.used{background:#f2f6fa;border-color:#dce5ed;color:#364c63}.ac-cs-metric.balance{background:#e7f5ef;border-color:#c4e6d6;color:#176446}.ac-cs-metric.negative{background:#fff1f2;border-color:#f5c7cb;color:#9c303b} .ac-cs-metric .balance-positive{color:#176446}.ac-cs-metric .balance-negative{color:#9c303b}.ac-cs-metric .balance-zero{color:#526175}.ac-cs-metric span{display:block;font-size:11px;font-weight:700;margin-bottom:5px}.ac-cs-metric b,.ac-cs-metric strong{display:block;font-size:17px;line-height:1.3;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}.ac-cs-metric strong{font-size:12px;margin-top:3px}.ac-cs-paper[data-currency="usd"] .ac-cs-metric strong{font-size:17px;margin-top:0}.ac-cs-metric small{font-size:10px;font-weight:600}@media screen and (max-width:580px){.ac-cs-metrics{grid-template-columns:1fr}.ac-cs-metric b,.ac-cs-metric strong{display:inline-block;margin-inline-end:10px}}'+
      '.ac-cs-draft{display:inline-block;border:1px solid #d3e1ee;background:#eef5fc;color:#365b7c;font-size:11px;font-weight:600;padding:4px 8px;border-radius:5px;margin:0 0 8px;break-inside:avoid}.ac-cs-section .ac-cs-pending{background:#f1f6fc;color:#4a6680}.ac-cs-section .ac-cs-approved{color:#173b5d}.ac-cs-section .ac-cs-approved td{font-weight:600}'+
      '.ac-cs-label{color:#173e35;font-size:11px;font-weight:700;background:#e4f1ec;border:1px solid #c6ded2;display:inline-block;border-radius:5px;padding:4px 8px;margin:0 0 8px}.ac-cs-section{margin:15px 0}.ac-cs-section h2{font-size:13px;color:#243e5e;margin:0 0 5px;font-weight:700}'+
      '.ac-cs-section table{width:100%;border-collapse:collapse;table-layout:fixed;font-size:12px}.ac-cs-section thead th{background:#e9eff5;color:#263e5b;font-size:11px;font-weight:700}.ac-cs-section th,.ac-cs-section td{padding:7px;border-bottom:1px solid #e0e6ed;text-align:start;vertical-align:top}'+
      '.ac-cs-section th:first-child{width:52%;font-weight:500}.ac-cs-section td,.ac-cs-section th:not(:first-child){text-align:end;font-variant-numeric:tabular-nums}.ac-cs-total{background:#f2f6fa;font-weight:700;color:#173b5d}.ac-cs-total th:first-child{font-weight:700}'+
      '.ac-cs-footer{border-top:1px solid #dde4ed;font-size:10.5px;color:#526175;margin-top:14px;padding-top:9px}.ac-cs-footer p{margin:4px 0}.ac-cs-paper [dir=rtl]{font-weight:inherit}@media(max-width:480px){.ac-cs-paper{padding:8px}.ac-cs-meta{grid-template-columns:1fr}.ac-cs-section th,.ac-cs-section td{padding:5px 3px;font-size:11px}}@media print{.ac-cs-paper{padding:0;margin:0}.ac-cs-paper tr{break-inside:avoid}.ac-cs-brand,.ac-cs-meta,.ac-cs-section h2{break-after:avoid}.ac-cs-paper *{-webkit-print-color-adjust:exact;print-color-adjust:exact}}</style>'+
      '<header class="ac-cs-brand"><img src="'+esc4(RECEIPT_LOGO)+'" alt="Larsa Engineering"><div><h1>Client Construction Statement</h1><p dir="rtl">كشف حساب أعمال التنفيذ للعميل</p></div></header>'+
      '<div class="ac-cs-meta"><div><span>Project / المشروع</span><b>'+esc4(f.project_name||'')+' · '+esc4(f.project_code||'')+'</b></div><div><span>Client / العميل</span><b>'+esc4(f.client||'')+'</b></div></div>'+
      (working?'<p class="ac-cs-draft">Includes pending review / يشمل قيوداً بانتظار المراجعة'+(f.is_sample?' · SAMPLE / نموذج':'')+'</p>':'<p class="ac-cs-label">Approved amounts only / المبالغ المعتمدة فقط'+(f.is_sample?' · SAMPLE / نموذج':'')+'</p>')+'<p style="font-size:12px;margin:0">'+(brief?'All-history project summary / ملخص المشروع لكامل المدة':'All-history financial breakdown / التفصيل المالي لكامل المدة')+(currency==='both'?'':currency==='iqd'?' · IQD only / الدينار العراقي فقط':' · USD only / الدولار الأمريكي فقط')+'</p>'+headline+
      block('A. Client funding / تمويل العميل',working?[['Working gross funding / التمويل المسجل','gross_funding',true],['Approved gross funding / التمويل المعتمد','approved_gross_funding'],['Funding pending review / تمويل بانتظار المراجعة','pending_funding'],['Approved initial fee / الأتعاب الأولية المعتمدة','initial_fee'],['Approved net construction funds / صافي أموال التنفيذ المعتمدة','net_construction_funding',true]]:[['Gross funding / إجمالي التمويل','gross_funding',true],['Initial consultancy fee / أتعاب الاستشارة الأولية','initial_fee'],['Net construction funds / صافي أموال التنفيذ','net_construction_funding',true]])+
      block(working?'B. Working project spending / المصروفات المسجلة':'B. Approved project spending / المصروفات المعتمدة',(brief?[]:working?[['Working materials / المواد المسجلة','materials'],['Approved materials / المواد المعتمدة','approved_materials'],['Working labor / العمالة المسجلة','labor'],['Approved labor / العمالة المعتمدة','approved_labor'],['Working other costs / تكاليف أخرى مسجلة','other_costs'],['Approved other costs / تكاليف أخرى معتمدة','approved_other_costs']]:[['Materials / المواد','materials'],['Labor / العمالة','labor'],['Other costs / تكاليف أخرى','other_costs']]).concat([[working?'Working spending / المصروف المسجل':'Approved spending / المصروف المعتمد','construction_cost',true]]).concat(working?[['Approved spending / المصروف المعتمد','approved_construction_cost'],['Spending pending review / مصروف بانتظار المراجعة','pending_cost'],['Approved total used including fees / إجمالي المستخدم المعتمد شاملاً الأتعاب','approved_total_used']]:[]).concat([[working?'Working total used including posted fees / إجمالي المستخدم المسجل شاملاً الأتعاب المرحلة':'Total used including fees / إجمالي المستخدم شاملاً الأتعاب','total_used',true]]))+
      block('C. Client balance movements / حركة رصيد العميل',[['Refunded principal / أصل المبلغ المسترجع','refunded_principal_to_date'],['Adjustments / التسويات','adjustments']].concat(working?[['Approved remaining balance / الرصيد المتبقي المعتمد','approved_remaining_balance'],['Working balance against approved funds / الرصيد العملي مقابل التمويل المعتمد','remaining_balance',true]]:[['Approved remaining balance / الرصيد المتبقي المعتمد','remaining_balance',true]]))+
      '<footer class="ac-cs-footer"><p>Client construction funds are held for this project, not company revenue. / أموال التنفيذ مخصصة للمشروع وليست إيراداً للشركة.</p><p>'+ (working?'For review: working figures include pending entries. Working balance uses approved funding only; pending funding is excluded from that balance. USD pending funding subtotal is not supplied (—). / للمراجعة: تشمل الأرقام العملية القيود المعلقة. الرصيد العملي مبني على التمويل المعتمد فقط. إجمالي التمويل المعلق بالدولار غير متاح.':'Unapproved entries excluded. Currency columns use recorded conversions. / القيود غير المعتمدة غير مشمولة. العملات حسب التحويلات المسجلة.') +'</p><p>Generated / تاريخ الإصدار: '+esc4(tzStamp(new Date().toISOString(),(ACCT.settings||{}).display_timezone))+'</p></footer></div>';
  }
function checkedStatementPrintWindow(w,title,inner,stillLive,onFinish){
  var img=null,timer=null,finished=false;
  function finish(msg){
    if(finished)return;finished=true;
    if(timer!==null)clearTimeout(timer);
    if(img){img.removeEventListener("load",go);img.removeEventListener("error",go);}
    onFinish(msg);
  }
  function go(){
    if(finished)return;
    if(!stillLive()||w.closed){try{if(!w.closed)w.close();}catch(e){}finish("cancelled");return;}
    // Seal before synchronous native print: browser may process nested events.
    if(timer!==null){clearTimeout(timer);timer=null;}
    if(img){img.removeEventListener("load",go);img.removeEventListener("error",go);img=null;}
    finished=true;
    try {w.focus();if(!stillLive()||w.closed){onFinish("cancelled");return;}w.print();onFinish("printed");}
    catch(e){onFinish("unavailable");}
  }
  try{
    if(!stillLive()||w.closed){finish("cancelled");return;}
    w.document.write('<!doctype html><html><head><meta charset="utf-8"><title>'+esc4(title)+'</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;padding:12mm;background:#fff;font-family:\'Segoe UI\',Tahoma,\'Noto Naskh Arabic\',Arial,sans-serif}</style></head><body>'+inner+'</body></html>');
    w.document.close();
    img=w.document.querySelector("img");
    timer=setTimeout(go,img&&!img.complete?2500:120);
    if(img&&!img.complete){img.addEventListener("load",go);img.addEventListener("error",go);if(img.complete)go();}
  }catch(e){finish("unavailable");}
  return function(){if(!finished){try{if(!w.closed)w.close();}catch(e){}finish("cancelled");}};
}
// Gesture-owned reservation. Only this checked modal's one-shot path uses it.
function startCheckedStatementPrint(options){
  var w=null,deadline=null,watch=null,cancelWriter=null,ended=false;
  function current(){try{return !ended&&!!w&&!w.closed&&options.stillLive();}catch(e){return false;}}
  function finish(reason){
    if(ended)return;ended=true;
    if(deadline!==null)clearTimeout(deadline);
    if(watch!==null)clearInterval(watch);
    if(reason!=="printed"){
      if(cancelWriter)try{cancelWriter();}catch(e){}
      try{if(w&&!w.closed)w.close();}catch(e){}
    }
    options.onFinish(reason);
  }
  var run={cancel:function(){finish("cancelled");}};
  try{
    if(!options.stillLive()){finish("cancelled");return run;}
    w=window.open("about:blank","_blank");
    if(!w||w.closed){finish("blocked");return run;}
    w.opener=null;
  }catch(e){finish("unavailable");return run;}
  deadline=setTimeout(function(){finish("timeout");},8000);
  watch=setInterval(function(){if(!current())finish("cancelled");},100);
  Promise.resolve().then(function(){if(!current()){finish("cancelled");return null;}return options.verify();}).then(function(verified){
    if(ended)return;
    if(!current()){finish("cancelled");return;}
    if(!verified){finish("unavailable");return;}
    clearTimeout(deadline);deadline=null;
    cancelWriter=checkedStatementPrintWindow(w,options.title,options.inner,current,finish);
  },function(){finish("unavailable");});
  return run;
}

  async function openApprovedClientStatement(pid) {
    var root=document.getElementById('modalRoot'),u=engineUser(),p=projectRow(pid),generation=window.__larsaSectionGeneration||0,request=bootstrapRequest;
    if(!root||root.querySelector('.modal')||window.xProject!==pid||!approvedClientStatementAllowed(pid))return;
    root.innerHTML='<div class="modal-back"><div class="modal" style="max-width:820px"><div class="modal-head"><h3></h3></div><div class="modal-body"><label style="display:flex;gap:8px;align-items:center;margin:0 0 8px"><span>'+esc4(TT('Statement format','صيغة الكشف'))+'</span><select data-statement-format disabled><option value="brief">'+esc4(TT('Summary','ملخص'))+'</option><option value="detailed" disabled>'+esc4(TT('Detailed Report (not yet available)','التقرير التفصيلي (غير متاح حالياً)'))+'</option></select></label><label style="display:flex;gap:8px;align-items:center;margin:0 0 8px"><span>'+esc4(TT('Period','الفترة'))+'</span><select data-statement-period disabled><option value="full">'+esc4(TT('All history','كامل المدة'))+'</option><option value="this_month" disabled>'+esc4(TT('This month','هذا الشهر'))+'</option><option value="last_month" disabled>'+esc4(TT('Previous month','الشهر السابق'))+'</option><option value="two_months_ago" disabled>'+esc4(TT('Two months ago','قبل شهرين'))+'</option><option value="this_quarter" disabled>'+esc4(TT('This quarter','هذا الربع'))+'</option><option value="last_six_months" disabled>'+esc4(TT('Last six months','آخر ستة أشهر'))+'</option><option value="this_year" disabled>'+esc4(TT('This year','هذه السنة'))+'</option><option value="last_year" disabled>'+esc4(TT('Last year','السنة السابقة'))+'</option><option value="custom" disabled>'+esc4(TT('Custom period','فترة مخصصة'))+'</option></select></label><label style="display:flex;gap:8px;align-items:center;margin:0 0 8px"><span>'+esc4(TT('Entries','القيود'))+'</span><select data-statement-basis disabled><option value="approved">'+esc4(TT('Approved Only','المعتمدة فقط'))+'</option><option value="working">'+esc4(TT('Approved & Pending','المعتمدة وقيد المراجعة'))+'</option></select></label><label style="display:flex;gap:8px;align-items:center;margin:0 0 8px"><span>'+esc4(TT('Currency','العملة'))+'</span><select data-statement-currency disabled><option value="both">'+esc4(TT('Both','كلتا العملتين'))+'</option><option value="iqd">IQD</option><option value="usd">USD</option></select></label><p role="status"></p><div data-client-paper></div></div><div class="modal-foot"><button type="button" class="btn ghost" data-close-preview></button><button type="button" class="btn ghost" data-retry-preview hidden></button><button type="button" class="btn" data-print-preview disabled></button></div></div></div>';
    document.body.classList.add('modal-open');
    var modal=root.querySelector('.modal'),status=modal.querySelector('[role="status"]'),paper=modal.querySelector('[data-client-paper]'),close=modal.querySelector('[data-close-preview]'),print=modal.querySelector('[data-print-preview]'),retry=modal.querySelector('[data-retry-preview]');
    var mounted=function(){return modal.isConnected&&root.contains(modal);};
    var live=function(){return mounted()&&window.xProject===pid&&(window.__larsaSectionGeneration||0)===generation&&bootstrapRequest===request&&engineUser()===u&&projectRow(pid)===p&&approvedClientStatementAllowed(pid);};
    var doc=null,checkedFigures=null,format=modal.querySelector('[data-statement-format]'),basis=modal.querySelector('[data-statement-basis]'),currency=modal.querySelector('[data-statement-currency]'),hasApproved=false,pendingCount=0;modal.querySelector('h3').textContent=TT('Client Statement','كشف حساب العميل');
    close.textContent=TT('Close','إغلاق');print.textContent=TT('Print / Save PDF','طباعة / حفظ PDF');status.textContent=TT('Checking approved project figures…','جارٍ التحقق من الأرقام المعتمدة…');
    var deadlineError=new Error('Statement read timed out');
    var readStatement=function(name,args){
      var timer;
      var deadline=new Promise(function(_resolve,reject){timer=setTimeout(function(){reject(deadlineError);},8000);});
      return Promise.race([Promise.resolve().then(function(){return rpc(name,args);}),deadline]).finally(function(){clearTimeout(timer);});
    };
    retry.textContent=TT('Retry','إعادة المحاولة');
    retry.onclick=function(){if(!retry.hidden&&live()){retry.hidden=true;closeEditor();openApprovedClientStatement(pid);}};
    var printRun=null;
    close.onclick=function(){var pending=printRun;printRun=null;if(pending&&pending.cancel)pending.cancel();if(mounted())closeEditor();};
    var invalidate=function(){if(mounted()){doc=null;checkedFigures=null;paper.innerHTML='';print.disabled=true;if(format)format.disabled=true;if(basis)basis.disabled=true;if(currency)currency.disabled=true;status.textContent=TT('Statement unavailable. Reopen to check again.','الكشف غير متاح. أعد فتحه للتحقق.');}};
    var repaint=function(){if(!live()||!checkedFigures){invalidate();return;}
      var mode=basis?basis.value:'approved',style=format?format.value:'brief',displayCurrency=currency?currency.value:'both';
      if(mode!=='approved'&&mode!=='working'){invalidate();return;}
      if(mode==='approved'&&pendingCount>0&&!hasApproved){doc=null;paper.innerHTML='';print.disabled=true;status.textContent=TT('No approved amounts yet. Choose Approved & Pending to include entries under review.','لا توجد مبالغ معتمدة بعد. اختر المعتمدة وقيد المراجعة لعرض القيود المعلقة.');return;}
      doc=approvedClientStatementBody(checkedFigures,pid,style,mode,displayCurrency);if(!doc){invalidate();return;}paper.innerHTML=doc;print.disabled=false;
      status.textContent=mode==='working'?TT('Includes pending review. Not a final approved statement. Detailed report and date filters are not yet available.','يشمل قيوداً بانتظار المراجعة. ليس كشفاً نهائياً معتمداً. التقرير التفصيلي وتصفية التواريخ غير متاحين حالياً.'):pendingCount>0?TT('Unapproved entries are excluded. Detailed report and date filters are not yet available.','القيود غير المعتمدة غير مشمولة. التقرير التفصيلي وتصفية التواريخ غير متاحين حالياً.'):TT('Approved all-history figures only. Detailed report and date filters are not yet available.','الأرقام المعتمدة لكامل المدة فقط. التقرير التفصيلي وتصفية التواريخ غير متاحين حالياً.');};
    if(format)format.onchange=repaint;if(basis)basis.onchange=repaint;if(currency)currency.onchange=repaint;
    print.onclick=function(){
      if(printRun)return;
      if(!live()||!doc){invalidate();return;}
      print.disabled=true;if(format)format.disabled=true;if(basis)basis.disabled=true;if(currency)currency.disabled=true;var printedDoc=doc,printedBasis=basis?basis.value:"approved",printedCurrency=currency?currency.value:"both";
      var token={cancel:null};printRun=token;
      var stillLive=function(){return printRun===token&&live()&&doc===printedDoc&&(!basis||basis.value===printedBasis)&&(!currency||currency.value===printedCurrency);};
      status.textContent=TT("Checking current print permission…","جارٍ التحقق من صلاحية الطباعة…");
      token.cancel=startCheckedStatementPrint({
        title:printedBasis==="working"?"Client Statement — Includes Pending Review":"Approved Client Statement",inner:printedDoc,stillLive:stillLive,
        verify:async function(){var fresh=await readStatement("acct_get_my_permissions",{p_email:String(u.email).toLowerCase(),p_role:u.role||""});return stillLive()&&fresh&&fresh.view===true&&fresh.export_working===true&&fresh.export_approved===true;},
        onFinish:function(reason){
          if(printRun!==token)return;
          var same=stillLive();printRun=null;
          if(!same||reason==="unavailable"){invalidate();return;}
          print.disabled=false;if(format)format.disabled=false;if(basis)basis.disabled=false;if(currency)currency.disabled=false;
          status.textContent=reason==="printed"?TT("Statement ready.","الكشف جاهز."):reason==="blocked"?TT("Print window blocked. Allow the popup and click Print / Save PDF again.","نافذة الطباعة محجوبة. اسمح بها ثم اضغط طباعة / حفظ PDF مجدداً."):reason==="timeout"?TT("Print check timed out. Click Print / Save PDF to retry.","انتهت مهلة التحقق من الطباعة. اضغط طباعة / حفظ PDF لإعادة المحاولة."):TT("Print cancelled. Click Print / Save PDF to retry.","ألغيت الطباعة. اضغط طباعة / حفظ PDF لإعادة المحاولة.");
        }
      }).cancel;
    };
    try {
      var perms=await readStatement('acct_get_my_permissions',{p_email:String(u.email).toLowerCase(),p_role:u.role||''});
      if(!live()||!perms||perms.view!==true||perms.export_working!==true||perms.export_approved!==true)throw Error('scope changed');
      var f=await readStatement('acct_project_financials',{p_project_id:pid});if(!live())throw Error('scope changed');
      doc=approvedClientStatementBody(f,pid,'brief');if(!doc)throw Error('approved figures unavailable');
      var pending=f.review&&f.review.unapproved_entries,approved=f.client_funds.approved;
      if(typeof pending!=='number'||!Number.isInteger(pending)||pending<0)throw Error('review state unavailable');
      pendingCount=pending;hasApproved=Object.keys(approved).some(function(k){return /_(iqd|usd)$/.test(k)&&typeof approved[k]==='number'&&approved[k]!==0;});
      checkedFigures=f;if(currency){currency.value='both';currency.disabled=false;}if(format){format.value='brief';format.disabled=false;}if(basis){basis.value=pending>0&&!hasApproved?'working':'approved';basis.disabled=false;}repaint();
    }catch(e){if(mounted()){doc=null;checkedFigures=null;paper.innerHTML='';print.disabled=true;if(format)format.disabled=true;if(basis)basis.disabled=true;if(currency)currency.disabled=true;if(e===deadlineError&&live()){retry.hidden=false;status.textContent=TT('Statement check timed out. Select Retry or Close.','انتهت مهلة التحقق من الكشف. اختر إعادة المحاولة أو إغلاق.');}else status.textContent=TT('Approved statement could not be verified for this project. Close and try again.','تعذر التحقق من الكشف المعتمد لهذا المشروع. أغلقه وحاول مجدداً.');}}
  }
  function addApprovedClientStatementButton(pid,view) {
    if(!view||!pid||window.xProject!==pid||!approvedClientStatementAllowed(pid)||view.querySelector('#acct-approved-client-statement'))return;
    var tools=view.querySelector('.page-head .rpt-actions');if(!tools)return;
    var button=document.createElement('button');button.type='button';button.id='acct-approved-client-statement';button.className='btn ghost sm';button.textContent=TT('Client Statement · PDF','كشف حساب العميل · PDF');
    button.onclick=function(){if(button.isConnected&&view.contains(button))openApprovedClientStatement(pid);};tools.appendChild(button);
  }
  window.acctClientStatement = function (pid) {
    if (!myPerm("export_working") || !visibleProject(pid)) {
      toast4(TT("Your permissions do not include exporting statements.", "صلاحياتك لا تشمل تصدير الكشوفات.")); return;
    }
    var fin = finFor(pid);
    var run = function (f) {
      if (!f) { toast4(TT("Financial figures are still loading.", "الأرقام المالية قيد التحميل.")); return; }
      var cf = f.client_funds || {}, ap = cf.approved || {}, wk = cf.working || {}, pn = cf.pending || {},
          co = f.company || {}, rev = f.review || {};
      var m = function (v) { return nfmt(v, "IQD"); };
      var banner = (rev.status && rev.status !== "green")
        ? '<div style="border:1.5px solid ' + (rev.status === "red" ? "#c62828" : "#b58900") + ";color:" +
          (rev.status === "red" ? "#8e1c1c" : "#7a5c00") + ";background:" +
          (rev.status === "red" ? "#fdecea" : "#fff8e1") + ';padding:6px 10px;margin:8px 0;font-weight:700">' +
          (rev.status === "red" ? "✖ " : "⏳ ") + esc4(rev.label || "") +
          " — Working figures include every saved entry / تشمل الأرقام العملية كل قيد محفوظ</div>"
        : "";
      var body =
        '<h2 class="sec">' + esc4(f.project_name || "") + " (" + esc4(f.project_code || "") + ") — " +
          esc4(f.client || "") + esc4(f.is_sample ? "  [SAMPLE]" : "") + "</h2>" + banner +
        statementSection("A) Client construction funds / أموال تنفيذ العميل", [
          ["Gross funding / إجمالي التمويل", m(ap.gross_funding_iqd), true],
          ["Initial consultancy fee / أتعاب الاستشارة الأولية", m(ap.initial_fee_iqd)],
          ["Net construction funds / صافي أموال التنفيذ", m(ap.net_construction_funding_iqd), true],
        ]) +
        statementSection("B) Project spending / صرف المشروع", [
          ["Materials / المواد", m(ap.materials_iqd)],
          ["Labor / العمالة", m(ap.labor_iqd)],
          ["Other construction costs / تكاليف أخرى", m(ap.other_costs_iqd)],
          ["Approved spending / المصروف المعتمد", m(ap.construction_cost_iqd), true],
          ["Pending spending / المصروف المعلق", m(pn.construction_cost_iqd)],
          ["Working spending / المصروف العملي", m(wk.construction_cost_iqd), true],
        ]) +
        statementSection("C) Remaining client balance / رصيد العميل المتبقي", [
          ["Approved remaining / المتبقي المعتمد", m(ap.remaining_balance_iqd), true],
          ["Working remaining / المتبقي العملي", m(wk.remaining_balance_iqd), true],
          ["Refundable principal / أصل قابل للإرجاع", m(cf.refundable_principal_iqd)],
          ["Refundable consultancy fee / أتعاب قابلة للإرجاع", m(cf.refundable_fee_iqd)],
          ["Total refund due / إجمالي المسترجع المستحق", m(cf.total_refund_due_iqd), true],
        ]) +
        statementSection("D) Larsa consultancy earnings / أرباح استشارة لارسا", [
          ["Consultancy fee earned / الأتعاب المكتسبة", m(co.consultancy_fee_revenue_iqd)],
          ["Engineering revenue / الإيراد الهندسي", m(co.engineering_revenue_iqd)],
        ]) +
        '<p style="color:#666;font-size:10.5px;margin-top:12px">' +
        "Client construction funding is held and managed for this project. It is not Larsa company revenue. / " +
        "أموال تنفيذ العميل محتجزة ومُدارة لهذا المشروع وليست إيراداً لشركة لارسا.</p>" +
        '<div style="color:#777;font-size:10px;margin-top:6px">Generated by ' +
        esc4(actor().name || actor().email) + " — " + esc4(tzStamp(new Date().toISOString(), (ACCT.settings || {}).display_timezone)) + "</div>";
      openPrintWindow("Internal Accounting Statement — " + (f.project_name || ""),
        "<style>.rc-tbl{width:100%;border-collapse:collapse;font-size:12px}" +
        ".rc-tbl td,.rc-tbl th{padding:3px 0;border-bottom:1px solid #f0f0f0}" +
        "h2.sec{font-size:11px;text-transform:uppercase;letter-spacing:.07em;color:#555;margin:14px 0 3px}</style>" +
        body);
    };
    if (fin) run(fin);
    else loadFinancials(function () { run(finFor(pid)); });
  };

  // The internal report is distinct from the client-facing PDF. Only relabel
  // existing buttons; leave their export permission, route and data unchanged.
  var origClientStatementLabels=null;
  function labelInternalStatementActions(view){
    if(!ACCT.on||!view||typeof view.querySelectorAll!=='function')return;
    view.querySelectorAll('button[onclick]').forEach(function(button){
      var action=String(button.getAttribute('onclick')||'').trim();
      if(action==='printClientStatement()')button.textContent=TT('Internal Accounting Statement · PDF','كشف المحاسبة الداخلي · PDF');
      else if(action==="v32ClientPDF('summary')")button.textContent=TT('Internal Accounting Statement · Summary PDF','كشف المحاسبة الداخلي · PDF ملخص');
      else if(action==="v32ClientPDF('detailed')")button.textContent=TT('Internal Accounting Statement · Detailed PDF','كشف المحاسبة الداخلي · PDF تفصيلي');
    });
  }
  function wrapClientStatement() {
    if(!origClientStatementLabels&&typeof RENDERERS!=='undefined'&&typeof RENDERERS.clients==='function'){
      origClientStatementLabels=RENDERERS.clients;
      RENDERERS.clients=function(){var out=origClientStatementLabels.apply(this,arguments);labelInternalStatementActions(document.getElementById('view'));return out;};
    }
    try {
      if (typeof window.printClientStatement !== "function") return;
      var orig = window.printClientStatement;
      window.printClientStatement = function () {
        var pid = null;
        try { pid = typeof clientProj !== "undefined" ? clientProj : null; } catch (e) {}
        if (!pid) { try { pid = window.__larsaReturnProjectId || null; } catch (e2) {} }
        if (ACCT.on && pid) { window.acctClientStatement(pid); return; }
        return orig.apply(this, arguments);
      };
    } catch (e) { /* engine not ready */ }
  }

  /* ---------------- review workflow UI ---------------- */
  function reviewChip(r) {
    var m = Core.reviewMeta(r.reviewStatus || "unreviewed");
    var color = m.color === "green" ? "#1a7f37" : m.color === "yellow" ? "#b58900" : "#c62828";
    return '<span title="' + esc4(r.reviewComment || m.en) + '" style="white-space:nowrap;font-size:11px;color:' + color + ';border:1px solid ' + color + '33;border-radius:9px;padding:1px 7px">' +
      m.icon + " " + esc4(TT(m.en, m.ar)) + "</span>";
  }
  window.acctSubmitReview = function (id) {
    keepContext();
    rpc("acct_submit_for_review", { actor: actor(), p_txn_id: id })
      .then(function () { refresh(false); }).catch(function (e) { toast4(String(e.message || e)); });
  };
  window.acctReviewEntry = function (id, decision) {
    var comment = null;
    if (decision === "needs_correction") {
      comment = prompt(TT("What needs to be corrected? (required)", "ما الذي يجب تصحيحه؟ (إلزامي)"));
      if (comment == null) return;
    }
    keepContext();
    rpc("acct_review_entry", { actor: actor(), p_txn_id: id, p_decision: decision, p_comment: comment })
      .then(function () { refresh(false); }).catch(function (e) { toast4(String(e.message || e)); });
  };

  var origRowActions = null;
  function wrapRowActions() {
    if (origRowActions) return;
    origRowActions = window.rowActions;
    if (typeof origRowActions !== "function") return;
    window.rowActions = function (c, id, r) {
      var out = origRowActions.apply(this, arguments);
      try {
        if (!ACCT.on || !COLL_KIND[c] || !r || !r._acctManaged) return out;
        var extra = sampleBadge(r.isSample) + " " + reviewChip(r);
        var rs = r.reviewStatus || "unreviewed";
        var scTx = ACCT.txns.filter(function (x) { return x.id === id; })[0];
        var scOk = !scTx || approverScope(scTx.project_id, scTx.kind).ok;
        if ((rs === "unreviewed" || rs === "needs_correction") && myPerm("submit_review")) {
          extra += ' <button class="mini" title="' + TT("Submit for review", "إرسال للمراجعة") + '" onclick="event.stopPropagation();acctSubmitReview(\'' + id + "')\">⇪</button>";
        }
        if ((rs === "pending_review" || rs === "unreviewed") && myPerm("approve") && scOk) {
          extra += ' <button class="mini" title="' + TT("Approve entry", "اعتماد القيد") + '" onclick="event.stopPropagation();acctReviewEntry(\'' + id + "','approved')\">✔</button>";
        }
        if (rs !== "needs_correction" && myPerm("reject") && scOk) {
          extra += ' <button class="mini" title="' + TT("Request correction", "طلب تصحيح") + '" onclick="event.stopPropagation();acctReviewEntry(\'' + id + "','needs_correction')\">✖</button>";
        }
        if (scTx && scTx.kind === "revenue" && scTx.status === "approved" && !scTx.deleted_at) {
          extra += ' <span class="muted small">' + TT("Awaiting payment", "بانتظار الدفع") + '</span>';
          if (myPerm("approve") && scOk && (String(scTx.created_by_email || "").toLowerCase() !== myEmailLc() || myPerm("self_approve"))) {
            extra += ' <button class="mini" onclick="event.stopPropagation();acctReceiveRevenue(\'' + id + '\')">' +
              TT("Record receipt", "تسجيل الاستلام") + '</button>';
          }
        }
        if (c === "funding" && receiptRecordFor(id)) {
          extra += ' <button class="mini" title="' + TT("Print funding receipt", "طباعة وصل الاستلام") + '" onclick="event.stopPropagation();acctPrintReceipt(\'' + id + "', true)\">🧾</button>";
        }
        // Insert before the closing </td> of the actions cell.
        return String(out).replace(/<\/td>\s*$/, extra + "</td>");
      } catch (e) { return out; }
    };
  }

  /* Reports that include unapproved entries stay complete but say so. */
  var origRenderReports = null;
  function wrapReports() {
    if (origRenderReports) return;
    origRenderReports = window.renderReportsEnterprise;
    if (typeof origRenderReports !== "function") return;
    window.renderReportsEnterprise = function () {
      var out = origRenderReports.apply(this, arguments);
      try {
        if (!ACCT.on) return out;
        var view = document.getElementById("view");
        if (!view || document.getElementById("acct_reports_flag")) return out;
        var active = ACCT.txns.filter(function (t) {
          return visibleProject(t.project_id) && !t.deleted_at && ["void", "reversed", "rejected"].indexOf(t.status) === -1;
        });
        var notApproved = active.filter(function (t) { return t.review_status !== "approved"; });
        var d = document.createElement("div");
        d.id = "acct_reports_flag";
        if (notApproved.length) {
          d.innerHTML = '<div class="card" style="border-color:#b58900"><b style="color:#b58900">' +
            TT("Contains Unapproved Accounting Entries", "يحتوي قيوداً محاسبية غير معتمدة") + "</b> — " +
            notApproved.length + TT(" entries still need review. Revenue is counted when payment is recorded.",
              " قيود تحتاج إلى مراجعة. يتم احتساب الإيرادات عند تسجيل الاستلام.") + "</div>";
        }
        // Portfolio comparison across projects (working figures, status-aware).
        var rows = (FIN.company ? FIN.company.rows : []).filter(function (p) {
          return visibleProject(p.project_id);
        }).map(function (p) {
          var cf = p.client_funds || {}, approved = cf.approved || {}, working = cf.working || {};
          var agg = (p.review || {}).status;
          var dot = agg === "green" ? "🟢" : agg === "yellow" ? "🟡" : agg === "red" ? "🔴" : "⚪";
          return "<tr><td>" + dot + " " + esc4(p.project_name) + "</td><td class=\"right\">" + nfmt(working.gross_funding_iqd, "IQD") + "</td>" +
            "<td class=\"right\">" + nfmt(approved.initial_fee_iqd, "IQD") + "</td><td class=\"right\">" + nfmt(working.construction_cost_iqd, "IQD") + "</td>" +
            "<td class=\"right\">" + nfmt(working.total_used_iqd, "IQD") + "</td><td class=\"right\">" + nfmt(working.remaining_balance_iqd, "IQD") + "</td>" +
            "<td class=\"right\">" + nfmt(cf.total_refund_due_iqd, "IQD") + "</td></tr>";
        }).join("");
        if (rows) {
          d.innerHTML += '<div class="card"><h3>' + TT("Portfolio — working totals by project", "المحفظة — إجماليات العمل حسب المشروع") + "</h3>" +
            '<div class="table-wrap"><table><thead><tr><th>' + TT("Project", "المشروع") + '</th><th class="right">' + TT("Gross Funding", "إجمالي التمويل") +
            '</th><th class="right">' + TT("Posted Consultancy Fee", "أتعاب الاستشارة المثبتة") + '</th><th class="right">' + TT("Working Construction Cost", "كلفة الإنشاء الجارية") +
            '</th><th class="right">' + TT("Total Used", "المستخدم") + '</th><th class="right">' + TT("Remaining", "المتبقي") +
            '</th><th class="right">' + TT("Refund Due (approved basis)", "الإرجاع المستحق حسب القيود المعتمدة") + "</th></tr></thead><tbody>" + rows + "</tbody></table></div>" +
            '<p class="muted small">' + TT("Totals never add a value to its own components; funding, cost, fees, refunds, and balances stay separate.",
              "الإجماليات لا تجمع القيمة مع مكوناتها؛ يبقى التمويل والكلفة والأتعاب والإرجاعات والأرصدة منفصلة.") + "</p></div>";
        }
        if (d.innerHTML) view.insertBefore(d, view.firstChild);
      } catch (e) { console.warn(e); }
      return out;
    };
    if (typeof RENDERERS !== "undefined") RENDERERS.reports = window.renderReportsEnterprise;
  }

  /* ---------------- keep snapshots safe from legacy recompute ---------------- */
  var origDerive = null;
  function wrapDerive() {
    if (origDerive) return;
    origDerive = window.deriveRecord;
    if (typeof origDerive !== "function") return;
    window.deriveRecord = function (coll, rec) {
      if (rec && rec._acctManaged) return rec; // server snapshots are authoritative
      return origDerive.apply(this, arguments);
    };
  }

  /* ---------------- wire up ---------------- */
  function install() {
    wrapSaveEditor();
    wrapOpenEditor();
    wrapDelRec();
    wrapApprove();
    wrapProjectView();
    wrapProjectList();
    wrapSettings();
    wrapReview();
    wrapRowActions();
    wrapReports();
    wrapDerive();
    wrapTotals();
    wrapCompanyTotals();
    wrapClientStatement();
    wrapFundingSchema();
    wrapProjectSchema();
    suppressEmbeddedShell();
    pickerStyles();
    watchPickers();
    wrapPayrollSave();
    wrapPayrollView();
    bootstrap();
  }
  if (document.readyState === "complete" || document.readyState === "interactive") setTimeout(install, 0);
  else document.addEventListener("DOMContentLoaded", install);
})();
