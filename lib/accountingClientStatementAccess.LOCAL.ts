import { getSupabaseClient } from "./supabase/client";
import { hoursTicket } from "./hoursSession";

type StatementRequest = { projectId: string; period: "full"|"month"|"custom"; detail: "summary"|"detailed"; from: string|null; toExclusive: string|null; basis: "approved"|"working" };
type StatementUser = { person: string; keep: boolean; active: () => boolean };
type HistoryCursor = null | string | [string | null, string, string, string, string];
type HistoryPage = { projectId: string; section: "manifest" | "months" | "details"; expected: string | null; after: HistoryCursor };
function day(value: unknown): Date|null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return null;
  const d=new Date(value+"T00:00:00Z");
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0,10)===value ? d:null;
}
function statementSelection(value: unknown): StatementRequest|null {
  if (!value || typeof value!=="object" || Array.isArray(value)) return null;
  const r=value as StatementRequest,keys=["projectId","period","detail","from","toExclusive","basis"];
  if(Object.keys(r).length!==keys.length||!keys.every(k=>Object.hasOwn(r,k))||typeof r.projectId!=="string"||!r.projectId||r.projectId.length>100||/[\u0000-\u001f\u007f]/.test(r.projectId)||!["full","month","custom"].includes(r.period)||!["summary","detailed"].includes(r.detail)||!["approved","working"].includes(r.basis))return null;
  if(r.period==="full"){if(r.from!==null||r.toExclusive!==null)return null;}
  else{
    const a=day(r.from),b=day(r.toExclusive);
    if(!a||!b||a>=b)return null;
    const last=new Date(b);last.setUTCDate(last.getUTCDate()-1);
    if((last.getUTCFullYear()-a.getUTCFullYear())*12+last.getUTCMonth()-a.getUTCMonth()+1>24)return null;
    if(r.period==="month"){const next=new Date(a);next.setUTCMonth(next.getUTCMonth()+1);if(a.getUTCDate()!==1||next.toISOString().slice(0,10)!==r.toExclusive)return null;}
  }
  return r;
}
export function clientStatementHistorySelection(value: unknown): HistoryPage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const page = value as HistoryPage;
  const keys = ["projectId", "section", "expected", "after"];
  if (Object.keys(value).length !== keys.length || !keys.every(key => Object.hasOwn(value, key))) return null;
  if (typeof page.projectId !== "string" || !page.projectId || page.projectId.length > 100 || /[\u0000-\u001f\u007f]/.test(page.projectId)) return null;
  if (page.expected !== null && (typeof page.expected !== "string" || !/^[a-f0-9]{64}$/.test(page.expected))) return null;
  if (page.section === "manifest") return page.after === null ? { ...page } : null;
  if (page.expected === null) return null;
  if (page.section === "months") {
    return page.after === null || typeof page.after === "string" && day(page.after) && page.after.endsWith("-01") ? { ...page } : null;
  }
  if (page.section !== "details") return null;
  if (page.after === null) return { ...page };
  if (!Array.isArray(page.after) || page.after.length !== 5) return null;
  const [recordedDate, category, source, id, approval] = page.after;
  if (recordedDate !== null && !day(recordedDate)) return null;
  if (!["gross_funding","initial_fee","materials","labor","other_costs","project_expense_fee","refunded_principal","adjustments"].includes(category)
    || !["transaction","fee"].includes(source) || !["approved","unapproved"].includes(approval)
    || typeof id !== "string" || !id || /[\u0000-\u001f\u007f]/.test(id)
    || new TextEncoder().encode(JSON.stringify(page.after)).length > 1024) return null;
  return { ...page, after: [recordedDate, category, source, id, approval] };
}
// A checked read only, with the same staff proof boundary as accountingProjectRequest.
// Never put the proof in the iframe, any report, or an error. No alternate endpoint.
const STATEMENT_NATIVE_READ_MS=8000;
export async function accountingClientStatementHistoryRequest(
  user: StatementUser,
  value: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const page = clientStatementHistorySelection(value);
  const client = getSupabaseClient();
  const unavailable = () => new Error("Complete client statement history is unavailable.");
  if (!page || !client || signal?.aborted || !user.active()) throw unavailable();
  const controller = new AbortController();
  let stop: (reason: Error) => void = () => {};
  const retired = new Promise<never>((_, reject) => { stop = reject; });
  const cancel = (message: string) => { stop(new Error(message)); controller.abort(); };
  const onAbort = () => cancel("Statement check cancelled.");
  const timer = setTimeout(() => cancel("Statement check timed out. Select Preview to retry."), STATEMENT_NATIVE_READ_MS);
  signal?.addEventListener("abort", onAbort, { once: true });
  const assertCurrent = () => {
    if (signal?.aborted || controller.signal.aborted || !user.active()) throw unavailable();
  };
  const read = async () => {
    assertCurrent();
    const ticket = await hoursTicket(user.person);
    const call = async (proof: string) => {
      assertCurrent();
      if (!proof) return { data: null, needsVerification: true };
      const { data, error } = await client.rpc("acct_project_client_statement_history_empty_local_v4", {
        p_person: user.person, p_proof: proof, p_project_id: page.projectId,
        p_section: page.section, p_expected: page.expected, p_after: page.after,
      }).abortSignal(controller.signal);
      assertCurrent();
      if (!error) return { data, needsVerification: false };
      if (error.code === "42501" && /^Sign in (again )?with your Larsa password/.test(error.message)) {
        return { data: null, needsVerification: true };
      }
      throw unavailable();
    };
    let result = await call(ticket.proof);
    // Retry with a remembered proof only at the start, never on a pinned revision.
    if (result.needsVerification && user.keep && page.section === "manifest" && page.expected === null) {
      const refreshed = await hoursTicket(user.person, true);
      if (refreshed.proof && refreshed.proof !== ticket.proof) {
        result = await call(refreshed.proof);
        assertCurrent();
        if (!result.needsVerification && result.data) refreshed.adoptRemembered();
      }
    }
    if (result.needsVerification) throw new Error("Sign in again with your Larsa password to view client statements.");
    const response: unknown = result.data;
    if (!response || typeof response !== "object" || Array.isArray(response)) throw unavailable();
    const wire = response as Record<string, unknown>;
    if (wire.protocol !== "client-statement-history-empty-v4" || wire.projectId !== page.projectId
      || wire.section !== page.section || typeof wire.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(wire.fingerprint)
      || page.expected !== null && wire.fingerprint !== page.expected) throw unavailable();
    assertCurrent();
    return response;
  };
  try { return await Promise.race([read(), retired]); }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    controller.abort();
  }
}
export async function accountingClientStatementRequest(user: StatementUser, value: unknown, signal?: AbortSignal): Promise<unknown> {
  const selected=statementSelection(value),client=getSupabaseClient();
  if(!selected||!client||!user.active()||signal?.aborted)throw new Error("Open Accounting with your Super Admin account and choose a valid statement period.");
  let retired=false,timer:ReturnType<typeof setTimeout>|undefined;
  const current=()=>{if(retired||signal?.aborted||!user.active())throw new Error("Statement check retired. Reopen Accounting.");};
  let rejectDeadline:(reason:Error)=>void=()=>{};
  const deadline=new Promise<never>((_resolve,reject)=>{rejectDeadline=reject;
    timer=setTimeout(()=>{retired=true;reject(new Error("Statement check timed out. Select Preview to retry."));},STATEMENT_NATIVE_READ_MS);
  });
  const abort=()=>{retired=true;rejectDeadline(new Error("Statement check cancelled."));};
  signal?.addEventListener("abort",abort,{once:true});
  const read=async()=>{
  current();
  const ticket=await hoursTicket(user.person);
  current();
  const call=async(proof:string)=>{
    current();
    if(!proof)return {needsVerification:true as const,data:null};
    const {data,error}=await client.rpc("acct_project_client_statement_v3",{
      p_person:user.person,p_proof:proof,p_project_id:selected.projectId,p_from:selected.from,p_to_exclusive:selected.toExclusive,p_period:selected.period,p_detail:selected.detail,
    });
    current();
    if(!error)return {needsVerification:false as const,data};
    if(error.code==="42501"&&/^Sign in (again )?with your Larsa password/.test(error.message))return {needsVerification:true as const,data:null};
    throw new Error("Client statement unavailable. Check your access and selection.");
  };
  let result=await call(ticket.proof);
  if(result.needsVerification&&user.keep){
    current();
    const latest=await hoursTicket(user.person,true);
    current();
    if(latest.proof&&latest.proof!==ticket.proof){
      result=await call(latest.proof);
      current();
      if(!result.needsVerification&&result.data)latest.adoptRemembered();
    }
  }
  if(result.needsVerification)throw new Error("Sign in again with your Larsa password to view client statements.");
  if(!result.data)throw new Error("Statement unavailable for this project or period.");
  current();
  return result.data;
  };
  try { return await Promise.race([read(),deadline]); }
  finally { retired=true; if(timer!==undefined)clearTimeout(timer); signal?.removeEventListener("abort",abort); }
}
