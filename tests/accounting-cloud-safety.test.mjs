import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const coreSource = readFileSync(new URL("../public/engines/accounting-core.js", import.meta.url), "utf8");
const cloudSource = readFileSync(new URL("../public/engines/accounting-cloud.js", import.meta.url), "utf8");

function createEngine({ state, respond, saveEditor = () => false }) {
  const calls = [];
  const messages = [];
  const writes = [];
  let start;
  const account = {
    currentUser: { email: "accountant@example.test", role: "Accountant" },
    location: { pathname: "/fixture", search: "" },
    document: {
      readyState: "loading",
      addEventListener(event, cb) { if (event === "DOMContentLoaded") start = cb; },
      getElementById() { return null; },
      createElement() { return {}; },
      head: { appendChild() {} },
    },
    localStorage: {
      getItem(k) { return k === "larsaSupabaseBridgeV1" ? '{"url":"https://accounting.invalid","anonKey":"fixture"}' : null; },
    },
    console: { warn() {}, log() {} },
    async fetch(url, opts) {
      const name = url.split("/").at(-1);
      const request = JSON.parse(opts.body);
      calls.push({ name, request });
      const response = await respond(name, request);
      return { ok: !response?.error, text: async () => JSON.stringify(response ?? null) };
    },
    state,
    save() {
      writes.push(JSON.stringify(account.ACCT?.storageProjection?.(account.state, writes.at(-1)) || account.state));
      return true;
    },
    saveEditor,
    toast(message) { messages.push(message); },
    render() {},
  };
  account.self = account.window = account.top = account;
  vm.createContext(account);
  vm.runInContext(coreSource, account);
  vm.runInContext(cloudSource, account);
  start();
  return { account, calls, messages, writes };
}

const basicResponses = {
  acct_get_bootstrap: { settings: { sample_state: "never_seeded" }, projects: [], transactions: [] },
  acct_company_financials: { rows: [] },
};

test("opening and refreshing an empty shared ledger leaves browser records alone", async () => {
  const legacy = { id: "local-funding", date: "2025-02-28", amount: 1000 };
  const state = { projects: [{ id: "local-project" }], funding: [legacy], settings: {} };
  const { account, calls, writes } = createEngine({ state, respond: (name) => basicResponses[name] });
  assert.equal(await account.ACCT.manualRefresh(), true);
  assert.deepEqual(JSON.parse(JSON.stringify(state.funding)), [legacy]);
  assert.deepEqual(writes, []);
  assert.equal(calls.some(({ name }) => ["acct_import_legacy", "acct_seed_sample_data"].includes(name)), false);
});

test("draft sync waits for local persistence, replaces every component and keeps failed edits for retry", async () => {
  const state = { projects: [], employees: [], payroll: [], settings: {} };
  let localSaved = false;
  let failSync = false;
  const { account, calls, messages, writes } = createEngine({
    state,
    saveEditor() {
      if (!localSaved) return false;
      if (!state.payroll.length) state.payroll.unshift({
        id: "new-pay", employee: "Test Employee", employeeEmail: "employee@example.test",
        periodStart: "2026-01-26", periodEnd: "2026-02-08", baseSalary: 100, bonus: 10, currency: "USD",
        grossPay: 110, totalEmployeeDeductions: 2, netPay: 108, totalEmployerTaxes: 5, totalCompanyCost: 115,
      });
      return true;
    },
    respond(name, request) {
      if (name === "pay_upsert_employee") return { ok: true, employee: { id: "server-employee", email: request.payload.email } };
      if (name === "pay_sync_draft") {
        if (failSync) return { error: "fixture rejection" };
        const { legacy_id, employee_email, period_id } = request.payload;
        return { ok: true, period: { id: "server-period", legacy_id, employee_email, status: "draft",
          updated_at: period_id ? "second" : "first" } };
      }
      return basicResponses[name];
    },
  });
  account.coll0 = "payroll";
  account.id0 = null;
  assert.equal(await account.ACCT.manualRefresh(), true);
  assert.equal(await account.saveEditor(), false);
  assert.equal(calls.some(({ name }) => name.startsWith("pay_")), false);
  localSaved = true;
  assert.equal(await account.saveEditor(), true);
  const row = state.payroll[0];
  assert.equal(row.serverPeriodId, "server-period");
  assert.ok(writes.some((serialized) => JSON.parse(serialized).payroll[0].serverPeriodId === "server-period"));
  const payloads = () => calls.filter(({ name }) => name === "pay_sync_draft").map(({ request }) => request.payload);
  assert.equal(payloads()[0].period_end, "2026-02-08");
  assert.deepEqual(payloads()[0].items.map(i => [i.item_type, i.amount]),
    [["base_salary", 100], ["bonus", 10], ["deduction", 2], ["employer_cost", 5]]);
  account.id0 = row.id;
  Object.assign(row, { bonus: 0, grossPay: 100, netPay: 98, totalCompanyCost: 105 });
  failSync = true;
  assert.equal(await account.saveEditor(), false);
  assert.equal(row.payrollSyncPending, true);
  assert.match(messages.at(-1), /fixture rejection/);
  assert.equal(row.serverPayrollVersion, "first");
  failSync = false;
  assert.equal(await account.saveEditor(), true);
  assert.deepEqual(payloads()[1], payloads()[2]);
  assert.equal(payloads()[2].period_id, "server-period");
  assert.equal(payloads()[2].expected_updated_at, "first");
  assert.equal(payloads()[2].items.some(i => i.item_type === "bonus"), false);
  assert.equal(row.serverPayrollVersion, "second");
  assert.equal(row.payrollSyncPending, false);
  assert.equal(calls.some(({ name }) => ["pay_add_item", "pay_open_period"].includes(name)), false);
});


const html = readFileSync(new URL("../public/engines/accounting.html", import.meta.url), "utf8");
function payrollEngine(state, respond) {
  const engine = createEngine({ state, respond });
  const { account } = engine;
  Object.assign(account, {
    activeSection: "payroll", can: () => true, xVisible: () => true, log() {},
    T: en => en, v33Text: en => en, t: key => key, fmt: String, num: Number, esc: String,
    x33Notify(message) { state.notifications.push(message); },
  });
  // Exercise the actual browser handlers and cloud bridge together.
  vm.runInContext(html.slice(html.indexOf("function payrollCan("), html.indexOf("function x33PayrollStatement(")), account);
  return engine;
}

test("one approver and one confirmed payment, with no local success on denied or concurrent requests", async () => {
  const employee = { id: "worker", email: "worker@example.test", full_name: "Employee" };
  const state = { projects: [], employees: [], payroll: [], notifications: [], settings: {} };
  const period = { id: "run", legacy_id: "salary", status: "pending_approval", employee_email: employee.email,
    created_by_email: "maker@example.test", submitted_by: "maker@example.test", updated_at: "submitted",
    gross_pay: 5500, net_pay: 5500, total_company_cost: 5700, currency: "USD", exchange_rate: 1500,
    region: "USA", period_start: "2026-06-01", period_end: "2026-06-30", pay_date: "2026-06-30",
    details: { baseSalary: 5000, bonus: 500, otherEmployerCost: 200, status: "Paid", netPay: 1, serverPaymentId: "fake" } };
  let reject = true;
  const payment = Promise.withResolvers();
  const { account, calls, writes } = payrollEngine(state, (name, req) => {
    if (name === "pay_admin_overview") return { ok: true, employees: [employee], periods: [period] };
    if (name === "pay_decide_period") {
      if (reject) return { error: "not authorized" };
      Object.assign(period, { status: "approved", updated_at: "approved", approved_by: req.actor.email });
      return { ok: true, period };
    }
    if (name === "pay_record_payment") return payment.promise;
    if (name === "pay_reverse_payment") return { ok: true, period: { id: "run", status: "approved", updated_at: "reopened" },
      reversal: { id: "correction", reverses_id: req.p_payment_id, created_by: req.actor.email } };
    return basicResponses[name];
  });
  account.currentUser = { email: period.created_by_email, role: "Owner / Super Admin" };
  assert.equal(await account.ACCT.manualRefresh(), true);
  let [row] = state.payroll;
  assert.equal(row.status, "Pending Manager Approval");
  assert.equal(row.netPay, 5500);
  assert.equal(row.totalCompanyCost, 5700);
  assert.equal(row.fxRate, 1500);
  assert.equal(row.serverPaymentId, null);
  assert.equal(await account.x33ApprovePayroll(row.id), false);
  assert.equal(await account.x33PaidPayroll(row.id), false);
  account.currentUser.email = employee.email;
  assert.equal(await account.x33ApprovePayroll(row.id), false);
  assert.ok(!calls.some(({ name }) => name === "pay_decide_period"));
  account.currentUser.email = "manager@example.test";
  assert.equal(await account.x33ApprovePayroll(row.id), false, "previous account's overlay cannot be used");
  assert.equal(await account.ACCT.manualRefresh(), true);
  [row] = state.payroll;
  assert.equal(await account.x33ApprovePayroll(row.id), false);
  assert.equal(row.status, "Pending Manager Approval");
  assert.equal(state.notifications.length, 0);
  assert.equal(writes.length, 0);
  reject = false;
  assert.equal(await account.x33ApprovePayroll(row.id), true);
  assert.equal(row.status, "Approved");
  assert.equal(calls.find(c => c.name === "pay_decide_period").request.p_expected_updated_at, "submitted");
  const firstPayment = account.x33PaidPayroll(row.id);
  assert.equal(await account.x33PaidPayroll(row.id), false);
  assert.equal(row.status, "Approved");
  payment.resolve({ ok: true, payment: { id: "payment", created_by: account.currentUser.email },
    period: { id: "run", status: "paid", updated_at: "paid" } });
  assert.equal(await firstPayment, true);
  assert.equal(row.status, "Paid");
  assert.equal(state.notifications.length, 0, "shared notifications must not include server payroll data");
  assert.ok(writes.every(raw => !raw.includes(employee.email) && !raw.includes("5500")));
  const payments = calls.filter(c => c.name === "pay_record_payment");
  assert.equal(payments.length, 1);
  assert.equal(payments[0].request.payload.amount, 5500);
  assert.equal(payments[0].request.payload.expected_updated_at, "approved");
  assert.equal(payments[0].request.payload.employee_email, employee.email);
  assert.doesNotMatch(account.payrollButtons(row), /Calc Tax|Submit|openEditor/);
  const paid = JSON.stringify(row);
  assert.equal(account.x33CalcUSPayroll(row.id), false);
  assert.equal(await account.x33SubmitPayroll(row.id), false);
  assert.equal(await account.x33ApprovePayroll(row.id), false);
  assert.equal(await account.x33ReversePayroll(row.id, "  "), false);
  assert.equal(JSON.stringify(row), paid);
  assert.equal(await account.x33ReversePayroll(row.id, "Returned payment"), true);
  assert.equal(calls.find(c => c.name === "pay_reverse_payment").request.p_payment_id, "payment");
  assert.equal(row.status, "Approved");
  assert.equal(row.serverReversalId, "correction");
  assert.equal(row.totalCompanyCost, 5700);
});

test("a payroll commission follows its linked payment and reversal, not a matching local amount", async () => {
  const local = {id:"one", due:100, paid:0, status:"Pending", serverCommissionId:"commission"};
  const other = {id:"two", due:100, paid:0, status:"Pending"};
  const state = {projects:[], payroll:[], employees:[], commissions:[local,other], settings:{}};
  let status = "paid";
  const { account, writes } = payrollEngine(state, name => name === "pay_admin_overview"
    ? {ok:true, commissions:[{id:"commission", original_currency:"USD", original_amount:100, status}]}
    : basicResponses[name]);
  await account.ACCT.manualRefresh();
  assert.deepEqual([local.paid,local.status,other.paid], [100,"Paid",0]);
  status = "scheduled";
  await account.ACCT.manualRefresh();
  assert.deepEqual([local.paid,local.status,other.status], [0,"Scheduled","Pending"]);
  status = "rejected";
  await account.ACCT.manualRefresh();
  assert.equal(local.status,"Rejected");
  assert.equal(writes.length,0);
});

test("lost confirmation keeps the draft until the user accepts the shared copy", async () => {
  const row = { id: "local", employeeId: "worker", payrollSyncPending: true, status: "Draft", netPay: 123 };
  const state = { projects: [], payroll: [row], employees: [], settings: {} };
  const { account, writes } = payrollEngine(state, name => {
    if (name === "pay_admin_overview") return { ok: true, employees: [{ id: "worker", email: "worker@example.test" }],
      periods: [{ id: "shared", legacy_id: row.id, employee_email: "worker@example.test", status: "draft",
        updated_at: "server", details: { regularHours: 10, regularRate: 10 }, gross_pay: 100, net_pay: 100, total_company_cost: 100 }] };
    return basicResponses[name];
  });
  await account.ACCT.manualRefresh();
  account.confirm = () => false;
  assert.equal(await account.ACCT.reloadPayrollDraft(row.id), false);
  assert.equal(row.netPay, 123);
  assert.equal(writes.length, 0);
  account.confirm = () => true;
  assert.equal(await account.ACCT.reloadPayrollDraft(row.id), true);
  assert.equal(row.netPay, 100);
  assert.equal(row.regularPay, 100);
  const [local] = JSON.parse(writes.at(-1)).payroll;
  assert.equal(local.netPay, 123);
  assert.equal(local.payrollSyncPending, false);
  assert.equal(local.regularHours, undefined);
  assert.equal(row.serverPeriodId, "shared");
  assert.equal(row.payrollSyncPending, false);
  assert.equal(state.payroll.length, 1);
});

test("verified payroll is a private view across unrelated saves, clones and account changes", async () => {
  const old = { id: "local", status: "Draft", netPay: 12, notes: "preserve me" };
  const prior = { payroll: [{ ...old }], employees: [{ id: "prior-worker", name: "Existing" }] };
  const state = { ...structuredClone(prior), projects: [], settings: {}, expenses: [] };
  const period = { id: "run", legacy_id: "local", employee_email: "private@example.test", status: "draft",
    updated_at: "new", details: { notes: "private note", checkOrTransactionRef: "private ref" },
    gross_pay: 789, net_pay: 789, total_company_cost: 789 };
  const { account, writes } = payrollEngine(state, name => name === "pay_admin_overview" ? {
    ok: true, employees: [{ id: "private", email: period.employee_email, full_name: "Private employee" }],
    periods: [period, { ...period, id: "run-two", legacy_id: "remote-only" }],
  } : basicResponses[name]);
  await account.ACCT.manualRefresh();
  await account.ACCT.manualRefresh();
  assert.equal(writes.length, 0);
  assert.equal(state.payroll.length, 2);
  assert.equal(state.payroll[0].netPay, 789);
  state.settings.theme = "changed";
  state.payroll = structuredClone(state.payroll);
  state.payroll[0].notes = "private edit";
  state.employees[0].name = "Local edit";
  state.expenses.push({ id: "mirrored-salary", _acctManaged: true, _acct: {
    meta: { payroll_item_id: "salary", employee_email: period.employee_email } } });
  account.save();
  const saved = JSON.parse(writes.at(-1));
  assert.deepEqual(saved.payroll, prior.payroll);
  assert.deepEqual(saved.employees, [{ id: "prior-worker", name: "Local edit" }]);
  assert.equal(saved.settings.theme, "changed");
  assert.doesNotMatch(writes.at(-1), /private|789|remote-only|_payrollView/i);
  assert.equal(state.payroll[0].notes, "private edit");
  account.currentUser = { email: "other@example.test", role: "Engineer" };
  account.render();
  assert.deepEqual(JSON.parse(JSON.stringify(state.payroll)), prior.payroll);
  assert.equal(state.employees.length, 1);
});
