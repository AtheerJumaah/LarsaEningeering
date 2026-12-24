// Deploy with verify_jwt enabled. Staff sign-in runs under a browser's
// existing Supabase session. Neither the staff ID nor a browser UID alone
// proves the employee's identity. Both RPCs are service-role only.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } },
);
const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "no-store",
  "Content-Type": "application/json; charset=utf-8",
};
const utf8 = new TextEncoder();
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
const sha = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(s)));

function equalBytes(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

function decodeBase64(value: string) {
  const binary = atob(value);
  if (btoa(binary) !== value) throw new Error("Invalid encoding");
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

async function matchesPassword(password: string, verifier: unknown): Promise<boolean> {
  if (typeof verifier !== "string" || !password.trim() || !verifier.trim()) return false;
  if (!verifier.startsWith("pbkdf2$")) {
    // Support the old plain staff password field only. Never interpret
    // a malformed hash or an unsupported encoded verifier as plain text.
    const plain = verifier.trim();
    if (/^(?:\$|\{|\[|pbkdf2|argon2|scrypt|bcrypt|sha\d*[:$]|[a-z0-9_-]+\$[^$]*\$)/i.test(plain)
        || /^(?:[a-f0-9]{32}|[a-f0-9]{40}|[a-f0-9]{64}|[a-f0-9]{128})$/i.test(plain)) return false;
    return equalBytes(await sha(password.trim()), await sha(plain));
  }
  // Same PBKDF2-SHA256, 16-byte salt and 32-byte key as lib/password.ts.
  // Only accept the staff password format. The PIN format has a different cost.
  const parts = verifier.split("$");
  if (parts.length !== 4 || parts[1] !== "210000" || parts[2].length !== 24 || parts[3].length !== 44) return false;
  try {
    const salt = decodeBase64(parts[2]);
    const expected = decodeBase64(parts[3]);
    if (salt.length !== 16 || expected.length !== 32) return false;
    const key = await crypto.subtle.importKey("raw", utf8.encode(password), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", iterations: 210000, salt }, key, 256);
    return equalBytes(new Uint8Array(bits), expected);
  } catch {
    return false;
  }
}

function reply(proof?: string) {
  return new Response(JSON.stringify(proof ? { ok: true, proof } : { ok: false }), { headers });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST" || !/^application\/json(?:\s*;|$)/i.test(req.headers.get("content-type") || "")) return reply();
  try {
    const token = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") || "")?.[1];
    if (!token) return reply();
    const body = await req.json();
    const { person, password } = body;
    if (typeof person !== "string" || !person.trim() || person.length > 256 ||
        typeof password !== "string" || !password.trim() || password.length > 4096 ||
        Object.keys(body).some(k => k !== "person" && k !== "password")) return reply();

    // Authenticate this exact token with Supabase Auth before reading its
    // session_id. Never accept an actor, session or email from request JSON.
    const { data: { user }, error } = await db.auth.getUser(token);
    if (error || !user || !uuid.test(user.id)) return reply();
    const parts = token.split(".");
    if (parts.length !== 3) return reply();
    const encoded = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const claims = JSON.parse(new TextDecoder().decode(decodeBase64(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, "="))));
    if (claims.sub !== user.id || claims.role !== "authenticated" ||
        typeof claims.session_id !== "string" || !uuid.test(claims.session_id)) return reply();

    const context = { p_browser: user.id, p_person: person, p_session: claims.session_id };
    const start = await db.rpc("hours_login_start", context);
    if (start.error || !start.data || typeof start.data.email !== "string") return reply();
    const email = start.data.email.trim().toLowerCase();
    if (!email || (user.email && (!user.email_confirmed_at || user.email.trim().toLowerCase() !== email))) return reply();
    const verifier = start.data.verifier;
    if (!await matchesPassword(password, verifier)) return reply();

    const ticket = hex(crypto.getRandomValues(new Uint8Array(32)));
    const finish = await db.rpc("hours_login_finish", {
      ...context,
      p_verifier: verifier,
      p_digest: hex(await sha(ticket)),
    });
    return !finish.error && finish.data === true ? reply(ticket) : reply();
  } catch {
    // Never log request bodies, credentials, proofs or database responses.
    return reply();
  }
});
