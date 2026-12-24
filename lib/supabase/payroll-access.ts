import type { SupabaseClient } from "@supabase/supabase-js";

type Actor = { email: string; name: string; role: string };
type Challenge = { promise: Promise<boolean>; resolve: (granted: boolean) => void };
type Session = { actor: Actor; show: (open: boolean) => void; proof?: string; challenge?: Challenge };
let session: Session | undefined;

function normalize(email: string) {
  return email.toLowerCase().trim();
}

// One payroll context per signed-in tab. Never put the proof in the
// employee record, browser storage, a URL, or the embedded ledger.
export function bindPayroll(actor: Actor, show: Session["show"]) {
  clearPayroll();
  session = { actor, show };
  return clearPayroll;
}

export function clearPayroll() {
  finishPayrollCheck(false);
  session = undefined;
}

export function finishPayrollCheck(confirmed: boolean) {
  if (!session?.challenge) return;
  const pending = session.challenge;
  session.challenge = undefined;
  session.show(false);
  pending.resolve(confirmed && Boolean(session.proof));
}

export async function verifyPayrollCode(client: SupabaseClient | null, email: string, code: string) {
  const current = session;
  const pending = current?.challenge;
  const changed = { ok: false, error: "Reopen payroll for the current account." };
  if (!client || !current || normalize(current.actor.email) !== normalize(email)) return changed;
  try {
    const { data, error } = await client.rpc("pay_verify_access", {
      actor: current.actor, p_code: code.trim(),
    });
    if (session !== current || pending !== current.challenge) return changed;
    if (error || !data?.ok || !data.proof) {
      return { ok: false, error: String(data?.error || error?.message || "Request a new code.").replace(/^ACCT_[A-Z]+: /, "") };
    }
    current.proof = data.proof;
    return { ok: true };
  } catch {
    return { ok: false, error: "Unable to verify payroll access. Check your connection and try again." };
  }
}

export async function payrollRequest(client: SupabaseClient, name: string, args: Record<string, unknown>) {
  const current = session;
  const actor = args.actor as Actor | undefined;
  const denied = { data: null, error: { message: "Confirm your email to access payroll." } };
  if (!current || !actor?.email || normalize(current.actor.email) !== normalize(actor.email)
    || !name.startsWith("pay_") || name === "pay_verify_access") return denied;
  const send = () => client.rpc(name, { ...args, actor: { ...current.actor, pay_proof: current.proof } });
  const sentProof = current.proof;
  const first = await send();
  if (session !== current) return denied;
  // Only retry a request explicitly refused by the identity guard, before
  // any writes. A lost response must never replay a payment or approval.
  if (!first.error?.message?.startsWith("ACCT_VERIFY:")) return first;
  if (sentProof === current.proof || !current.proof) {
    if (!current.challenge) {
      current.proof = undefined;
      let resolve!: Challenge["resolve"];
      const promise = new Promise<boolean>((done) => { resolve = done; });
      current.challenge = { promise, resolve };
      current.show(true);
    }
    if (!await current.challenge.promise || session !== current) return denied;
  }
  const result = await send();
  return session === current ? result : denied;
}
