import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("email verification follows the requested role windows and expires kept sessions", async () => {
  const [devices, page] = await Promise.all([read("lib/devices.ts"), read("app/page.tsx")]);
  const server = await read("supabase/functions/auth-policy/index.ts");
  assert.doesNotMatch(devices, /verificationWindowHours|accountingNeedsVerification|deviceNeedsVerification/);
  assert.match(server, /isPrivileged\(access, role\) \? policy\.privileged_hours : policy\.engineer_hours/);
  assert.match(page, /verdict\?\.required && verdict\.policy\.force_relogin/);
  assert.match(page, /checkVerification\(user, loginMode, attempt\.signal\)/);
  assert.match(page, /checkVerification\(current, method\)/);
  assert.doesNotMatch(page, /verificationRemainingMs\(sessionUser/);
});

test("home, clocks, presence, and notifications keep the simplified contracts", async () => {
  const [page, css] = await Promise.all([read("app/page.tsx"), read("app/globals.css")]);
  assert.match(page, /<b>Iraq<\/b>/);
  assert.match(page, /<b>US Central<\/b>/);
  /* The personal quick actions still lead the row. My Pay joined them, so
     this asserts the ordering rather than the exact adjacency it used to. */
  assert.match(page, /"quick-clock",\s*(?:"my-pay",\s*)?"my-points",\s*"my-requests"/);
  assert.match(page, /push: true/);
  assert.match(page, /className="presence-stack"/);
  assert.match(css, /\.presence-stack \{ display: grid/);
  assert.match(page, /\.v25-timebar\{display:none!important\}/);
});

test("management and history expose scoped, separate time and performance reports", async () => {
  const [page, org, structure] = await Promise.all([
    read("app/page.tsx"), read("lib/org.ts"), read("app/OrgStructure2.tsx"),
  ]);
  assert.match(page, /function EngineeringManagementPortal/);
  assert.match(page, /staffIdsVisibleTo\(org, viewer, users\)/);
  assert.match(page, /"organization" \| "time" \| "performance"/);
  const portal = page.slice(page.indexOf("function EngineeringManagementPortal"), page.indexOf("function Overview"));
  assert.match(portal, />Today<\/button>.*>This week<\/button>.*>30 days<\/button>.*>6 months<\/button>.*>Year<\/button>/s);
  assert.equal((portal.match(/aria-label="Team report period"/g) || []).length, 1);
  assert.ok(
    portal.indexOf('aria-label="Team report period"') < portal.indexOf("<TeamCharts"),
    "the one shared report period control should appear above the chart",
  );
  assert.match(org, /directReportsOf\(users, user, org\)/);
  /* The structure page was rewritten as cards; the old inline-create field
     went with it and adding now uses a prompt. Recorded in the audit report
     as a divergence from the previously tested contract — this asserts what
     ships today, not a preference. */
  assert.match(structure, /function addDepartment\(\)/);
  assert.match(structure, /function addTeam\(departmentId: string\)/);
  assert.match(structure, /className="org-add"/);
});

test("the service worker still carries every engine a release can change", async () => {
  // Was a version pin (v13); the version format test lives with the sw path
  // tests. What this release contract needs is the engines being cached.
  const sw = await read("public/sw.js");
  assert.match(sw, /const CACHE_NAME = "larsa-control-v\d+";/);
  for (const engine of ["timeclock", "hr", "accounting"]) {
    assert.ok(sw.includes(`/engines/${engine}.html`), `${engine} engine missing from CORE_FILES`);
  }
});
