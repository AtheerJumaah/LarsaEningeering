// Print an isolated, rollback-only Postgres fixture for psql -v ON_ERROR_STOP=1.
// No live directory, auth records, performance data or production functions.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const load=path=>readFileSync(new URL(path,import.meta.url),"utf8");
const migration=load("../supabase/migrations/20261218220000_performance_hours.sql");
const sessions=load("../supabase/migrations/20261218221000_hours_staff_session.sql");
const owner=(load("../supabase/migrations/20261219010000_hours_owner.sql")+"\n"+load("../supabase/migrations/20261219020000_hours_workboard.sql")+"\n"+load("../supabase/migrations/20261219031000_hours_indicators.sql")+"\n"+load("../supabase/migrations/20261219090000_hours_indicator_settings.sql"))
  .replaceAll("'u1'","'a'")
  .replaceAll("'ajumaah@larsaeng.com'","'a@invalid'");
const query=load("./hours-transaction.sql")
  .replace("-- INSERT MIGRATION",()=>migration)
  .replace("-- INSERT STAFF SESSION",()=>sessions)
  .replace("-- INSERT OWNER",()=>owner)
  .replaceAll("public.","hp_sandbox.")
  .replaceAll("auth.users","hp_sandbox.accounts")
  .replaceAll("auth.sessions","hp_sandbox.browser_sessions")
  .replaceAll("auth.jwt()","hp_sandbox.jwt()")
  .replaceAll("auth.uid()","hp_sandbox.uid()")
  .replaceAll("larsa_hours","hp_sandbox_private");
assert.ok(query.startsWith("begin;")&&query.trim().endsWith("rollback;"));
assert.doesNotMatch(query,/\b(?:public|auth|larsa_hours)\./);
assert.doesNotMatch(query,/-- INSERT (?:MIGRATION|STAFF SESSION|OWNER)|'u1'|@larsaeng\.com/);
assert.equal(query.match(/create function hp_sandbox\.performance_hours\(/g)?.length,2);
assert.match(query,/create function hp_sandbox\.hours_login_finish\(/);
assert.match(query,/create or replace function hp_sandbox_private\.performance_hours\(/i);
process.stdout.write(query);
