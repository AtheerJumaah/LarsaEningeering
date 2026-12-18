import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const code = readFileSync("lib/supabase/payroll-access.ts", "utf8");
const { outputText } = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } });
const { bindPayroll, clearPayroll, finishPayrollCheck, payrollRequest, verifyPayrollCode } =
  await import("data:text/javascript;base64," + Buffer.from(outputText).toString("base64"));

const actor = { email: "staff@example.invalid", name: "Staff", role: "Accountant" };
const required = { data: null, error: { message: "ACCT_VERIFY: Confirm your email to access payroll." } };
const next = () => new Promise(resolve => setImmediate(resolve));

test("parallel payroll reads share verification and keep the proof out of the staff record", async () => {
  const prompts = [];
  const client = { async rpc(name, args) {
    if (name === "pay_verify_access") {
      assert.equal(args.actor, actor);
      return { data: args.p_code === "123456" ? { ok: true, proof: "temporary" } : { ok: false, error: "Rejected" } };
    }
    return args.actor.pay_proof === "temporary" ? { data: name, error: null } : required;
  } };
  const close = bindPayroll(actor, open => prompts.push(open));
  const requests = ["pay_admin_overview", "pay_period_detail"].map(name => payrollRequest(client, name, { actor }));
  await next();
  assert.deepEqual(prompts, [true]);
  assert.equal((await verifyPayrollCode(client, actor.email, "000000")).ok, false);
  assert.equal((await verifyPayrollCode(client, "someone@example.invalid", "123456")).ok, false);
  assert.equal((await verifyPayrollCode(client, actor.email, "123456")).ok, true);
  finishPayrollCheck(true);
  assert.deepEqual((await Promise.all(requests)).map(r => r.data), ["pay_admin_overview", "pay_period_detail"]);
  assert.deepEqual(prompts, [true, false]);
  assert.equal(Object.hasOwn(actor, "pay_proof"), false);
  assert.equal((await payrollRequest(client, "pay_my_statement", { actor })).data, "pay_my_statement");
  close();
  assert.equal((await payrollRequest(client, "pay_my_statement", { actor })).data, null);
});

test("cancel or logout during verification never sends a payment again", async () => {
  for (const exit of [() => finishPayrollCheck(false), clearPayroll]) {
    let calls = 0;
    let finish;
    const client = { rpc(name) {
      if (name === "pay_verify_access") return new Promise(resolve => { finish = resolve; });
      calls++;
      return required;
    } };
    bindPayroll(actor, () => {});
    const request = payrollRequest(client, "pay_record_payment", { actor });
    await next();
    const codeResult = verifyPayrollCode(client, actor.email, "123456");
    exit();
    finish({ data: { ok: true, proof: "discarded" } });
    assert.equal((await codeResult).ok, false);
    assert.equal((await request).data, null);
    assert.equal(calls, 1);
  }
});

test("switching staff discards a late reply and rejects another account's requests", async () => {
  let finish;
  let calls = 0;
  const client = { rpc() { calls++; return new Promise(resolve => { finish = resolve; }); } };
  bindPayroll(actor, () => {});
  const read = payrollRequest(client, "pay_my_statement", { actor });
  bindPayroll({ ...actor, email: "new@example.invalid" }, () => {});
  finish({ data: { private: true }, error: null });
  assert.equal((await read).data, null);
  assert.equal((await payrollRequest(client, "pay_my_statement", { actor })).data, null);
  assert.equal(calls, 1);
  clearPayroll();
});

test("lost or refused payment responses cannot trigger retry or email", async () => {
  let calls = 0;
  bindPayroll(actor, () => assert.fail("unexpected verification"));
  const client = { async rpc() {
    if (++calls === 1) throw Error("connection lost");
    return { data: null, error: { message: "ACCT_FORBIDDEN: denied" } };
  } };
  await assert.rejects(payrollRequest(client, "pay_record_payment", { actor }), /connection lost/);
  assert.equal(calls, 1);
  assert.equal((await payrollRequest(client, "pay_record_payment", { actor })).data, null);
  assert.equal(calls, 2);
  clearPayroll();
});
