"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { LockKeyhole, RefreshCw, Search, ShieldCheck } from "lucide-react";
import { hoursTicket } from "../lib/hoursSession";
import { getSupabaseClient } from "../lib/supabase/client";
import "./hours-access.css";

type Person = {
  id: string; name: string; email?: string; access?: string;
  enabled?: boolean; pendingApproval?: boolean; offboarded?: boolean; recycled?: boolean;
};
type Props = { viewer: Person; people: readonly Person[] };
const scopes = { self: "Own records only", team: "Their teams", department: "Their department", company: "Entire company" };
type Grant = { person: string; reach: keyof typeof scopes; claimer: boolean; planner: boolean; reviewer: boolean };
type Change = { action: "grant"; input: Grant } | { action: "revoke"; input: { person: string } };

async function request(id: string, signal: AbortSignal, change?: Change) {
  const client = getSupabaseClient();
  const ticket = await hoursTicket(id);
  if (!client || signal.aborted) throw Error("Unavailable");
  const { data, error } = await client.rpc("performance_hours", {
    p_person: id, p_action: change?.action ?? "permissions", p_input: change?.input ?? {}, p_proof: ticket.proof,
  }).abortSignal(signal);
  if (error || !data || data.error) throw Error(error?.message || data?.error || "Unavailable");
  if (data.sessionProof) ticket.accept(data.sessionProof);
  return data;
}

// Keep authorization independent of the directory's role presets and Save user action.
export function HoursAccess({ viewer, people }: Props) {
  const [selected, select] = useState(viewer.id);
  const [query, search] = useState("");
  const [grants, setGrants] = useState<Grant[] | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const active = useRef<AbortController | null>(null);
  const sync = useCallback(async (change?: Change) => {
    if (active.current || change?.input.person === viewer.id) return;
    const task = new AbortController();
    active.current = task;
    const timer = setTimeout(() => task.abort(), 45000);
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (change) await request(viewer.id, task.signal, change);
      const fresh = await request(viewer.id, task.signal);
      if (task.signal.aborted || !Array.isArray(fresh.grants)) throw Error("Unavailable");
      setGrants(fresh.grants);
      if (change) setNotice(change.action === "grant" ? "Hours access saved." : "Hours access revoked.");
    } catch (e) {
      if (active.current !== task) return;
      setGrants(null);
      setError(e instanceof Error && /HOURS_(PRIVATE|VERIFY|POLICY)/.test(e.message)
        ? "Only the signed-in owner can manage Hours Performance."
        : change ? "Could not confirm this change. Refresh to check the current permissions."
          : "Could not load Hours Performance access. Refresh to try again.");
    } finally {
      clearTimeout(timer);
      if (active.current === task) { active.current = null; setBusy(false); }
    }
  }, [viewer.id]);
  useEffect(() => {
    // Skip React's discarded development mount without starting a second request.
    let mounted = true;
    queueMicrotask(() => { if (mounted) void sync(); });
    return () => { mounted = false; active.current?.abort(); active.current = null; };
  }, [sync]);

  const rights = new Map((grants ?? []).map(g => [g.person, g]));
  const eligible = new Map(people.filter(p => p.id !== viewer.id && p.enabled !== false && !p.pendingApproval
    && !p.offboarded && !p.recycled && p.email?.trim() && !["Viewer", "Client"].includes(p.access ?? "")).map(p => [p.id, p]));
  // Keep obsolete grants reachable for revocation after an account leaves the active directory.
  const others = [...eligible.values()];
  for (const id of rights.keys()) {
    if (id !== viewer.id && !eligible.has(id)) others.push({ id, name: "Inactive account", email: id });
  }
  others.sort((a, b) => Number(rights.has(b.id)) - Number(rights.has(a.id)) || a.name.localeCompare(b.name));
  const directory = [viewer, ...others];
  const matches = directory.filter(p => [p.name, p.email].some(v => v?.toLowerCase().includes(query.trim().toLowerCase())));
  const person = matches.find(p => p.id === selected);
  const current = person && rights.get(person.id);
  return (
    <section className="ha-panel" aria-label="Hours Performance access" aria-busy={busy}>
      <div className="ha-heading">
        <div>
          <h3><LockKeyhole size={17} aria-hidden /> Hours Performance</h3>
          <p>Only you can grant access. All other accounts start with this page hidden, including administrators.</p>
        </div>
        {grants && <strong className="ha-count">{!rights.size ? "Only you have access" :
          `Owner + ${rights.size} ${rights.size === 1 ? "grant" : "grants"}`}</strong>}
        <button type="button" className="ha-refresh" aria-label="Refresh hours access" disabled={busy} onClick={() => void sync()}>
          <RefreshCw size={15} aria-hidden />
        </button>
      </div>
      {error && <p role="alert" className="ha-error">{error}</p>}
      {!grants && busy && <p role="status" className="ha-loading">Loading access…</p>}
      {grants && <div className="ha-grid">
        <div className="ha-directory">
          <label className="ha-search">
            <Search size={16} aria-hidden />
            <input type="search" aria-label="Search hours users" placeholder="Search name or email" value={query}
              onChange={e => search(e.target.value)} disabled={busy} />
          </label>
          <div className="ha-list">
            {!matches.length && <p>No matching accounts.</p>}
            {matches.map(p => <button type="button" key={p.id} aria-pressed={p.id === person?.id} disabled={busy}
              onClick={() => { select(p.id); setNotice(""); }}>
              <span><b>{p.name}</b><small>{p.email}</small></span>
              <span className="ha-state">{p.id === viewer.id ? "Owner" : rights.has(p.id) ? "Allowed" : "Hidden"}</span>
            </button>)}
          </div>
        </div>
        <div className="ha-editor">
          {!person ? <p>Select an account to manage access.</p> : <>
          <div><h4>{person.name}</h4><p>{person.email}</p></div>
          {person.id === viewer.id ? <div className="ha-owner">
            <ShieldCheck size={20} aria-hidden />
            <div><b>Owner · Full access</b>
              <p>You can view every team, manage assignments, review other employees’ work and control permissions.</p>
              <p>Select another employee to grant or change access.</p>
            </div>
          </div> : <GrantEditor key={person.id + JSON.stringify(current)} id={person.id}
            current={current} eligible={eligible.has(person.id)} disabled={busy} save={sync} />}
          </>}
          <p role="status" className="ha-saved">{busy ? "Updating access…" : notice}</p>
        </div>
      </div>}
    </section>
  );
}

function GrantEditor({ id, current, eligible, disabled, save }: {
  id: string; current?: Grant; eligible: boolean; disabled: boolean; save: (change: Change) => void;
}) {
  const [allowed, allow] = useState(!!current);
  const [draft, edit] = useState<Grant>(current ?? {
    person: id, reach: "self", claimer: false, planner: false, reviewer: false,
  });
  const revoke = !!current && (!allowed || !eligible);
  const changed = !current || (["reach", "claimer", "planner", "reviewer"] as const).some(k => current[k] !== draft[k]);
  const self = draft.reach === "self";
  return (
    <fieldset disabled={disabled} className="ha-fields">
      {!eligible ? <p>This account is no longer eligible. You can revoke the existing grant.</p> : <>
        <label className="ha-view"><input type="checkbox" checked={allowed} onChange={e => allow(e.target.checked)} />
          Allow access to Hours Performance</label>
        {allowed && <>
          <label className="ha-scope">Records this person can view
            <select value={draft.reach} onChange={e => {
              const reach = e.target.value as Grant["reach"];
              edit({ ...draft, reach, ...(reach === "self" && { planner: false, reviewer: false }) });
            }}>
              {Object.entries(scopes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <div className="ha-options">
            <b>Optional actions</b>
            <label><input type="checkbox" checked={draft.claimer} onChange={e => edit({ ...draft, claimer: e.target.checked })} />
              Claim own completed hours</label>
            <label><input type="checkbox" checked={draft.planner} disabled={self} onChange={e => edit({ ...draft, planner: e.target.checked })} />
              Plan and assign work</label>
            <label><input type="checkbox" checked={draft.reviewer} disabled={self} onChange={e => edit({ ...draft, reviewer: e.target.checked })} />
              Review claims and record quality issues</label>
            {self && <p>Planning and review require a team, department or company scope.</p>}
          </div>
        </>}
      </>}
      {revoke && <p>This removes access to the page, records and actions.</p>}
      <button type="button" className={revoke ? "ha-revoke" : "ha-save"} disabled={!revoke && (!allowed || !changed)}
        onClick={() => save(revoke ? { action: "revoke", input: { person: id } } : {
          action: "grant", input: { person: id, reach: draft.reach, claimer: draft.claimer, planner: draft.planner, reviewer: draft.reviewer },
        })}>
        {revoke ? "Revoke access" : "Save access"}
      </button>
    </fieldset>
  );
}
