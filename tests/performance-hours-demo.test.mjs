import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

// Restrict the fixture to the same pure calculation helpers as the real board.
function load(name, dependencies = {}) {
  const source = readFileSync(new URL("../lib/" + name + ".ts", import.meta.url), "utf8");
  const output = ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS });
  const api = {};
  new Function("exports", "require", output)(api, key => {
    assert.ok(Object.hasOwn(dependencies, key), "Unexpected fixture dependency " + key);
    return dependencies[key];
  });
  return api;
}
const hours = load("performanceHours");
const { makeHoursDemo } = load("performanceHoursDemo", { "./performanceHours": hours });
const { periodOf, offset, inside, summary, staffing, loadByWeek, trend } = hours;
const today = "2026-12-19";
const span = periodOf(today, "Week", 6);

test("sample opens to a complete week with independent quality, schedule and hours measures", () => {
  for (let first = 0; first < 7; first++) {
    const week = periodOf(today, "Week", first);
    const { snapshot: s, sessions, viewer, asOf } = makeHoursDemo(week.from, first, week);
    assert.equal(asOf, week.to);
    assert.equal(s.firstDay, first);
    assert.equal(s.people.length, 8);
    assert.ok(s.people.some(p => p.paid === 20));
    assert.equal(s.jobs.length, 24);
    assert.deepEqual(s.jobs.filter(j => j.person === viewer.id).map(j => j.budget), [20, 10, 10]);
    const total = summary(s.people, s.jobs, sessions, week);
    assert.deepEqual([total.paid, total.assigned, total.earned, total.pending], [300, 256, 212, 22]);
    assert.deepEqual([total.done, total.timely, total.first_pass, total.repeats, total.errors, total.severe],
      [20, 16, 14, 3, 2, 1]);
    assert.ok(total.net > 0 && total.net === total.presence - total.breaks);
    assert.equal(s.jobs.filter(j => j.status === "claimed" && j.person !== viewer.id).length, 2);
    const load = staffing(s.people, s.jobs, s.intake, week);
    assert.deepEqual([load.waiting, load.demand, load.gap, load.rebalance], [36, 292, 8, 10]);
    for (const entry of s.intake) {
      const allocated = s.jobs.filter(j => j.source === entry.id).reduce((n, j) => n + j.budget, 0);
      assert.equal(entry.remaining + allocated, entry.budget);
    }
  }
});

test("each sample is isolated, reproducible and consistent when changing the report window", () => {
  const sample = makeHoursDemo(today, 6, span);
  const wider = { from: offset(span.from, -30), to: offset(span.to, 31) };
  const { snapshot: s, sessions } = makeHoursDemo(today, 6, wider);
  assert.deepEqual(s.jobs.filter(j => inside(j.planned, span)), sample.snapshot.jobs);
  assert.deepEqual(sessions.filter(r => inside(r.date, span)), sample.sessions);
  assert.deepEqual(makeHoursDemo(span.to, 6, span), sample);
  const ids = new Set(s.people.map(p => p.id));
  assert.ok([...ids, ...s.jobs.map(j => j.id), ...s.teams.map(t => t.id), ...s.intake.map(i => i.id)]
    .every(id => id.startsWith("demo-")));
  assert.ok(sessions.every(r => ids.has(r.uid)));
  assert.equal(new Set(s.jobs.map(j => j.id)).size, s.jobs.length);
  assert.equal(s.groups.length, 6);
  for (const g of s.groups) {
    const members = s.people.filter(p => g.ids.includes(p.id));
    const stats = summary(members, s.jobs, sessions, wider);
    assert.equal(g.people, members.length);
    for (const key of ["paid", "earned", "done", "first_pass", "timely", "errors"]) assert.equal(g[key], stats[key]);
  }
  sample.snapshot.jobs[0].budget = 0;
  assert.ok(makeHoursDemo(today, 6, span).snapshot.jobs[0].budget > 0);
});

test("history matches each job, only approved work earns hours and reviewers are independent", () => {
  const { snapshot: s } = makeHoursDemo(today, 6, span);
  for (const job of s.jobs) {
    const events = s.history.filter(h => h.id === job.id);
    assert.equal(events[0].action, "assign");
    assert.deepEqual(events.at(-1).detail, job);
    assert.equal(events.length, job.version);
    assert.equal(job.status === "approved", job.credit !== null && job.finished !== null);
    if (job.finished) assert.ok(job.finished >= job.planned && job.finished <= span.to);
    for (const h of events.filter(h => ["approve", "return", "redline"].includes(h.action))) {
      assert.notEqual(h.actor, s.people.find(p => p.id === job.person).name);
    }
  }
});

test("the rolling forecast has sustained pressure in steel, room for sales in design and an adjusted week", () => {
  const forecast = { from: span.from, to: offset(span.from, 55) };
  const { snapshot: s, sessions, asOf } = makeHoursDemo(today, 6, forecast);
  assert.ok(sessions.every(r => r.date <= asOf));
  assert.ok(s.jobs.filter(j => j.planned > asOf).every(j => j.status === "assigned" && !j.submitted));
  const weeks = loadByWeek(s.people, s.jobs, s.intake, s.capacity, forecast, 6);
  assert.deepEqual(weeks.map(w => w.capacity), [300, 300, 300, 284, 300, 300, 300, 300]);
  const team = id => loadByWeek(
    s.people.filter(p => s.teams.find(t => t.id === id).ids.includes(p.id)),
    s.jobs, s.intake.filter(i => i.team === id), s.capacity, forecast, 6);
  assert.ok(team("demo-steel").filter(w => w.gap < 0).length >= 6);
  assert.ok(team("demo-design").filter(w => w.gap > 0).length >= 6);
});

test("historical trends cover a full year and reconcile to annual totals", () => {
  const year = periodOf("2025-05-01", "Year", 6);
  const { snapshot: s, sessions } = makeHoursDemo(today, 6, year);
  const months = trend(s.people, s.jobs, sessions, year, 6);
  assert.equal(months.length, 12);
  assert.ok(months.every(m => m.earned > 0 && m.net > 0 && m.assigned > 0));
  assert.equal(months.reduce((n, m) => n + m.earned, 0), s.groups[0].earned);
  assert.ok(new Set(months.map(m => m.earned)).size > 5);
});
