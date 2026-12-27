import { getSupabaseClient } from "./supabase/client";
import { hoursTicket, startHoursSession } from "./hoursSession";

// Only a read-only check can refresh staff verification. Never replay a write.
export async function accountingProjectRequest(
  user: { person: string; keep: boolean; active: () => boolean },
  action: string, projectId: string, version: string, password?: string,
) {
  const client = getSupabaseClient();
  if (!client || !user.active() || !["access", "archive", "restore", "delete"].includes(action)) {
    throw new Error("Open Accounting with your Super Admin account.");
  }
  const checking = action === "access";
  if (password !== undefined) {
    if (!checking || !password.trim()) throw new Error("Use Verify to confirm access first.");
    const verified = await startHoursSession(user.person, password, user.keep);
    if (!user.active()) throw new Error("Your account changed. Reopen Accounting.");
    if (!verified) return { needsVerification: true, failed: true };
  }
  const ticket = await hoursTicket(user.person);
  const call = async (proof: string) => {
    if (!user.active()) throw new Error("Your account changed. Reopen Accounting.");
    if (!proof) return { needsVerification: true };
    const { data, error } = await client.rpc("acct_manage_workspace_project", {
      p_person: user.person, p_proof: proof, p_action: action, p_project_id: projectId, p_version: version,
    });
    if (!user.active()) throw new Error("Your account changed. Reopen Accounting.");
    if (!error) return data;
    if (error.code === "42501" && /^Sign in (again )?with your Larsa password/.test(error.message)) {
      return { needsVerification: true };
    }
    throw new Error(error.message);
  };
  let result = await call(ticket.proof);
  if (checking && result?.needsVerification && user.keep && password === undefined) {
    const latest = await hoursTicket(user.person, true);
    if (latest.proof && latest.proof !== ticket.proof) {
      result = await call(latest.proof);
      if (result?.ok) latest.adoptRemembered();
    }
  }
  if (password !== undefined && result?.needsVerification) {
    throw new Error("Staff verification is still required. Check your account verification in Larsa Control.");
  }
  return result;
}
