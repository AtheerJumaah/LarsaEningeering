import {
  days, inside, loadByWeek, offset, periodOf, summary,
  type Group, type Job, type Person, type Session, type Snapshot, type Span,
} from "./performanceHours";

// This fixture only accepts calendar values. No staff records, attendance or
// permissions from the live workspace are used to build the sample.
type Milestone = [
  project: string, deliverable: string, hours: number, start: number, due: number,
  outcome: number | "assigned" | "claimed" | "returned", checks?: number, feedback?: Job["redline"],
];
type Engineer = { name: string; team: number; weekly: number; tasks: Milestone[] };
const teams = [
  { id: "demo-steel", name: "Steel & canopies", department: "Structural Engineering" },
  { id: "demo-timber", name: "Timber", department: "Structural Engineering" },
  { id: "demo-design", name: "Architectural design", department: "Design Studio" },
];

// Offsets use the workspace week start. A numeric outcome is the accepted
// completion day. Named outcomes are open work and never earn hours.
const staff: Engineer[] = [
  { name: "Mira Nabil", team: 0, weekly: 40, tasks: [
    ["Juniper Plaza", "Entry canopy frame analysis", 20, 0, 3, 2],
    ["Orchard Park", "Base plate and anchor schedule", 10, 2, 4, 4, 2],
    ["Harbor Market", "North awning connection details", 10, 4, 6, "assigned"],
  ] },
  { name: "Sami Zidan", team: 0, weekly: 40, tasks: [
    ["Atlas Pavilion", "Wind load calculations", 16, 0, 1, 1],
    ["Lakeview Terminal", "Truss reactions and connection design", 20, 1, 3, 5, 4, "critical"],
    ["Willow Square", "Steel column sizing", 14, 3, 5, "claimed"],
  ] },
  { name: "Dana Nasir", team: 0, weekly: 40, tasks: [
    ["Harbor Market", "Lateral load path", 12, 0, 2, 1],
    ["Westgate School", "Shade frame shop drawing review", 8, 1, 2, 3, 2],
    ["Juniper Plaza", "Footing and pedestal checks", 12, 3, 4, "returned"],
  ] },
  { name: "Karam Salim", team: 1, weekly: 40, tasks: [
    ["Cedar Court", "Glulam beam analysis", 16, 0, 1, 1],
    ["Fern Lodge", "Rafter bearing calculations", 12, 2, 3, 3],
    ["Pine Terrace", "Deck framing and details", 12, 3, 5, 4, 1, "scope"],
  ] },
  { name: "Rana Saad", team: 1, weekly: 40, tasks: [
    ["Oak Commons", "Pergola connection schedule", 12, 0, 1, 4, 3, "minor"],
    ["Cedar Court", "Timber post layout", 8, 1, 2, 2],
    ["Elm House", "Roof diaphragm details", 8, 3, 5, "claimed"],
  ] },
  { name: "Omar Bahir", team: 2, weekly: 40, tasks: [
    ["Iris Centre", "Lobby finish plan", 8, 0, 2, 1],
    ["River Walk", "Retail frontage elevations", 8, 1, 3, 3, 2],
    ["Elm House", "Window schedule", 4, 4, 5, 4],
  ] },
  { name: "Lina Mazin", team: 2, weekly: 40, tasks: [
    ["Pine Terrace", "Courtyard concept study", 14, 0, 2, 2],
    ["Orchard Park", "Entrance elevations", 10, 2, 3, 4, 3],
    ["River Walk", "Lighting layout", 6, 4, 5, 5],
  ] },
  { name: "Zaid Noor", team: 2, weekly: 20, tasks: [
    ["Fern Lodge", "Interior sections", 8, 0, 2, 2],
    ["Iris Centre", "Reception desk details", 4, 2, 3, 3],
    ["Elm House", "Door schedule", 4, 3, 5, 4],
  ] },
];
const feedbackNotes = {
  critical: "Client flagged a missing load case. Pause issue and recheck the package.",
  major: "Client identified a coordination error requiring a revised submittal.",
  minor: "Client marked a missing drawing reference.",
  scope: "Client requested an additional option after approval.",
  cleared: "The client confirmed the original detail was correct.",
};

function benchmark(code: string, label: string, members: Person[], jobs: Job[], span: Span): Group {
  const { paid, earned, done, timely, first_pass, errors } = summary(members, jobs, [], span);
  return { code, label, people: members.length, ids: members.map(p => p.id),
    paid, earned, done, timely, first_pass, errors };
}

// Each week has its own deterministic stream, so switching date ranges does
// not change any overlapping records or rely on browser storage.
function sequence(start: string) {
  let seed = Date.parse(start) / 86400000;
  return (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 4294967296 * limit);
  };
}

export function makeHoursDemo(today: string, firstDay: number, span: Span) {
  const current = periodOf(today, "Week", firstDay);
  const asOf = current.to;
  const capacity: Snapshot["capacity"] = [];
  const people = staff.map(({ name, team, weekly }, i) => {
    const person = { id: "demo-person-" + i, name, department: teams[team].department, paid: 0 };
    if (weekly !== 40) capacity.push({ person: person.id, starts: "2000-01-01", hours: weekly, single_week: false });
    if (i === 6) capacity.push({ person: person.id, starts: offset(current.from, 21), hours: 24, single_week: true });
    person.paid = loadByWeek([person], [], [], capacity, span, firstDay).reduce((n, w) => n + w.capacity, 0);
    return person;
  });
  const roster = teams.map((team, i) => ({
    ...team, ids: people.filter((_, p) => staff[p].team === i).map(p => p.id),
  }));
  const jobs: Job[] = [];
  const history: Snapshot["history"] = [];
  const intake: Snapshot["intake"] = [];
  const sessions: Session[] = [];

  // Generate just the requested weeks plus open work carried forward. The
  // current week is a complete scenario, even on the first day of a new week.
  const first = Math.min(0, Math.floor(days(current.from, span.from) / 7));
  const last = Math.min(7, Math.floor(days(current.from, span.to) / 7));
  for (let week = first; week <= last; week++) {
    const start = offset(current.from, week * 7);
    const date = (i: number) => offset(start, i);
    const roll = sequence(start);
    const load = [1, 1.15, 1.1, 1.2, 1, 1.15, 0.9, 0.8][week] ?? 0.85 + roll(8) / 20;
    for (const [i, engineer] of staff.entries()) {
      const { id: person, name } = people[i];
      for (const [k, task] of engineer.tasks.entries()) {
        const [project, milestone, hours, begin, due, outcome, checks = 1, feedback = null] = task;
        const planned = date(begin);
        const budget = week === 0 ? hours : Math.max(2, 2 * Math.round(hours * load / 2) + 2 * (roll(3) - 1));
        const pastDelivery = Math.max(begin, Math.min(5, due + (roll(5) === 0 ? 1 : -roll(2))));
        const result = week < 0 ? pastDelivery : week > 0 ? "assigned" : outcome;
        const status = typeof result === "number" ? "approved" : result;
        const finished = typeof result === "number" ? date(result) : null;
        const submitted = status === "assigned" ? null : finished ?? date(5);
        const rounds = week < 0 ? (roll(10) < 6 ? 1 : roll(4) ? 2 : 3) : checks;
        const redline = week < 0 ? (roll(30) === 0 ? "major" : null) : feedback;
        const job = (week === 0 ? "" : start.slice(2).replaceAll("-", "") + " · ") + project;
        const id = "demo-work-" + start + "-" + i + "-" + k;
        // One part of an incoming package was already allocated to Mira.
        const source = i === 0 && k === 2 && week >= 0 ? "demo-package-" + start : null;
        if (source && inside(planned, span)) {
          intake.push({ id: source, team: teams[0].id, job, milestone: "Awning connection package",
            planned, due: date(due), budget: budget + 18, remaining: 18 });
        }
        const open = status !== "approved" && planned <= span.to;
        if (!open && ![planned, submitted, finished].some(d => inside(d, span))) continue;
        let item: Job = { id, source, version: 1, person, job, milestone, budget, planned, due: date(due),
          work_type: /review|checks/i.test(milestone) ? "Review" : /analysis|calculations/i.test(milestone) ? "Analysis" : k === 2 ? (engineer.team === 2 ? "Architectural drawing" : "Structural drawing") : "Design",
          discipline: teams[engineer.team].name, client_code: "EX-" + (100 + project.charCodeAt(0) % 8),
          status: "assigned", rounds: 0, submitted: null, finished: null, credit: null,
          redline: null, note: null, evidence: null };
        const record = (action: string, actor: string, date: string, hour: string, change?: Partial<Job>) => {
          if (change) item = { ...item, ...change, version: item.version + 1 };
          history.push({ id, action, actor, at: date + "T" + hour + ":00+03:00", detail: item });
        };
        const reviewer = people[i === 0 ? 3 : 0].name;
        record("assign", people[0].name, planned > asOf ? asOf : planned, "09:00");
        if (submitted) {
          record("claim", name, submitted, "13:00", { submitted, status: "claimed",
            spent: Math.max(0.25, budget + ((i * 3 + k * 5 + Math.abs(week)) % 7 - 3) * 0.5),
            evidence: milestone + " submitted for engineering review." });
          if (status === "returned") {
            record("return", reviewer, submitted, "14:30", { status, rounds: 1,
              note: "Reconcile the uplift reactions with the revised support layout and resubmit." });
          } else if (finished) {
            record("approve", reviewer, finished, "14:30", { status: "approved", finished, rounds,
              credit: budget, note: rounds === 1 ? "Accepted on first check." : "Accepted after " + rounds + " engineering checks." });
            if (redline) record("redline", reviewer, finished, "16:00", { redline, note: feedbackNotes[redline] });
          }
        }
        jobs.push(item);
      }
      if (week <= 0) {
        for (let d = 0; d < (i === 1 || i === 6 ? 6 : 5); d++) {
          const work = (engineer.weekly === 20 ? 4 : i === 6 ? 6.5 : 8) + (roll(7) - 3) / 4;
          const pause = engineer.weekly === 20 ? 0.25 : 0.5;
          if (inside(date(d), span)) sessions.push({ uid: person, date: date(d),
            hours: work, presenceHours: work + pause, breakHours: pause });
        }
      }
    }
    if (week >= 0 && inside(date(2), span)) {
      intake.push(
        { id: "demo-timber-" + start, job: "Maple Annex", team: teams[1].id,
          milestone: "Porch framing review", planned: date(2), due: date(6), budget: 8, remaining: 8 },
        { id: "demo-design-" + start, job: "Grove Hall", team: teams[2].id,
          milestone: "Lobby material options", planned: date(2), due: date(5), budget: 10, remaining: 10 },
      );
    }
  }
  jobs.sort((a, b) => a.due.localeCompare(b.due) || a.job.localeCompare(b.job));
  const groups = [
    benchmark("company", "Company", people, jobs, span),
    ...Array.from(new Set(people.map(p => p.department)), dept =>
      benchmark("dept:" + dept, "Department · " + dept, people.filter(p => p.department === dept), jobs, span)),
    ...roster.map(t => benchmark("team:" + t.id, "Team · " + t.name, people.filter(p => t.ids.includes(p.id)), jobs, span)),
  ];
  const snapshot: Snapshot = { admin: true, plan: true, review: true, grants: [], firstDay,
    teams: roster, people, capacity, jobs, groups, intake, history };
  return { snapshot, sessions, asOf, viewer: { id: people[0].id, name: people[0].name } };
}
