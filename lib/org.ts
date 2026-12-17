"use client";

/* The company's shape -- departments, teams, and who answers to whom -- plus
 * the rules that turn that shape into what a person is allowed to look at.
 *
 * Two things this deliberately does NOT assume, because the company does not
 * work that way: that a person belongs to one team, and that a person has one
 * boss. Somebody can sit on the structural team and the sales team, lead one
 * of them, and head a department at the same time. Every relationship here is
 * therefore a list, never a single field.
 *
 * The chart does not start empty. Every staff record already carries a
 * department, and several carry a role that says plainly who leads ("Structural
 * Team Leader", "Architectural Team Leader"), so the first view is built from
 * what is already known rather than asking one person to type the whole company
 * in by hand. That derived chart is only a starting point -- the moment anybody
 * edits it, the edited version is stored and used from then on.
 *
 * Stored inside the same larsaStaffV8 blob as the staff list, so it syncs
 * through Supabase to everyone without any new plumbing.
 */

import { ensureDefaultApprovalFlows } from "./approval-flow";

const STORE_KEY = "larsaStaffV8";

export type Department = {
  id: string;
  name: string;
  /* More than one, because a department can be jointly run. */
  headIds: string[];
};

export type Team = {
  id: string;
  departmentId: string;
  name: string;
  leadIds: string[];
  memberIds: string[];
};

export type ExecutivePosition = {
  id: string;
  title: string;
  /* A position normally has one holder, but co-leadership stays possible. */
  personIds: string[];
  /**
   * Position-level reporting stays separate from the people who currently
   * hold each position. Direct reports are derived by reversing these links,
   * so the two sides of the chart can never disagree.
   */
  reportsToPositionIds?: string[];
};

export type OrgChart = {
  departments: Department[];
  teams: Team[];
  /** Company leadership sits above departments and remains independently editable. */
  executivePositions?: ExecutivePosition[];
  /** Explicit removals distinguish a real delete from a stale partial chart. */
  removedExecutivePositionIds?: string[];
  removedDepartmentIds?: string[];
  removedTeamIds?: string[];
  /**
   * Optional line-management relationships, independent of department heads
   * and team leads. A person may have more than one line manager here (for
   * example an operational manager and a technical manager) without changing
   * their functional role in the chart.
   */
  reporting?: Record<string, string[]>;
};

export type OrgUser = {
  id: string;
  name?: string;
  access?: string;
  role?: string;
  department?: string;
  manager?: string;
  enabled?: boolean;
  teamGrants?: string[];
  departmentGrants?: string[];
};

export const EMPTY_ORG: OrgChart = { departments: [], teams: [] };

function readBlob(): Record<string, unknown> | null {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function readStoredOrg(): OrgChart | null {
  const blob = readBlob();
  const org = blob ? (blob.org as OrgChart | undefined) : undefined;
  if (!org || typeof org !== "object" || !Array.isArray(org.departments)) return null;
  const reporting = org.reporting && typeof org.reporting === "object"
    ? Object.fromEntries(Object.entries(org.reporting).map(([id, managers]) => [
      id,
      Array.isArray(managers) ? managers.filter((value): value is string => typeof value === "string" && value.trim().length > 0) : [],
    ]))
    : undefined;
  const executivePositions = Array.isArray(org.executivePositions)
    ? org.executivePositions.flatMap((position) => {
      if (!position || typeof position !== "object") return [];
      const row = position as Partial<ExecutivePosition>;
      const id = typeof row.id === "string" ? row.id.trim() : "";
      const title = typeof row.title === "string" ? row.title.trim() : "";
      if (!id || !title) return [];
      return [{
        id,
        title,
        personIds: Array.isArray(row.personIds)
          ? row.personIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
          : [],
        ...(Array.isArray(row.reportsToPositionIds) ? {
          reportsToPositionIds: row.reportsToPositionIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0 && value !== id),
        } : {}),
      }];
    })
    : undefined;
  return {
    departments: org.departments,
    teams: Array.isArray(org.teams) ? org.teams : [],
    ...(executivePositions ? { executivePositions } : {}),
    ...(Array.isArray(org.removedExecutivePositionIds) ? {
      removedExecutivePositionIds: org.removedExecutivePositionIds.filter((id): id is string => typeof id === "string"),
    } : {}),
    removedDepartmentIds: Array.isArray(org.removedDepartmentIds) ? org.removedDepartmentIds.filter((id): id is string => typeof id === "string") : [],
    removedTeamIds: Array.isArray(org.removedTeamIds) ? org.removedTeamIds.filter((id): id is string => typeof id === "string") : [],
    ...(reporting ? { reporting } : {}),
  };
}

export function writeOrg(next: OrgChart): boolean {
  const blob = readBlob();
  if (!blob) return false;
  blob.org = next;
  /* Keep a durable edit revision beside the chart.  The sync bootstrap uses
     this to distinguish a locally saved change that is still waiting for the
     server from an intentionally empty chart already confirmed by the server.
     Date.now() is monotonic per browser save; the increment handles two
     saves in the same millisecond. */
  const previousRevision = typeof blob.orgRevision === "number" && Number.isFinite(blob.orgRevision)
    ? blob.orgRevision
    : 0;
  blob.orgRevision = Math.max(Date.now(), previousRevision + 1);
  /* A structure edit is also an approval-routing event.  Seed or refresh the
     default route immediately, but leave every chain explicitly edited in
     Approval Flow untouched.  Keeping this beside the org write means new
     departments, teams, and memberships all get the same behaviour. */
  const users = Array.isArray(blob.users) ? blob.users as OrgUser[] : [];
  const routing = ensureDefaultApprovalFlows(
    users,
    next,
    (blob.flowConfig || null) as Record<string, Record<string, string[]>> | null,
    (blob.flowConfigMeta || null) as Record<string, Record<string, { mode: "default" | "manual"; touchedAt?: string }>> | null,
  );
  blob.flowConfig = routing.flowConfig;
  blob.flowConfigMeta = routing.flowConfigMeta;
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(blob));
    return true;
  } catch {
    return false;
  }
}

export function newId(prefix: string): string {
  const stamp = Date.now().toString(36);
  const noise = Math.floor(Math.random() * 46656).toString(36);
  return prefix + "_" + stamp + noise;
}

function looksLikeLeader(role: string | undefined): boolean {
  const text = String(role || "").toLowerCase();
  return (
    text.indexOf("team lead") >= 0 ||
    text.indexOf("head") >= 0 ||
    text.indexOf("manager") >= 0 ||
    text.indexOf("ceo") >= 0
  );
}

/* The chart implied by the staff list on its own: one department per distinct
   department name, everybody filed under theirs, and anyone whose job title
   says they lead put forward as head. Ids are derived from the name so the
   same chart comes out on every device until somebody saves a real one. */
export function buildFallbackOrg(users: OrgUser[]): OrgChart {
  const byId = new Map(users.map((user) => [user.id.toLowerCase(), user]));
  const byDisplayName = new Map(users.map((user) => [String(user.name || "").trim().toLowerCase(), user]));
  const reporting: Record<string, string[]> = {};
  users.forEach((user) => {
    const named = String(user.manager || "").trim().toLowerCase();
    if (!named) return;
    const manager = byId.get(named) || byDisplayName.get(named);
    if (manager && manager.id !== user.id) reporting[user.id] = [manager.id];
  });
  const byName = new Map<string, OrgUser[]>();
  users.forEach((user) => {
    if (user.enabled === false) return;
    const name = String(user.department || "").trim();
    if (!name) return;
    const list = byName.get(name) || [];
    list.push(user);
    byName.set(name, list);
  });

  const departments: Department[] = [];
  const teams: Team[] = [];
  [...byName.keys()].sort().forEach((name) => {
    const members = byName.get(name) || [];
    const id = "dep_auto_" + name.toLowerCase().split(" ").join("_");
    departments.push({ id, name, headIds: members.filter((row) => looksLikeLeader(row.role)).map((row) => row.id) });
    teams.push({
      id: "team_auto_" + name.toLowerCase().split(" ").join("_"),
      departmentId: id,
      name: name,
      leadIds: members.filter((row) => looksLikeLeader(row.role)).map((row) => row.id),
      memberIds: members.map((row) => row.id),
    });
  });
  return { departments, teams, reporting };
}

/* What the app should actually use: a saved chart if there is one, otherwise
   the one implied by the staff list. */
export function effectiveOrg(users: OrgUser[]): OrgChart {
  const stored = readStoredOrg();
  /* An explicitly saved empty chart is meaningful. Falling back whenever
     its department list is empty resurrected departments from employee
     profiles immediately after an administrator removed the last one. */
  if (stored) return stored;
  return buildFallbackOrg(users);
}

/* Two account types converge on the same org-chart capability: the single
   protected Super Admin, and anyone the Super Admin has promoted to the
   Admin role. Both get every department and every team, unrestricted --
   this stays a plain access-string check, matching how it always worked
   for Super Admin alone, rather than routing through the granular
   permission-profile system the rest of the app uses. Admin is still not
   Super Admin: it grants full org-chart control, not the protected-owner
   status itself, which stays locked to a single account everywhere else
   (account deletion, the role dropdown, the database trigger). */
export function isOrgAdmin(user: OrgUser | null | undefined): boolean {
  return Boolean(user && (user.access === "Super Admin" || user.access === "Admin"));
}

export function departmentsHeadedBy(org: OrgChart, userId: string): Department[] {
  return org.departments.filter((row) => Array.isArray(row.headIds) && row.headIds.indexOf(userId) >= 0);
}

export function teamsLedBy(org: OrgChart, userId: string): Team[] {
  return org.teams.filter((row) => Array.isArray(row.leadIds) && row.leadIds.indexOf(userId) >= 0);
}

export function teamsContaining(org: OrgChart, userId: string): Team[] {
  return org.teams.filter((row) => Array.isArray(row.memberIds) && row.memberIds.indexOf(userId) >= 0);
}

export function departmentsContaining(org: OrgChart, userId: string): Department[] {
  const ids = new Set(teamsContaining(org, userId).map((team) => team.departmentId));
  return org.departments.filter((row) => ids.has(row.id));
}

/* Anyone who reports to a manager. The chart's reporting lines take priority
   when that person has an explicit entry; older staff records still use the
   name-based manager field until an admin saves a line in the chart. */
export function directReportsOf(users: OrgUser[], manager: OrgUser | null | undefined, org?: OrgChart): OrgUser[] {
  if (!manager) return [];
  const id = manager.id;
  const name = String(manager.name || "").trim().toLowerCase();
  return users.filter((row) => {
    if (row.id === id) return false;
    if (org?.reporting && Object.prototype.hasOwnProperty.call(org.reporting, row.id)) {
      return (org.reporting[row.id] || []).includes(id);
    }
    const value = String(row.manager || "").trim().toLowerCase();
    if (!value) return false;
    return value === id.toLowerCase() || value === name;
  });
}

/* Every team this person may look into: they run the company, they head the
   department it sits in, they lead it, or it was granted to them by hand.
   Being merely a member is not on that list -- sitting on a team does not
   entitle you to your colleagues' timesheets. */
export function teamsVisibleTo(org: OrgChart, user: OrgUser | null | undefined): Team[] {
  if (!user) return [];
  if (isOrgAdmin(user)) return org.teams;

  const departmentIds = new Set(departmentsHeadedBy(org, user.id).map((row) => row.id));
  (user.departmentGrants || []).forEach((id) => departmentIds.add(id));

  const teamIds = new Set(teamsLedBy(org, user.id).map((row) => row.id));
  (user.teamGrants || []).forEach((id) => teamIds.add(id));

  return org.teams.filter((team) => teamIds.has(team.id) || departmentIds.has(team.departmentId));
}

export function staffIdsVisibleTo(org: OrgChart, user: OrgUser | null | undefined, users: OrgUser[]): Set<string> {
  const ids = new Set<string>();
  if (!user) return ids;
  ids.add(user.id);
  teamsVisibleTo(org, user).forEach((team) => {
    (team.memberIds || []).forEach((id) => ids.add(id));
    (team.leadIds || []).forEach((id) => ids.add(id));
  });
  directReportsOf(users, user, org).forEach((row) => ids.add(row.id));
  return ids;
}

export function teamTimesheetPeople<T extends OrgUser & { offboarded?: boolean; recycled?: boolean; pendingApproval?: boolean }>(
  org: OrgChart, viewer: OrgUser | null, users: T[],
): T[] {
  const ids = staffIdsVisibleTo(org, viewer, users);
  if (!viewer) return [];
  const positions = org.executivePositions || [];
  const held = new Set(positions.filter((position) => position.personIds.includes(viewer.id)).map((position) => position.id));
  for (const position of positions) {
    if (position.reportsToPositionIds?.some((id) => held.has(id))) {
      position.personIds.forEach((id) => ids.add(id));
    }
  }
  return users.filter((user) => ids.has(user.id) && user.enabled !== false && user.offboarded !== true
    && user.recycled !== true && user.pendingApproval !== true && user.access !== "Client");
}

/* The portal is open to everybody: an ordinary engineer opens it to see which
   department and teams they are part of and who they report to. What differs
   is how much of it they can see and change, not whether they get in. */
export function canSeeOrgPortal(): boolean {
  return true;
}

/* Whether this person is responsible for anybody, and so gets the management
   half of the portal. */
export function isResponsibleForOthers(org: OrgChart, user: OrgUser | null | undefined, users: OrgUser[]): boolean {
  if (!user) return false;
  if (isOrgAdmin(user)) return true;
  if (departmentsHeadedBy(org, user.id).length) return true;
  if (teamsLedBy(org, user.id).length) return true;
  if ((user.teamGrants || []).length || (user.departmentGrants || []).length) return true;
  return directReportsOf(users, user, org).length > 0;
}

/* Super Admin shapes the whole chart. A department head shapes their own
   department, so forming a team does not have to go through one person. */
export function canEditDepartment(
  org: OrgChart,
  user: OrgUser | null | undefined,
  departmentId: string,
  users: OrgUser[] = [],
): boolean {
  if (isOrgAdmin(user)) return true;
  if (!user) return false;
  if (departmentsHeadedBy(org, user.id).some((row) => row.id === departmentId)) return true;
  const directIds = new Set(directReportsOf(users, user, org).map((row) => row.id));
  return org.teams.some((team) => team.departmentId === departmentId
    && [...(team.memberIds || []), ...(team.leadIds || [])].some((id) => directIds.has(id)));
}

export function canCreateDepartments(user: OrgUser | null | undefined): boolean {
  return isOrgAdmin(user);
}

/* Who a given person is allowed to put on a team. Super Admin may pick anyone;
   a head picks from their department plus anyone reporting to them. */
export function assignableTo(org: OrgChart, user: OrgUser | null | undefined, users: OrgUser[], departmentId: string): OrgUser[] {
  const active = users.filter((row) => row.enabled !== false);
  if (isOrgAdmin(user)) return active;
  if (!user) return [];
  const allowed = new Set<string>();
  directReportsOf(active, user, org).forEach((row) => allowed.add(row.id));
  org.teams
    .filter((team) => team.departmentId === departmentId)
    .forEach((team) => {
      (team.memberIds || []).forEach((id) => allowed.add(id));
      (team.leadIds || []).forEach((id) => allowed.add(id));
    });
  return active.filter((row) => allowed.has(row.id));
}

export function departmentById(org: OrgChart, id: string): Department | null {
  return org.departments.find((row) => row.id === id) || null;
}

export function teamById(org: OrgChart, id: string): Team | null {
  return org.teams.find((row) => row.id === id) || null;
}

/* Everyone this person answers to: the leads of every team they sit on, the
   heads of those teams' departments, and whoever is named on their record. */
export function managersOf(org: OrgChart, userId: string, users: OrgUser[]): string[] {
  const ids = new Set<string>();
  teamsContaining(org, userId).forEach((team) => {
    (team.leadIds || []).forEach((id) => { if (id !== userId) ids.add(id); });
    const department = departmentById(org, team.departmentId);
    if (department) (department.headIds || []).forEach((id) => { if (id !== userId) ids.add(id); });
  });
  /* A line manager is independent from the functional chart. This is what
     lets a department head report to an executive, or a technical lead and
     an operational manager both appear without either role overwriting the
     other. An explicit empty list intentionally means "no extra line". */
  const hasReportingEntry = Boolean(org.reporting && Object.prototype.hasOwnProperty.call(org.reporting, userId));
  if (hasReportingEntry) {
    (org.reporting?.[userId] || []).forEach((id) => { if (id !== userId) ids.add(id); });
  }
  const self = users.find((row) => row.id === userId);
  if (!hasReportingEntry) {
    const named = String(self && self.manager ? self.manager : "").trim().toLowerCase();
    if (named) {
      const match = users.find((row) => row.id.toLowerCase() === named || String(row.name || "").trim().toLowerCase() === named);
      if (match && match.id !== userId) ids.add(match.id);
    }
  }
  return [...ids];
}

export function rolesOf(org: OrgChart, user: OrgUser): string[] {
  const roles: string[] = [];
  // isOrgAdmin now covers both account types (see its own comment) -- keep
  // them distinguishable here rather than calling an Admin "Super Admin".
  if (user.access === "Super Admin") roles.push("Super Admin");
  else if (isOrgAdmin(user)) roles.push("Org Admin");
  departmentsHeadedBy(org, user.id).forEach((row) => roles.push("Head of " + row.name));
  teamsLedBy(org, user.id).forEach((row) => roles.push("Lead of " + row.name));
  return roles;
}
