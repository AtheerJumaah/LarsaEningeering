"use client";

/* The shared Supabase browser client is created only when both env vars are set.
 * Every other file in this folder imports getSupabaseClient() instead of
 * calling createClient() directly, so "Supabase isn't configured" stays a
 * single, well-defined state (null) instead of a scattered set of checks. */
import { createClient, SupabaseClient, type Session } from "@supabase/supabase-js";

let cached: SupabaseClient | null | undefined;
let currentSession: Session | null = null;
let transport: SupabaseClient | undefined;

// A stalled token request can hold the SDK session lock across every
// workspace retry. Cancel the transport so the SDK can release that lock.
const fetchWithAuthDeadline: typeof fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!new URL(url).pathname.startsWith("/auth/v1/")) return fetch(input, init);
  const controller = new AbortController();
  const upstream = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const abort = () => controller.abort();
  if (upstream?.aborted) abort();
  else upstream?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, 10_000);
  try {
    // Auth responses are small. Keep the deadline active until their body is
    // present, because the connection can stall after sending the headers.
    const response = await fetch(input, { ...init, signal: controller.signal });
    const body = response.body ? await response.arrayBuffer() : null;
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  } finally {
    clearTimeout(timer);
    upstream?.removeEventListener("abort", abort);
  }
};

export function getSupabaseClient(): SupabaseClient | null {
  if (cached !== undefined) return cached;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  cached = url && anonKey ? createClient(url, anonKey, { global: { fetch: fetchWithAuthDeadline } }) : null;
  // Capture the genuine SDK session; never read or decode its private storage.
  cached?.auth.onAuthStateChange((_event, session) => { currentSession = session; });
  return cached;
}

// A valid session token is already known after sync. A separate transport
// uses that exact token and never acquires the SDK refresh/storage lock; it
// never downgrades a punch to anonymous access. The normal client remains
// the fallback while the token is missing or nearing expiry.
export function hasFreshSupabaseSession(): boolean {
  return Boolean(currentSession?.access_token && (currentSession.expires_at || 0) * 1000 >= Date.now() + 30_000);
}

export function getAttendanceTransport(): SupabaseClient | null {
  const auth = getSupabaseClient();
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!auth || !url || !key || !currentSession?.access_token || (currentSession.expires_at || 0) * 1000 < Date.now() + 30_000) return auth;
  transport ??= createClient(url, key, { accessToken: async () => {
    if (!currentSession?.access_token || (currentSession.expires_at || 0) * 1000 < Date.now() + 5_000) throw new Error("Attendance session changed");
    return currentSession.access_token;
  } });
  return transport;
}

// This read-only pre-login check must still work when a token refresh in
// another tab is blocking the shared SDK session. Use the same public project
// key as a fresh sign-in. Never create a second persisted session.
let statusClient: SupabaseClient | undefined;
export async function readSignInStatus(body: Record<string, unknown>, signal: AbortSignal) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (signal.aborted || !url || !key || body.op !== "status") return null;
  statusClient ??= createClient(url, key, { accessToken: async () => null });
  return statusClient.functions.invoke("auth-policy", { body, signal });
}

export function supabaseConfigured(): boolean {
  return Boolean(
    process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  );
}
