// Print an isolated, rollback-only Postgres fixture for psql -v ON_ERROR_STOP=1.
// No live directory, auth records, performance data or production functions.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const load=path=>readFileSync(new URL(path,import.meta.url),"utf8");
const migration=load("../supabase/migrations/20261218220000_performance_hours.sql");
const query=load("./hours-transaction.sql")
  .replace("-- INSERT MIGRATION",()=>migration)
  .replaceAll("public.","hp_sandbox.")
  .replaceAll("auth.users","hp_sandbox.accounts")
  .replaceAll("auth.uid()","hp_sandbox.uid()")
  .replaceAll("larsa_hours","hp_sandbox_private");
assert.ok(query.startsWith("begin;")&&query.trim().endsWith("rollback;"));
assert.doesNotMatch(query,/\b(?:public|auth|larsa_hours)\./);
process.stdout.write(query);
