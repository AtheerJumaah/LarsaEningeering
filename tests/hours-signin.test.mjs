// Exercise the actual Edge handler with a fake Supabase client. No network,
// real identities, credentials, email or local browser state are used.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const ts = createRequire(import.meta.url)("typescript");
function load(path, mock) {
  const text = readFileSync(new URL(path, import.meta.url), "utf8");
  const { outputText, diagnostics } = ts.transpileModule(text, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    reportDiagnostics: true,
  });
  assert.equal(diagnostics.length, 0);
  const api = {};
  const deno = { env: { get: () => "fixture" }, serve: fn => { api.handle = fn; } };
  const imports = id => {
    if (id === "jsr:@supabase/functions-js/edge-runtime.d.ts") return {};
    if (id === "jsr:@supabase/supabase-js@2") return { createClient: () => mock };
    throw Error("Unexpected import");
  };
  new Function("exports", "require", "Deno", outputText)(api, imports, deno);
  return api;
}
const { hashPassword, hashPin } = load("../lib/password.ts");
const password = "Example-" + randomUUID();
const verifier = await hashPassword(password);
const browser = randomUUID();
const session = randomUUID();
const person = "staff-fixture";
const email = "test@example.invalid";
const account = { id: browser, email: "" };
const claims = { sub: browser, role: "authenticated", session_id: session };
const context = { p_browser: browser, p_person: person, p_session: session };
const start = { data: { verifier, email } };

async function run(opts = {}) {
  const token = "header." + Buffer.from(JSON.stringify(opts.claims ?? claims)).toString("base64url") + ".test";
  const calls = [];
  const mock = {
    auth: { async getUser(input) {
      calls.push(["getUser", input === token]);
      if (opts.authError) return { error: Error("auth private details"), data: { user: null } };
      return { data: { user: opts.account ?? account } };
    } },
    async rpc(name, args) {
      calls.push([name, args]);
      if (name === "hours_login_start") return opts.start ?? start;
      if (name === "hours_login_finish") return opts.finish ?? { data: true };
      throw Error("Unexpected RPC");
    },
  };
  const { handle } = load("../supabase/functions/staff-session/index.ts", mock);
  const response = await handle(new Request("https://example.invalid/functions/v1/staff-session", {
    method: "POST",
    headers: { authorization: opts.authorization ?? "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify(opts.body ?? { person, password }),
  }));
  assert.equal(response.headers.get("cache-control"), "no-store");
  return { calls, result: await response.json() };
}

test("ordinary password yields a fresh proof bound to the validated user and JWT session", async () => {
  const { calls, result } = await run();
  assert.equal(result.ok, true);
  assert.match(result.proof, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(result).sort(), ["ok", "proof"]);
  assert.deepEqual(calls, [
    ["getUser", true], ["hours_login_start", context],
    ["hours_login_finish", { ...context, p_verifier: verifier, p_digest: createHash("sha256").update(result.proof).digest("hex") }],
  ]);
  const named = await run({ account: { id: browser, email: email.toUpperCase(), email_confirmed_at: "2026-01-01" } });
  assert.equal(named.result.ok, true);
  assert.notEqual(named.result.proof, result.proof);
});

test("legacy unencoded passwords require the matching nonblank value", async () => {
  const plain = { data: { email, verifier: "  " + password + "  " } };
  assert.equal((await run({ start: plain })).result.ok, true);
  assert.deepEqual((await run({ start: plain, body: { person, password: "different" } })).result, { ok: false });
});

test("wrong credentials, PINs, stale verifiers and malformed formats fail closed", async () => {
  for (const opts of [
    { body: { person, password: "different" } },
    { body: { person, password: verifier } },
    { body: { person, pin: "1234" } },
    { body: { person, password, session_id: randomUUID() } },
    { body: { person, password: "    " } },
    { start: { data: { email, verifier: await hashPin("1234") } }, body: { person, password: "1234" } },
    ...["", null, " ", "pbkdf2$210000$bad$bad", "pbkdf2$1000000000$bad$bad", "$2b$10$bad", "scrypt$bad$bad"].map(value =>
      ({ start: { data: { email, verifier: value } }, body: { person, password: value } })),
    { start: { data: null } },
    { start: { ...start, error: Error("private database message") } },
    { account: { id: browser, email: "other@example.invalid", email_confirmed_at: "2026-01-01" } },
    { account: { id: browser, email } },
  ]) {
    const { result, calls } = await run(opts);
    assert.deepEqual(result, { ok: false });
    assert.equal(calls.some(([name]) => name === "hours_login_finish"), false);
  }
});

test("missing or invalid authentication never queries the staff directory", async () => {
  for (const opts of [{ authorization: "" }, { authError: true },
    { claims: { ...claims, sub: randomUUID() } }, { claims: { ...claims, role: "anon" } },
    { claims: { ...claims, session_id: undefined } }, { claims: { ...claims, session_id: "invalid" } }]) {
    const { result, calls } = await run(opts);
    assert.deepEqual(result, { ok: false });
    assert.equal(calls.some(([name]) => name !== "getUser"), false);
  }
});

test("a changed account or RPC failure during issuance never returns the ticket", async () => {
  for (const finish of [{ data: false }, { data: null }, { data: true, error: Error("private detail") }]) {
    const { calls, result } = await run({ finish });
    assert.equal(calls.at(-1)[0], "hours_login_finish");
    assert.deepEqual(result, { ok: false });
  }
});
