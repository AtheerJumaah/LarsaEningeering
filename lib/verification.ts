"use client";

/* Periodic security verification: the client half.
 *
 * The policy and the timestamps live in Supabase, not here, and not in the
 * larsaStaffV8 blob. Two reasons. A value that decides access must not be
 * writable by the browser it is deciding about; and the blob is replaced
 * wholesale by whichever client writes last, so anything kept in it can be
 * reverted by a stale tab -- which is exactly why verification kept being
 * demanded on every sign-in.
 *
 * This module only ever ASKS. It cannot record a verification. The only thing
 * that can move the clock is the auth-code function, once it has genuinely
 * accepted an emailed code.
 *
 * Honest limitation: this app has no server session, so the gate runs in the
 * browser. It stops an expired interval carrying on in an open tab, which is
 * the realistic case. It is not proof against somebody editing their own
 * client, and it should not be described as if it were.
 */

import { getSupabaseClient, readSignInStatus, supabaseConfigured } from "./supabase/client";
import { publishReportingWeekStart } from "./reporting-week.mjs";

export type VerificationPolicy = {
  enabled: boolean;
  engineer_hours: number | null;
  privileged_hours: number | null;
  force_relogin: boolean; self_signup_enabled: boolean; signup_requires_approval: boolean; initial_verification_required: boolean;
  /* PIN sign-in re-verification: the emailed-code check on the first PIN
     sign-in and again every pin_hours (weekly by default). Managed in
     Platform Settings exactly like the email intervals above. */
  pin_verification_required: boolean;
  pin_hours: number;
  /* The unit the interval numbers are counted in — hours, calendar days, or
     business days (Iraqi working week, Sun–Thu). Set in Platform Settings. */
  interval_unit?: "hours" | "days" | "business_days";
  week_start_day: number;
  attendance_approval?: {
    add_hours_requires_approval: boolean;
    trim_hours_requires_approval: boolean;
    long_hours_requires_approval: boolean;
  };
};

export type VerificationStatus = {
  required: boolean;
  exempt: boolean;
  hours: number | null;
  expiresInHours: number;
  lastVerifiedAt: string | null;
  policy: VerificationPolicy;
};

export const DEFAULT_POLICY: VerificationPolicy = {
  enabled: true,
  engineer_hours: 72,
  privileged_hours: 24,
  force_relogin: true, self_signup_enabled: true, signup_requires_approval: false, initial_verification_required: true,
  pin_verification_required: true, pin_hours: 168,
  week_start_day: 6,
  attendance_approval: { add_hours_requires_approval: false, trim_hours_requires_approval: false, long_hours_requires_approval: false },
};

let cachedPolicy: VerificationPolicy | null = null;
let cachedPolicyAt = 0;
export function publishPolicy(policy: VerificationPolicy): void {
  cachedPolicy = policy;
  cachedPolicyAt = Date.now();
}

async function call(body: Record<string, unknown>, deadline?: number, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
  if (!supabaseConfigured() || signal?.aborted) return null;
  const client = getSupabaseClient();
  if (!client) return null;
  // Give a slow service time to answer, but bound both attempts together.
  const timeout = body.op === "status" ? 15_000 : 4_500;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, deadline ?? timeout);
  let retry: ReturnType<typeof setTimeout> | undefined;
  try {
    // Race as well as abort. A stalled SDK session lookup can block before
    // the network request starts, when fetch has no signal to observe yet.
    const stopped = new Promise<null>((resolve) => {
      controller.signal.addEventListener("abort", () => resolve(null), { once: true });
    });
    const primary = body.op === "status"
      ? readSignInStatus(body, controller.signal)
      : client.functions.invoke("auth-policy", { body, signal: controller.signal });
    if (body.op !== "status") {
      const result = await Promise.race([primary, stopped]);
      return result && !result.error ? result.data : null;
    }

    // Only repeat the read-only status lookup. A healthy first response cancels
    // the timer. When either path stalls, the other can still finish. Never
    // retry a denial or convert a missing policy decision into permission.
    type Reply = Record<string, unknown> | null;
    const request = new Promise<Reply>((resolve) => {
      let started = false;
      let failures = 0;
      const unavailable = () => {
        if (++failures === 2) resolve(null);
        else launchBackup();
      };
      const settle = (result: Awaited<typeof primary> | null) => {
        if (controller.signal.aborted) return;
        if (!result || result.error) {
          const status = result?.error?.context?.status;
          if (status && status < 500 && status !== 408) resolve(null);
          else unavailable();
          return;
        }
        resolve(result.data ?? null);
      };
      function launchBackup() {
        if (started || controller.signal.aborted) return;
        started = true;
        void client!.functions.invoke("auth-policy", { body, signal: controller.signal }).then(settle, unavailable);
      }
      retry = setTimeout(launchBackup, 1_600);
      void primary.then(settle, unavailable);
    });
    return await Promise.race([request, stopped]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    if (retry !== undefined) clearTimeout(retry);
    controller.abort();
    signal?.removeEventListener("abort", cancel);
  }
}

export async function loadPolicy(): Promise<VerificationPolicy> {
  const data = await call({ op: "policy" });
  const policy = data && data.ok ? (data.policy as VerificationPolicy) : null;
  if (policy) publishReportingWeekStart(policy.week_start_day);
  if (policy) publishPolicy(policy);
  return policy || DEFAULT_POLICY;
}

/** Added hours use the saved workspace policy at submission time. */
export async function attendanceApprovalPolicy({ fresh = false } = {}): Promise<VerificationPolicy["attendance_approval"] | null> {
  if (!fresh && cachedPolicy && Date.now() - cachedPolicyAt < 30_000) return cachedPolicy.attendance_approval || DEFAULT_POLICY.attendance_approval;
  const data = await call({ op: "policy" }, fresh ? 30_000 : undefined);
  if (!data?.ok || !data.policy) return null;
  publishPolicy(data.policy as VerificationPolicy);
  return (data.policy as VerificationPolicy).attendance_approval || DEFAULT_POLICY.attendance_approval;
}

export async function savePolicy(policy: VerificationPolicy, updatedBy: string): Promise<boolean> {
  const data = await call({ op: "save", policy, updatedBy });
  return Boolean(data && data.ok);
}

/* One authoritative decision for manual, restored, and active sessions. */
export async function checkVerification(user: {
  id: string;
  email?: string;
  access?: string;
  role?: string;
}, method: "email" | "pin" = "email", signal?: AbortSignal): Promise<VerificationStatus | null> {
  /* The email travels with the check: verification stamps are keyed to the
     normalized email (the permanent business identity), so an account that
     was recreated under a new uid keeps its verification clock instead of
     being challenged on every sign-in — the incident's most-reported bug. */
  const data = await call({ op: "status", method, userId: user.id, email: String(user.email || "").trim().toLowerCase(), access: user.access || "", role: user.role || "" }, undefined, signal);
  if (signal?.aborted || data?.ok !== true || typeof data.required !== "boolean") return null;
  const policy = data.policy as VerificationPolicy | undefined;
  if (!policy || typeof policy.enabled !== "boolean") return null;
  // Never infer a code request from client defaults or an inconsistent reply.
  if (data.required && (!policy.enabled || data.exempt === true ||
      (method === "pin" && policy.pin_verification_required !== true))) return null;
  publishPolicy(policy);
  publishReportingWeekStart(policy.week_start_day);
  return {
    required: Boolean(data.required),
    exempt: Boolean(data.exempt),
    hours: (data.hours as number | null) ?? null,
    expiresInHours: Number(data.expiresInHours || 0),
    lastVerifiedAt: (data.lastVerifiedAt as string | null) ?? null,
    policy,
  };
}

export function describeInterval(hours: number | null): string {
  if (!hours) return "off";
  if (hours % 24 === 0) {
    const days = hours / 24;
    return days === 1 ? "every day" : "every " + days + " days";
  }
  return "every " + hours + " hours";
}
