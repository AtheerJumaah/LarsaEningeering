import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("the approved Organization Chart replaces both Structure entries", async () => {
  const [page, structure2] = await Promise.all([read("app/page.tsx"), read("app/OrgStructure2.tsx")]);
  assert.match(page, /id: "org-chart", label: "Organization Chart", description: "Visual team builder and assignment matrix"/);
  assert.doesNotMatch(page, /id: "org-chart-2"/);
  assert.doesNotMatch(page, /<OrgStructure\b/);
  assert.match(page, /tab === "organization" && <OrgStructure2/);
  assert.match(structure2, /effectiveOrg\(users\)/);
  assert.match(structure2, /writeOrg\(draft\)/);
  assert.match(structure2, /pushSyncedKeyNow\("larsaStaffV8"\)/);
});

test("Organization Chart supports overlapping roles, drag assignment, a movable visual chart, matrix review, and explicit saving", async () => {
  const structure2 = await read("app/OrgStructure2.tsx");
  assert.match(structure2, /Drag the same person into several teams or leadership roles/);
  assert.match(structure2, /useState<Structure2View>\("diagram"\)/);
  assert.match(structure2, /kind="head"/);
  assert.match(structure2, /kind="lead"/);
  assert.match(structure2, /kind="member"/);
  assert.match(structure2, /kind="executive"/);
  assert.match(structure2, /Executive positions/);
  assert.match(structure2, /addExecutivePosition/);
  assert.match(structure2, /function ExecutiveReportingEditor/);
  assert.match(structure2, /Reports to/);
  assert.match(structure2, /Direct reports/);
  assert.match(structure2, /canExecutiveReportTo/);
  assert.match(structure2, /function PeopleSortControl/);
  assert.match(structure2, /function PeoplePicker/);
  assert.match(structure2, /Choose person/);
  assert.match(structure2, /Search all people/);
  assert.match(structure2, />A–Z<\/button>/);
  assert.match(structure2, />Z–A<\/button>/);
  assert.match(structure2, /aria-expanded=\{peopleOpen\}/);
  assert.match(structure2, /closest<HTMLElement>\("\.native"\)/);
  assert.match(structure2, /requestAnimationFrame\(scrollAtEdge\)/);
  assert.match(structure2, /surface\.scrollTop \+= speed/);
  assert.match(structure2, /Assignment matrix/);
  assert.match(structure2, /Interactive visual organization chart/);
  assert.match(structure2, /function DiagramPeople/);
  assert.match(structure2, /diagramNamesVisible/);
  assert.match(structure2, /Hide employee names/);
  assert.match(structure2, /dragDepartmentId/);
  assert.match(structure2, /application\/x-larsa-department/);
  assert.match(structure2, /Move department/);
  assert.match(structure2, /build-team:/);
  assert.match(structure2, /function reorderExecutive/);
  assert.match(structure2, /function reorderDepartment/);
  assert.match(structure2, /function reorderTeam/);
  assert.match(structure2, /acceptDiagramDrop/);
  assert.match(structure2, /beginDiagramPan/);
  assert.match(structure2, /fitDiagramView/);
  assert.match(structure2, /aria-label="Zoom out"/);
  assert.match(structure2, /application\/x-larsa-organization/);
  assert.match(structure2, /Additional reporting lines/);
  assert.match(structure2, /Swipe sideways to move across the full desktop organization layout/);
  assert.match(structure2, /className="s2-structure-scroll"/);
  assert.match(structure2, /className="s2-structure-surface"/);
  assert.match(structure2, /Save changes/);
  assert.match(structure2, /disabled=\{!draft \|\| saving\}/);
});

test("mobile Organization Chart preserves the desktop card layout inside its own pan surface", async () => {
  const css = await read("app/visual-pass.css");
  assert.match(css, /\.s2-structure-scroll \{[^}]*overflow-x: auto/);
  assert.match(css, /\.s2-structure-surface \{ min-width: 1180px; \}/);
  assert.match(css, /\.s2-structure-surface \.s2-team-grid \{ grid-template-columns: repeat\(auto-fit, minmax\(285px, 1fr\)\); \}/);
  assert.match(css, /\.s2-structure-surface \.s2-dropzone \{ grid-template-columns: 90px minmax\(0, 1fr\); \}/);
});

test("Organization Chart persists executive positions without breaking older saved charts", async () => {
  const org = await read("lib/org.ts");
  assert.match(org, /export type ExecutivePosition/);
  assert.match(org, /executivePositions\?: ExecutivePosition\[\]/);
  assert.match(org, /Array\.isArray\(org\.executivePositions\)/);
  assert.match(org, /reportsToPositionIds\?: string\[\]/);
  assert.match(org, /Array\.isArray\(row\.reportsToPositionIds\)/);
  assert.match(org, /\.\.\.\(executivePositions \? \{ executivePositions \} : \{\}\)/);
});
