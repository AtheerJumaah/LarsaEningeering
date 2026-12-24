import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

function verificationClient() {
  const source = readFileSync(new URL("../lib/verification.ts", import.meta.url), "utf8")
    .replace(/^import .*;\r?$/gm, "");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const timers = [];
  const requests = [];
  const exports = {};
  const client = { functions: { invoke(_name, { body, signal }) {
    return new Promise((resolve) => requests.push({ body, signal, resolve }));
  } } };
  vm.runInNewContext(code, {
    exports,
    AbortController,
    getSupabaseClient: () => client,
    readSignInStatus: (body, signal) => client.functions.invoke("auth-policy", { body, signal }),
    supabaseConfigured: () => true,
    publishReportingWeekStart: () => {},
    setTimeout: (callback, delay) => {
      const timer = { callback, delay, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => { timer.cleared = true; },
    Date,
  });
  return { exports, timers, requests };
}

test("a slow but successful account check is accepted without bypassing verification", async () => {
  const { exports, timers, requests } = verificationClient();
  const result = exports.checkVerification({ id: "employee", email: "employee@example.invalid" });
  assert.equal(requests[0].body.op, "status");
  assert.equal(timers[0].delay, 15_000);
  assert.equal(timers[1].delay, 1_600);
  timers[1].callback();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].signal.aborted, false);
  requests[0].resolve({ data: { ok: true, required: true, policy: { enabled: true } }, error: null });
  assert.equal((await result).required, true);
  assert.equal(timers[0].cleared, true);
});

test("a transport failure starts just one independent policy lookup", async () => {
  const { exports, timers, requests } = verificationClient();
  const check = exports.checkVerification({ id: "employee" });
  requests[0].resolve({ error: new Error("Network unavailable") });
  await Promise.resolve();
  timers[1].callback();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body, requests[0].body);
  requests[1].resolve({ data: { ok: true, required: true, policy: { enabled: true } } });
  assert.equal((await check).required, true);
  assert.ok(requests.every(r => r.signal.aborted));
  assert.ok(timers.every(t => t.cleared));
});

test("a rejected or rate-limited request stops without retry", async () => {
  for (const status of [401, 403, 429]) {
    const { exports, timers, requests } = verificationClient();
    const check = exports.checkVerification({ id: "employee" });
    requests[0].resolve({ error: { context: { status } } });
    assert.equal(await check, null);
    assert.equal(requests.length, 1);
    assert.ok(timers.every(t => t.cleared));
  }
});

test("optional policy reads remain short and a failed security check stays closed", async () => {
  const { exports, timers, requests } = verificationClient();
  const policy = exports.loadPolicy();
  assert.equal(timers[0].delay, 4_500);
  requests[0].resolve({ data: { ok: false }, error: null });
  await policy;
  const verdict = exports.checkVerification({ id: "employee", email: "employee@example.invalid" });
  requests[1].resolve({ data: { ok: false }, error: null });
  assert.equal(await verdict, null);
});

test("a hung verification releases the transport and ignores a late decision", async () => {
  const { exports, timers, requests } = verificationClient();
  const check = exports.checkVerification({ id: "employee" });
  timers[0].callback();
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(await check, null);
  requests[0].resolve({ data: { ok: true, required: false }, error: null });
  assert.equal(timers[0].cleared, true);
});

test("cancel frees a stalled lookup, and an incomplete decision never grants access", async () => {
  const { exports, requests, timers } = verificationClient();
  const controller = new AbortController();
  const pending = exports.checkVerification({ id: "employee" }, "pin", controller.signal);
  controller.abort();
  assert.equal(await pending, null);
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(timers[0].cleared, true);
  const retry = exports.checkVerification({ id: "employee" }, "pin");
  requests[1].resolve({ data: { ok: true }, error: null });
  assert.equal(await retry, null);
});

test("a code request needs an explicit, consistent server policy", async () => {
  for (const [method, policy] of [
    ["email", undefined], ["email", { enabled: false }],
    ["pin", { enabled: true, pin_verification_required: false }],
  ]) {
    const { exports, requests } = verificationClient();
    const check = exports.checkVerification({ id: "employee" }, method);
    requests[0].resolve({ data: { ok: true, required: true, policy }, error: null });
    assert.equal(await check, null);
  }
});
