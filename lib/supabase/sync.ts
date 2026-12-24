/* Makes the app's shared localStorage mirrors company-authoritative instead of per-browser,
 * without touching any of the hundreds of call sites in app/page.tsx or the
 * engine HTML files that already read and write them. How:
 *
 *   1. On load, pull each key's row from Supabase and, if there is real data
 *      there, overwrite localStorage with it before the app renders its
 *      first screen.
 *   2. Wrap localStorage.setItem so that any write to one of these shared
 *      keys (from the parent app OR from inside an engine iframe, since
 *      iframes on the same origin share the same localStorage) also pushes
 *      to Supabase, debounced so a flurry of writes becomes one network
 *      call.
 *   3. Subscribe to Postgres changes on the same table, so a change made on
 *      a colleague's browser lands here within a second or two. The caller
 *      supplies onRemoteChange, which in app/page.tsx bumps the existing
 *      `storageTick` state the app already uses to react to storage writes,
 *      and reloads the engine iframes so they pick up the new data.
 *
 * If Supabase isn't configured (no env vars), initLarsaSync does nothing and
 * the app behaves exactly as it did before this file existed: localStorage
 * only, one browser at a time. Nothing about the app breaks either way. */
import type { SupabaseClient } from "@supabase/supabase-js";
import { getSupabaseClient, getAttendanceTransport, hasFreshSupabaseSession, supabaseConfigured } from "./client";
import { mergeStoreText, preserveLocalOrgOnBootstrap, protectOutgoing } from "./merge";
import { createPushQueue } from "./push-queue";
import { prepareStaffDelta, assembleStaffDelta } from "./staff-delta.mjs";

/* Keep the sync bootstrap tolerant of a stale cached module/older test
   harness that predates the organization-preservation helper. Production
   always provides it; the fallback simply uses the server row unchanged. */
const preserveOrgOnBootstrap = typeof preserveLocalOrgOnBootstrap === "function"
  ? preserveLocalOrgOnBootstrap
  : (remote: unknown) => remote;

/* "larsa_enterprise_v3_new_account_20260630" is the key the accounting engine
   itself reads and writes (see STORE_KEY in public/engines/accounting.html).
   The "..._v34_clean" name below was never used by that engine, so until this
   line existed every project, revenue line, material, labour entry and expense
   in the company stayed on whichever single browser typed it in — none of it
   reached Supabase, and none of it reached a second device or the Iraq office.
   The old name is kept in the list so the empty row already in the table keeps
   round-tripping harmlessly instead of resurrecting as a conflict. */
export const SYNCED_KEYS = [
  "larsaStaffV8",
  /* Performance targets, development records, and review state are company
     data too. Leaving this store browser-only made the same employee see a
     different organisation depending on which device they opened first. */
  "larsaStaffGrowthV1",
  "larsa_enterprise_v3_new_account_20260630",
  "larsa_enterprise_v3_new_account_20260630_v34_clean",
  "larsa_hr_visual_counts_v5",
] as const;
export type SyncedKey = (typeof SYNCED_KEYS)[number];
const NON_ATTENDANCE_KEYS = SYNCED_KEYS.filter((key) => key !== "larsaStaffV8");

/* ---- Server clock ------------------------------------------------------
   Attendance punches must not trust the device's clock: one phone set ten
   minutes wrong records ten-minutes-wrong shifts (and, before the CAS
   write above, also broke conflict detection for everyone). The offset
   between the server's clock and this device's is measured against
   server_now() with the round trip halved out — accurate to well under a
   second, against device clocks that are wrong by minutes. Shared through
   localStorage so the engine iframes (same origin, same storage) stamp
   punches identically without any injection plumbing. */
export const CLOCK_OFFSET_STORAGE_KEY = "larsaClockOffsetMsV1";
let clockOffsetMs: number | null = null;

/* The anonymous Supabase session is kept alive so the sign-in screen can
 * refresh the shared staff roster, but a signed-out browser must not publish
 * a late write from an embedded iframe or an old queued callback. The app
 * toggles this around the employee session; reads and realtime catch-up still
 * work while writes are paused. */
let syncWritesPaused = false;

/* The sign-in screen still needs the cached roster, but it does not need the
   high-frequency attendance/stamp revalidation or secondary-store refreshes.
   Keeping those loops active after logout lets a busy legacy iframe continue
   competing with the login UI for the renderer's main thread. */
let syncSessionActive = false;

export function setLarsaSyncWritesPaused(paused: boolean) {
  syncWritesPaused = Boolean(paused);
}

export function setLarsaSyncSessionActive(active: boolean) {
  syncSessionActive = Boolean(active);
}

function storedClockOffset(): number {
  try {
    const raw = window.localStorage.getItem(CLOCK_OFFSET_STORAGE_KEY);
    const parsed = raw === null ? NaN : parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  } catch {
    return 0;
  }
}

export function serverClockOffsetMs(): number {
  if (typeof window === "undefined") return 0;
  if (clockOffsetMs === null) clockOffsetMs = storedClockOffset();
  return clockOffsetMs;
}

export function serverNowMs(): number {
  return Date.now() + serverClockOffsetMs();
}

export function serverNowIso(): string {
  return new Date(serverNowMs()).toISOString();
}

async function sampleServerClock(supabase: SupabaseClient, persist: (key: string, value: string) => void) {
  const before = Date.now();
  const { data, error } = await supabase.rpc("server_now");
  if (error || !data) return;
  const after = Date.now();
  const serverMs = new Date(String(data)).getTime();
  if (!Number.isFinite(serverMs)) return;
  clockOffsetMs = Math.round(serverMs - (before + (after - before) / 2));
  try { persist(CLOCK_OFFSET_STORAGE_KEY, String(clockOffsetMs)); } catch { /* private mode / storage full */ }
}

type SyncOptions = {
  onRemoteChange?: (key: SyncedKey) => void;
  onStaffStorageBlocked?: (serverSnapshot: unknown) => void;
  onStaffSnapshot?: (serverSnapshot: unknown) => void;
  onStatusChange?: (status: "connecting" | "synced" | "offline") => void;
};

function readLocal(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function hasContent(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && Object.keys(value as object).length > 0);
}

/* Mobile Safari can leave a fetch or auth storage lock pending indefinitely
   after the app resumes. A failed startup must settle so the shell can offer
   recovery instead of displaying its syncing screen forever. */
function syncDeadline<T>(request: (signal: AbortSignal) => PromiseLike<T>, ms = 12000, parentSignal?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const cancel = () => {
      cleanup();
      reject(new Error("Workspace sync restarted"));
      controller.abort();
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Workspace sync timed out"));
      controller.abort();
    }, ms);
    const cleanup = () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", cancel);
    };
    if (parentSignal?.aborted) { cancel(); return; }
    parentSignal?.addEventListener("abort", cancel, { once: true });
    Promise.resolve().then(() => request(controller.signal)).then(
      (value) => { cleanup(); resolve(value); },
      (error) => { cleanup(); reject(error); },
    );
  });
}

export function initLarsaSync(options: SyncOptions = {}): () => void {
  if (typeof window === "undefined") return () => {};
  if (!supabaseConfigured()) {
    console.warn("[larsa-sync] not configured — NEXT_PUBLIC_SUPABASE_URL/ANON_KEY missing at build time. Sync is off.");
    return () => {};
  }
  const client = getSupabaseClient();
  if (!client) {
    console.warn("[larsa-sync] getSupabaseClient() returned null even though supabaseConfigured() was true. Sync is off.");
    return () => {};
  }
  console.log("[larsa-sync] starting up");
  // Re-bound to a definitely-non-null const: the functions below are
  // closures that run later, asynchronously, and TypeScript can't carry the
  // null-check above across that gap on its own.
  const supabase: SupabaseClient = client;
  const dataClient = () => typeof getAttendanceTransport === "function" ? getAttendanceTransport() || supabase : supabase;

  let cancelled = false;
  // The last JSON text this module itself wrote, per key — lets both the
  // push side and the realtime side tell "a change from elsewhere" apart
  // from "the echo of our own write" without a real diff.
  const lastKnown = new Map<string, string>();  /* The updated_at this device last saw for each key. Without it, a browser     that has been open since yesterday cannot tell that the shared copy has     moved on, and its next write silently replaces work done elsewhere. That     is how a full set of hashed passwords and contact details reverted to a     morning-old copy. */  const lastSeenAt = new Map<string, string>();
  const pushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const originalSetItem = window.localStorage.setItem.bind(window.localStorage);
  let staffStorageBlocked = false;
  function clearStaffStorageFailure() {
    if (!staffStorageBlocked) return;
    staffStorageBlocked = false;
    options.onStaffStorageBlocked?.(null);
  }

  function persistRemoteCopy(key: SyncedKey, text: string, serverSnapshot: unknown) {
    try {
      originalSetItem(key, text);
    } catch (error) {
      if (key !== "larsaStaffV8" || !(error instanceof DOMException) || error.name !== "QuotaExceededError") throw error;
      // The response reached this device. Keep the previous local copy and
      // its pending edits intact so nobody publishes a partial roster.
      staffStorageBlocked = true;
      options.onStaffStorageBlocked?.(serverSnapshot);
      return false;
    }
    if (key === "larsaStaffV8") {
      // Only the downloaded history is a baseline. The merged text can also
      // contain fresh, unsent local punches.
      options.onStaffSnapshot?.(serverSnapshot);
      clearStaffStorageFailure();
    }
    return true;
  }
  let lastReportedStatus: "connecting" | "synced" | "offline" | null = null;
  /* The one-second attendance watchdog can miss an individual REST probe on
     a busy phone or during a token refresh. Treating that one miss as a full
     offline edge made the shell launch its expensive ledger recovery on the
     next success; repeated edges could starve the renderer and leave the
     visible shift timer at its first second. */
  let attendanceProbeFailures = 0;
  const reportStatus = (status: "connecting" | "synced" | "offline") => {
    /* The attendance stamp probe intentionally runs every second. Do not make
       each healthy probe re-run the page's expensive auth warm-up and ledger
       reconciliation; only a real transition needs to notify the app. */
    if (lastReportedStatus === status) return;
    lastReportedStatus = status;
    options.onStatusChange?.(status);
  };

  /* The staff roster is large enough that downloading it just to discover
     that it is unchanged is visible on every cold start. Keep a tiny,
     device-local proof of the last server-confirmed copy so startup can
     validate only the server timestamp first. A fingerprint mismatch means
     this browser has an unsynced edit, so it always falls back to the guarded
     full pull/merge path instead of risking data loss. */
  const stampKey = (key: SyncedKey) => `larsaSyncStampV1:${key}`;
  const hashKey = (key: SyncedKey) => `larsaSyncHashV1:${key}`;
  const fingerprint = (text: string | null) => {
    const value = text || "";
    let hash = 2166136261;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return `${value.length}:${(hash >>> 0).toString(16)}`;
  };
  const rememberServerCopy = (key: SyncedKey, stamp: string | null, text: string) => {
    if (!stamp) return;
    try {
      originalSetItem(stampKey(key), stamp);
      originalSetItem(hashKey(key), fingerprint(text));
    } catch { /* private mode / storage full */ }
  };
  let ensureSessionInFlight: Promise<void> | null = null;
  async function ensureSessionOnce(signal: AbortSignal) {
    if (typeof hasFreshSupabaseSession === "function" && hasFreshSupabaseSession()) return;
    const { data, error } = await supabase.auth.getSession();
    if (signal.aborted) throw new Error("Workspace authorization timed out");
    if (error && error.name !== "AuthSessionMissingError") throw error;
    if (data.session?.expires_at && data.session.expires_at * 1000 < Date.now() + 30_000) {
      const { error } = await supabase.auth.refreshSession();
      if (error) throw error;
    } else if (!data.session) {
      const { error } = await supabase.auth.signInAnonymously();
      if (error) throw error;
    }
  }

  /* Both the shared-state and attendance revalidators can wake together.
     Keep session refresh / anonymous sign-in single-flight so concurrent
     callers cannot rotate the same refresh token or spam auth endpoints. */
  function ensureSession() {
    if (!ensureSessionInFlight) {
      ensureSessionInFlight = syncDeadline(ensureSessionOnce).finally(() => {
        ensureSessionInFlight = null;
      });
    }
    return ensureSessionInFlight;
  }

  // Existing full reads remain the compatibility and recovery path. Never
  // install or publish a partial document; assemble a complete server snapshot.
  async function pullStaffDelta(baseline: string | null, signal?: AbortSignal) {
    if (!baseline || typeof prepareStaffDelta !== "function" || !globalThis.crypto?.subtle) return null;
    try {
      const prior = await prepareStaffDelta(baseline);
      if (cancelled || signal?.aborted) return null;
      const { data, error } = await syncDeadline((requestSignal) => dataClient()
        .rpc("staff_snapshot_delta_v1", { p_tags: prior.tags }).abortSignal(requestSignal), 12_000, signal);
      if (error || cancelled || signal?.aborted) return null;
      return assembleStaffDelta(data, prior);
    } catch { return null; }
  }

  /* Publish one key through the app_state_put compare-and-swap RPC. The
     database accepts the write only if p_base_updated_at still matches the
     row's current server-side stamp; otherwise NOTHING is overwritten and
     the current row comes back for this device to merge against and retry.
     Concurrent writers therefore converge on the union of their work
     instead of the last one flattening the rest — the select-then-upsert
     this replaces had a window between the read and the write where a
     colleague's save (every 8am clock-in rush) was silently lost.

     Client clocks take no part in conflict detection any more: updated_at
     is stamped by the server's trigger and compared server-side for exact
     equality. A device with a wrong clock used to publish a stamp from the
     future and then never again notice the shared row moving — after which
     every one of its saves reverted everyone else's work. And a device
     whose bootstrap failed half-way (no lastSeenAt at all) used to treat
     that as licence to overwrite; the RPC now refuses a null base whenever
     the row exists, so "I don't know what the server holds" can never
     again mean "so replace it". */
  async function pushKeyOnce(key: SyncedKey) {
    if (cancelled || syncWritesPaused || staffStorageBlocked) return;
    const raw = localStorage.getItem(key);
    /* The copy this device and the server last agreed on — the base any
       merge below needs. */
    const base = lastKnown.get(key) ?? null;
    if (raw === base) return; // nothing new since our last push
    let outgoingText = raw ?? "";
    let mergeBase = base;
    /* What THIS push believes localStorage holds. If the person types while
       a request is in flight, their write has already queued its own push;
       overwriting their newer text with this one's result would lose it. */
    let localBaseline = raw;
    for (let attempt = 0; attempt < 5; attempt++) {
      let parsed: unknown = {};
      try { parsed = outgoingText ? JSON.parse(outgoingText) : {}; } catch { return; }
      /* Never hand the server a document that would drag anything backwards.
         The legacy engine iframes save their whole in-memory state; if such a
         stale save's base stamp happens to be current, the CAS accepts it
         VERBATIM — no merge ever runs — and everything the stale copy lacked
         is silently destroyed. protectOutgoing() re-anchors stamped records
         to the freshest server copy this device has seen, puts back any
         users/logs row the server holds that this copy lost (absence is not
         deletion), drops tombstoned resurrections, and sends the tombstone
         lists as an add-only union. The repair_008 database trigger enforces
         the same rules server-side; this keeps well-behaved clients from
         even attempting the destructive write. */
      const serverText = lastKnown.get(key);
      if (serverText) {
        try { parsed = protectOutgoing(parsed, JSON.parse(serverText)); } catch { /* raw copy stands */ }
      }
      if (cancelled || syncWritesPaused || staffStorageBlocked) return;
      const { data, error } = await supabase.rpc("app_state_put", {
        p_store_key: key,
        p_data: parsed,
        p_base_updated_at: lastSeenAt.get(key) ?? null,
      });
      if (cancelled) return;
      if (error) {
        /* One rejection is deliberate and must NOT poison this device: the
           database's Super Admin guard refuses any app write that would mint
           or alter a Super Admin. Left alone, the illegal change sits in
           localStorage forever, EVERY later push carries it, every push is
           rejected, and every edit made on this device quietly reverts on
           the next pull — which is exactly the "my changes keep undoing
           themselves" report. Heal instead: put the server's copy of the
           affected accounts back locally (stamped, so it sticks), announce
           the change, and retry the push with the rest of the edits intact. */
        if (String((error as { message?: string }).message || "").includes("ACCOUNT_GUARD")) {
          console.error("[larsa-sync] the database refused this save: Super Admin cannot be granted or altered from the app. Reverting that one change locally so other edits keep saving.");
          const { data: row } = await supabase
            .from("app_state").select("data, updated_at").eq("store_key", key).maybeSingle();
          const serverUsers = (row?.data as { users?: { id?: string; access?: string }[] } | null)?.users;
          const local = parsed as { users?: { id?: string; access?: string; touchedAt?: string }[] };
          if (row && Array.isArray(serverUsers) && Array.isArray(local?.users)) {
            const serverById = new Map(serverUsers.map((user) => [String(user?.id || ""), user]));
            local.users = local.users.map((user) => {
              const server = serverById.get(String(user?.id || ""));
              const mintsSuperAdmin = user?.access === "Super Admin" && server && server.access !== "Super Admin";
              const altersSuperAdmin = server?.access === "Super Admin" && user?.access !== "Super Admin";
              return (mintsSuperAdmin || altersSuperAdmin) ? { ...(server as object), touchedAt: serverNowIso() } : user;
            });
            outgoingText = JSON.stringify(parsed);
            lastSeenAt.set(key, String(row.updated_at));
            if (localStorage.getItem(key) === localBaseline) {
              originalSetItem(key, outgoingText);
              localBaseline = outgoingText;
              options.onRemoteChange?.(key);
            }
            continue; // retry the healed copy
          }
        }
        throw error; // schedulePush's catch: retried on next write
      }
      const row = (Array.isArray(data) ? data[0] : data) as
        { applied: boolean; current_data: unknown; current_updated_at: string } | undefined;
      if (!row) throw new Error("app_state_put returned no row");
      if (row.applied) {
        /* The server's copy of what we just wrote. It came back through the
           protective triggers (secret healing, the Super Admin guard), so
           it is allowed to differ from what we sent — the healed copy is
           the truthful one. Adopt it locally only if nobody typed here
           while the request was in flight. */
        const serverText = JSON.stringify(row.current_data ?? {});
        lastKnown.set(key, serverText);
        lastSeenAt.set(key, String(row.current_updated_at));
        rememberServerCopy(key, String(row.current_updated_at), serverText);
        if (localStorage.getItem(key) === localBaseline && serverText !== localBaseline) {
          originalSetItem(key, serverText);
          options.onRemoteChange?.(key);
        }
        return;
      }
      /* Refused: the row moved on (or this device has never seen it).
         Merge both copies against the base they share and go again from
         the server's current stamp. */
      console.warn("[larsa-sync] " + key + " changed elsewhere; merging both copies (attempt " + (attempt + 1) + ")");
      const remoteValue = row.current_data ?? {};
      const remoteText = JSON.stringify(remoteValue);
      lastSeenAt.set(key, String(row.current_updated_at));
      try {
        outgoingText = JSON.stringify(mergeStoreText(mergeBase, outgoingText, remoteValue));
      } catch {
        /* A merge that cannot be computed must not publish a half-state:
           keep the copy everyone else already has and let this device
           catch up. */
        lastKnown.set(key, remoteText);
        if (localStorage.getItem(key) === localBaseline) {
          originalSetItem(key, remoteText);
          options.onRemoteChange?.(key);
        }
        return;
      }
      mergeBase = remoteText;
      lastKnown.set(key, remoteText);
      if (localStorage.getItem(key) === localBaseline) {
        originalSetItem(key, outgoingText);
        localBaseline = outgoingText;
        options.onRemoteChange?.(key);
        // Next iteration publishes this merge from the fresh stamp.
      } else {
        /* Somebody typed here mid-flight. Their write already queued a push
           that will redo this merge against the newest local text;
           publishing our now-stale merge would only race it. */
        return;
      }
    }
    /* Five straight refusals means genuinely live contention — the next
       write or realtime arrival picks it up from the newest stamp. */
  }

  /* A caller that requests an immediate save must wait for the exact current
     write and any newer local edit made while that write was in flight. The
     old implementation returned immediately when a push was already running,
     then showed "saved and synced" even though the new value had not yet been
     sent. */
  const pushKey = createPushQueue(
    async (key: SyncedKey) => {
      if (cancelled || syncWritesPaused || staffStorageBlocked || (!bootstrapped && key === "larsaStaffV8")) {
        throw new Error("Sync is currently unavailable.");
      }
      await pushKeyOnce(key);
    },
    /* localStorage represents an absent store as null; Map#get uses undefined.
       Comparing them directly marked every unused optional store as dirty.
       pushKeyOnce then did no work (both are absent), and the queue retried in
       an endless microtask loop that froze the renderer and exhausted memory. */
    (key: SyncedKey) => !cancelled && localStorage.getItem(key) !== (lastKnown.get(key) ?? null),
  );

  function schedulePush(key: SyncedKey) {
    const existing = pushTimers.get(key);
    if (existing) clearTimeout(existing);
    pushTimers.set(key, setTimeout(() => { pushKey(key).catch(() => { /* retried on next write */ }); }, 700));
  }

  // Every write to a synced key — whichever code made it — now also queues
  // a push. Anything else passes straight through untouched.
  // Storage is an exotic object: assigning storage.setItem may store a string
  // instead of overriding the browser method. Patch the method's owner.
  const methodOwner = typeof Storage !== "undefined" ? Storage.prototype : window.localStorage;
  const previousMethod = methodOwner.setItem;
  const patchedSetItem = function(this: Storage, key: string, value: string) {
    previousMethod.call(this, key, value);
    if (!cancelled && !syncWritesPaused && this === window.localStorage && (SYNCED_KEYS as readonly string[]).includes(key)) schedulePush(key as SyncedKey);
  };
  methodOwner.setItem = patchedSetItem;

  async function bootstrap(signal: AbortSignal) {
    if (lastReportedStatus === null) reportStatus(navigator.onLine ? "connecting" : "offline");
    // Every browser that opens the app after this one already made changes
    // needs to actually see them, not just have them sitting in
    // localStorage unread — the initial render already happened, from
    // whatever was on this device before this pull finished. So every key
    // this device's copy was behind on is queued here and announced through
    // onRemoteChange once the catch-up is done, exactly as if it had just
    // arrived over the realtime channel.
    const caughtUpKeys: SyncedKey[] = [];
    try {
      await ensureSession();
      if (cancelled || signal.aborted) return false;
      /* Fire-and-forget: the offset is a refinement, never a gate. */
      /* Pull one store at a time through the same guarded merge path. The
         staff roster is the login/identity authority; secondary accounting,
         HR, and growth documents can be much larger and must never strand
         the sign-in form while a phone is on a slow connection. */
      const pullKey = async (key: SyncedKey) => {
        const baseline = localStorage.getItem(key);
        if (key === "larsaStaffV8" && baseline) {
          let cachedStamp = "";
          let cachedHash = "";
          try {
            cachedStamp = localStorage.getItem(stampKey(key)) || "";
            cachedHash = localStorage.getItem(hashKey(key)) || "";
          } catch { /* private mode / storage unavailable */ }
          /* A local edit that has not been confirmed by the server must never
             be skipped. Only a byte-for-byte copy of the last confirmed text
             may take this cheap stamp-only path. */
          if (cachedStamp && cachedHash && cachedHash === fingerprint(baseline)) {
            const stampResult = await syncDeadline((requestSignal) => dataClient()
              .from("app_state")
              .select("updated_at")
              .eq("store_key", key)
              .abortSignal(requestSignal)
              // A stamp probe is optional; if it stalls, the complete
              // authoritative snapshot below remains the recovery path.
              .maybeSingle(), 4_000, signal).catch(() => null);
            const serverStamp = stampResult?.data?.updated_at ? String(stampResult.data.updated_at) : "";
            if (stampResult && !stampResult.error && serverStamp && serverStamp === cachedStamp) {
              lastSeenAt.set(key, serverStamp);
              lastKnown.set(key, baseline);
              clearStaffStorageFailure();
              console.log(`[larsa-sync] "${key}" unchanged (stamp-only startup check)`);
              return;
            }
          }
        }
        const deltaRow = key === "larsaStaffV8" ? await pullStaffDelta(baseline, signal) : null;
        if (cancelled || signal.aborted) return;
        const { data: row, error: selectError } = deltaRow ? { data: deltaRow, error: null } : await syncDeadline((requestSignal) => dataClient()
          .from("app_state")
          .select("data, updated_at")
          .eq("store_key", key)
          .abortSignal(requestSignal)
          .maybeSingle(), key === "larsaStaffV8" ? 35_000 : undefined, signal);
        if (selectError) {
          console.error(`[larsa-sync] select failed for "${key}":`, selectError);
          throw selectError;
        }
        if (cancelled || signal.aborted) return;
        const remote = row?.data;
        if (key === "larsaStaffV8" && !Array.isArray(remote?.users)) {
          throw new Error("The server did not provide the staff directory");
        }
        const local = readLocal(key);
        if (hasContent(remote)) {
          /* Keep a locally saved organization chart when the server still has
             the older staff blob without an org object. This is the reload
             failure mode: the old bootstrap treated the server copy as
             authoritative even when the only unsynced edit was the structure
             itself, so closing the browser made departments and teams vanish.
             The helper deliberately preserves only `org`; an explicit server
             chart (even empty) remains authoritative. */
          const bootstrapRemote = key === "larsaStaffV8"
            ? preserveOrgOnBootstrap(remote, local)
            : remote;
          const text = JSON.stringify(remote);
          const before = localStorage.getItem(key);
          let nextText = bootstrapRemote === remote ? text : JSON.stringify(bootstrapRemote);
          if (before !== baseline && before) nextText = JSON.stringify(mergeStoreText(baseline, before, bootstrapRemote));
          if (nextText !== before && !persistRemoteCopy(key, nextText, remote)) {
            throw new Error("The browser storage is full");
          }
          if (key === "larsaStaffV8") clearStaffStorageFailure();
          if (row?.updated_at) lastSeenAt.set(key, String(row.updated_at));
          /* lastKnown must describe the actual server response, not the
             locally augmented bootstrap value, so the preserved chart is
             pushed back instead of being mistaken for an already-confirmed
             server snapshot. */
          lastKnown.set(key, text);
          rememberServerCopy(key, row?.updated_at ? String(row.updated_at) : null, text);
          if (nextText !== text) schedulePush(key);
          if (nextText !== before) caughtUpKeys.push(key);
          console.log(`[larsa-sync] "${key}" pulled from Supabase (${text !== before ? "changed" : "unchanged"})`);
        } else if (hasContent(local)) {
          console.log(`[larsa-sync] "${key}" empty remotely — seeding from local data`);
          await pushKey(key);
        } else {
          console.log(`[larsa-sync] "${key}" empty both locally and remotely — nothing to do`);
        }
      };
      await pullKey("larsaStaffV8");
      if (cancelled || signal.aborted) return false;
      bootstrapped = true;
      window.dispatchEvent(new Event("larsa:staff-ready"));
      reportStatus("synced");
      sampleServerClock(supabase, originalSetItem).catch(() => {});
      const criticalCaughtUp = caughtUpKeys.splice(0, caughtUpKeys.length);
      console.log("[larsa-sync] staff roster catch-up complete; login is unblocked", criticalCaughtUp);
      criticalCaughtUp.forEach((key) => options.onRemoteChange?.(key));
       /* Secondary documents can be large (accounting, HR, and growth data are
          not needed to identify a person or enable Clock In). Pulling all of
          them concurrently during the first paint created a memory spike and
          made Chromium report an unresponsive page. Let the shell and sign-in
          form settle first, then pull one document at a time during idle gaps.
          Nothing is dropped: the same guarded pull/merge path still runs, just
          after the critical staff row has settled. */
       const secondaryKeys = SYNCED_KEYS.filter((key) => key !== "larsaStaffV8");
       const runSecondaryCatchup = async () => {
         try {
           for (const key of secondaryKeys) {
             if (cancelled) return;
             await pullKey(key);
             if (cancelled) return;
             await new Promise<void>((resolve) => {
               const idle = (window as Window & {
                 requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
               }).requestIdleCallback;
               if (idle) idle(resolve, { timeout: 400 });
               else setTimeout(resolve, 80);
             });
           }
           if (cancelled) return;
           console.log("[larsa-sync] secondary store catch-up complete", caughtUpKeys);
           caughtUpKeys.forEach((key) => options.onRemoteChange?.(key));
         } catch (err) {
           console.error("[larsa-sync] secondary store catch-up deferred; retrying in background:", err);
         }
       };
       /* Start only after the staff row has settled. Each network read still
          yields before the next store, so this cannot recreate the old
          concurrent memory spike. */
       void runSecondaryCatchup();
    } catch (err) {
      if (cancelled || signal.aborted) return false;
      console.error("[larsa-sync] bootstrap failed — retrying on focus, reconnect, or polling:", err);
      reportStatus("offline");
      return false;
    }

    if (cleanupChannel) return true;
    const channel = supabase
      .channel("larsa-app-state")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "app_state" },
        (payload) => {
          const row = payload.new as { store_key?: string; data?: unknown; updated_at?: string } | null;
          if (!row?.store_key || !(SYNCED_KEYS as readonly string[]).includes(row.store_key)) return;
          /* A realtime frame is a NOTIFICATION, not a trustworthy copy of the
             row. Past the transport's message-size cap the `data` column
             arrives EMPTY while the event still fires — measured live on
             2026-09-07, when the ~900 KB staff blob crossed the cap: every
             device that received the next change event pasted `{}` over its
             good local staff store and the app rendered as if the company
             had no staff at all. Content-free data therefore means
             "something changed, contents unknown": re-fetch the
             authoritative row instead of applying the nothing we were sent. */
          if (!hasContent(row.data)
            || (row.store_key === "larsaStaffV8" && !Array.isArray((row.data as { users?: unknown })?.users))) {
            refreshFromServer("realtime payload had no data", [row.store_key as SyncedKey]);
            return;
          }
          try {
            applyRemote(row.store_key as SyncedKey, row.data, row.updated_at ? String(row.updated_at) : null);
          } catch (error) {
            console.warn("[larsa-sync] could not apply realtime update:", error);
          }
        },
      )
      .subscribe((status, err) => {
        console.log("[larsa-sync] realtime channel status:", status, err ?? "");
        /* A channel that comes back after a drop has MISSED whatever
           happened while it was down — realtime replays nothing. Re-fetch
           the authoritative rows instead of assuming silence meant
           stillness (phone sleep, network switch, websocket failure). */
        if (status === "SUBSCRIBED" && hadChannelDrop) {
          hadChannelDrop = false;
          refreshFromServer("realtime resubscribed");
        }
        if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          hadChannelDrop = true;
        }
      });

    cleanupChannel = () => { supabase.removeChannel(channel); };
    return true;
  }

  /* Apply a copy of the shared row that arrived from the server — via
     realtime OR via an explicit authoritative re-fetch. Merges any un-pushed
     local edit against the shared base exactly like the push path does. */
  function applyRemote(key: SyncedKey, remoteData: unknown, remoteUpdatedAt: string | null) {
    const text = JSON.stringify(remoteData ?? {});
    /* Never paste "nothing" over "something". Bootstrap already treats an
       empty remote row as "seed it from local data" — so an empty arrival
       here, while this device holds real content, is either a truncated
       transport payload or the wipe-class incident this sync layer exists
       to prevent. Either way the answer is a re-fetch, never a local wipe. */
    if (!hasContent(remoteData)) {
      let heldHasContent = false;
      try { heldHasContent = hasContent(JSON.parse(localStorage.getItem(key) || "null")); } catch { /* unreadable = nothing to protect */ }
      if (heldHasContent) {
        /* The truncated-transport case never reaches here (the channel
           handler re-fetches instead of applying), so an empty row that
           does arrive was read authoritatively: the server actually lost
           this blob. Do what bootstrap does with an empty remote — seed it
           back from the surviving local copy (the push path merges against
           whatever the server holds by then, so this can only ever add). */
        console.warn(`[larsa-sync] refused to apply an empty remote copy of "${key}" over real local data — restoring the server copy instead`);
        schedulePush(key);
        return;
      }
    }
    if (lastKnown.get(key) === text && localStorage.getItem(key) === text) {
      if (remoteUpdatedAt) lastSeenAt.set(key, remoteUpdatedAt);
      return; // our own write echoed back, or nothing new
    }
    /* An edit made here in the last moment may not have been pushed yet
       (writes are debounced), so this arrival is merged in rather than
       pasted over the top — the same reason pushKey merges. */
    const base = lastKnown.get(key) ?? null;
    const localText = localStorage.getItem(key);
    let nextText = text;
    if (localText && localText !== base) {
      try { nextText = JSON.stringify(mergeStoreText(base, localText, remoteData ?? {})); }
      catch { nextText = text; }
    }
    /* lastKnown tracks what the SERVER holds, not what we now hold: it is
       the base for the next merge and the echo check. Setting it to the
       merged text instead would make the push below look like a no-op and
       the merge would never leave this device. */
    if (nextText !== localText && !persistRemoteCopy(key, nextText, remoteData)) {
      bootstrapped = false;
      reportStatus("offline");
      return;
    }
    lastKnown.set(key, text);
    if (remoteUpdatedAt) {
      lastSeenAt.set(key, remoteUpdatedAt);
      rememberServerCopy(key, remoteUpdatedAt, text);
    }
    console.log(`[larsa-sync] remote state applied for "${key}"`);
    options.onRemoteChange?.(key);
    /* If the merge produced something the server has not got, publish it so
       the other devices converge instead of quietly diverging. */
    if (nextText !== text) schedulePush(key);
  }

  /* Authoritative revalidation: pull every shared row and apply whatever is
     newer than this device's copy. Runs when the app regains focus, when the
     network returns, and when the realtime channel re-subscribes after a
     drop — the moments a device is most likely to be silently stale. */
  /* A large accounting/HR row must never hold the attendance probe hostage.
     Keep the guard per store so the one-second attendance path can continue
     while an unrelated shared document is being fetched. */
  const refreshingKeys = new Set<SyncedKey>();
  /* Two round trips on purpose. The staff document is ~840 KB, so pulling it
     to discover it has not changed is most of a second on a phone for nothing
     — and that pull is exactly the window in which the app shows a stale
     screen. So ask for the STAMPS first (a few dozen bytes), and fetch `data`
     only for the keys that actually moved. In the common case — nothing
     changed — a refresh now costs one tiny query, which is what makes it
     affordable to run on a timer as well as on focus. */
  async function refreshFromServer(reason: string, requestedKeys: readonly SyncedKey[] = SYNCED_KEYS) {
    if (!syncSessionActive && (reason === "periodic revalidate" || reason === "attendance periodic revalidate")) return false;
    if (cancelled) return false;
    if (staffStorageBlocked && (reason === "startup retry" || reason === "periodic revalidate")) return false;
    if (!bootstrapped) {
      if (!bootstrapInFlight) {
        bootstrapController = new AbortController();
        bootstrapInFlight = bootstrap(bootstrapController.signal).finally(() => {
          bootstrapInFlight = null;
          bootstrapController = null;
        });
      }
      return bootstrapInFlight;
    }
    const keys = requestedKeys.filter((key): key is SyncedKey =>
      (SYNCED_KEYS as readonly string[]).includes(key),
    );
    if (!keys.length) return true;
    if (keys.some((key) => refreshingKeys.has(key))) return false;
    keys.forEach((key) => refreshingKeys.add(key));
    try {
      await ensureSession();
      const { data: stamps, error: stampError } = await syncDeadline((signal) => dataClient()
        .from("app_state")
        .select("store_key, updated_at")
        .in("store_key", keys as readonly string[])
        .abortSignal(signal));
      if (stampError || !Array.isArray(stamps)) throw stampError || new Error("Invalid sync response");
      if (keys.includes("larsaStaffV8") && !stamps.some((row) => row.store_key === "larsaStaffV8" && row.updated_at)) {
        throw new Error("The server did not provide the staff directory");
      }
      const stale = stamps
        .map((row) => ({
          key: String(row.store_key || "") as SyncedKey,
          stamp: row.updated_at ? String(row.updated_at) : null,
        }))
        .filter(({ key, stamp }) =>
          keys.includes(key)
          /* No stamp means we cannot prove it is current, so fetch it. */
          && (!stamp || lastSeenAt.get(key) !== stamp));
      if (!stale.length) {
        keys.forEach((key) => { if (localStorage.getItem(key) !== (lastKnown.get(key) ?? null)) schedulePush(key); });
        /* A successful stamp probe is enough to prove the server is reachable.
           Reconnection can find no changed rows, but the UI still needs to
           leave its conservative "checking" state so punches become usable. */
        if (keys.includes("larsaStaffV8")) {
          attendanceProbeFailures = 0;
          reportStatus("synced");
        }
        return true;
      }
      const staffChanged = stale.some(({ key }) => key === "larsaStaffV8");
      const delta = staffChanged ? await pullStaffDelta(lastKnown.get("larsaStaffV8") ?? null) : null;
      const needFull = stale.filter(({ key }) => key !== "larsaStaffV8" || !delta);
      const { data: fullRows, error } = needFull.length ? await syncDeadline((signal) => dataClient()
        .from("app_state")
        .select("store_key, data, updated_at")
        .in("store_key", needFull.map(({ key }) => key))
        .abortSignal(signal), needFull.some(({ key }) => key === "larsaStaffV8") ? 35_000 : undefined) : { data: [], error: null };
      if (error || !Array.isArray(fullRows)) throw error || new Error("Invalid sync response");
      const rows = delta ? [...fullRows, { store_key: "larsaStaffV8", ...delta }] : fullRows;
      if (cancelled) return false;
      if (stale.some(({ key }) => key === "larsaStaffV8")
        && !rows.some((row) => row.store_key === "larsaStaffV8" && Array.isArray(row.data?.users))) {
        throw new Error("The server did not provide the staff directory");
      }
      let appliedRows = 0;
      rows.forEach((row) => {
        const key = String(row.store_key || "") as SyncedKey;
        if (!keys.includes(key)) return;
        const stamp = row.updated_at ? String(row.updated_at) : null;
        const seen = lastSeenAt.get(key);
        if (stamp && (seen === stamp || (seen && Date.parse(seen) > Date.parse(stamp)))) return; // already current or a newer realtime row arrived
        applyRemote(key, row.data ?? {}, stamp);
        appliedRows += 1;
      });
      if (staffStorageBlocked) return false;
      console.log(`[larsa-sync] authoritative refresh complete (${reason}), keys:`, stale.map(({ key }) => key));
      /* Reachability is independent of whether another device changed a row. */
      if (keys.includes("larsaStaffV8")) {
        attendanceProbeFailures = 0;
        reportStatus("synced");
      }
      return true;
    } catch {
      if (keys.includes("larsaStaffV8")) {
        const attendanceProbe = reason === "attendance periodic revalidate";
        attendanceProbeFailures = attendanceProbe ? attendanceProbeFailures + 1 : 0;
        /* One missed one-second probe is not an offline transition. Keep the
           last authoritative screen and let the next probe settle it. */
        if (!attendanceProbe || attendanceProbeFailures >= 3) reportStatus("offline");
      }
      /* Offline or mid-reconnect: the next trigger tries again. */
      return false;
    } finally {
      keys.forEach((key) => refreshingKeys.delete(key));
    }
  }

  let cleanupChannel: (() => void) | null = null;
  let hadChannelDrop = false;
  let bootstrapped = false;
  let bootstrapInFlight: Promise<boolean> | null = null;
  let bootstrapController: AbortController | null = null;
  void refreshFromServer("startup");
  /* Clock skew drifts (and phones change it); re-measure every ten minutes. */
  const clockTimer = setInterval(() => { sampleServerClock(supabase, originalSetItem).catch(() => {}); }, 10 * 60 * 1000);
  /* Focus and reconnect are EDGES, and a browser left open all day may never
     produce one: a websocket can die without ever reporting CHANNEL_ERROR,
     TIMED_OUT or CLOSED, and then realtime goes quiet in a way that is
     indistinguishable from nothing having happened. That is how a screen sits
     on yesterday's status all day. A visible tab therefore re-checks on a
     timer as well — cheap, because the stamp probe above finds nothing to
     fetch when nothing changed. Hidden tabs skip it: they refresh on the
     visibilitychange that brings them back. */
  /* Realtime remains the primary path. These visible-tab stamp probes are the
     safety net for phones/browsers whose websocket is delayed or unavailable.
     The general probe only selects store_key + updated_at (never the ~840 KB
     staff blob when nothing changed), while the attendance-only probe runs
     every five seconds. Realtime remains the fast path; this fallback is
     deliberately slower so it cannot compete with a punch for the browser's
     main thread or the database connection. */
  const revalidateTimer = setInterval(() => {
    if (!document.hidden) refreshFromServer("periodic revalidate", NON_ATTENDANCE_KEYS);
  }, 15_000);
  const attendanceRevalidateTimer = setInterval(() => {
    if (!document.hidden) {
      void refreshFromServer(bootstrapped ? "attendance periodic revalidate" : "startup retry", ["larsaStaffV8"]);
    }
  }, 5_000);

  /* The app must revalidate its real state the moment it is looked at again
     or reconnected — nobody should ever need a refresh (hard or otherwise)
     to see the truth. */
  const onVisible = () => {
    if (document.hidden) return;
    void refreshFromServer("app focused", ["larsaStaffV8"])
      .then(() => refreshFromServer("app focused (other stores)", NON_ATTENDANCE_KEYS));
  };
  const onOnline = () => {
    void refreshFromServer("network back", ["larsaStaffV8"])
      .then(() => refreshFromServer("network back (other stores)", NON_ATTENDANCE_KEYS));
  };
  const onOffline = () => reportStatus("offline");
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", onOffline);
  window.addEventListener("focus", onVisible);
  window.addEventListener("pageshow", onVisible);
  /* Writes made by the engine iframes land in the same localStorage but do
     NOT pass through this window's patched setItem — same origin, different
     window object. They fire a `storage` event here instead, so that event
     queues the push that keeps engine edits from sitting on one device
     until the parent app happened to save something itself. */
  const onStorageWrite = (event: StorageEvent) => {
    if (!event.key || event.newValue === null || !(SYNCED_KEYS as readonly string[]).includes(event.key)) return;
    schedulePush(event.key as SyncedKey);
  };
  window.addEventListener("storage", onStorageWrite);
  /* Immediate-push hook for punch-critical writes: a clock event must not
     even wait out the write debounce. */
  pushNowHook = async (key: SyncedKey) => {
    const existing = pushTimers.get(key);
    if (existing) clearTimeout(existing);
    pushTimers.delete(key);
    await pushKey(key);
  };
  /* Login only needs the staff/identity row. Pulling every large secondary
     document (accounting, HR, growth) in the same turn made Chromium allocate
     several megabytes while the sign-in shell was still painting; on weaker
     machines that produced the native "page isn't responding" dialog. The
     normal focus/idle catch-up still refreshes the secondary stores immediately
     after the staff row is current, so this narrows the critical path without
     dropping any data. */
  refreshNowHook = () => { void refreshFromServer("login or explicit revalidation", ["larsaStaffV8"]); };
  let retryInFlight: Promise<boolean> | null = null;
  retryStartupHook = () => {
    if (retryInFlight) return retryInFlight;
    bootstrapController?.abort();
    retryInFlight = (async () => {
      await bootstrapInFlight;
      return refreshFromServer("manual startup retry", ["larsaStaffV8"]);
    })().finally(() => { retryInFlight = null; });
    return retryInFlight;
  };
  manualRefreshHook = async (keys) => {
    // The one-second attendance probe may already own a key. Wait for it to
    // finish so a deliberate refresh never silently loses the race.
    const deadline = Date.now() + 5000;
    while (keys.some((key) => refreshingKeys.has(key))) {
      if (cancelled || Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    return refreshFromServer("manual refresh", keys);
  };

  return () => {
    cancelled = true;
    bootstrapController?.abort();
    if (methodOwner.setItem === patchedSetItem) methodOwner.setItem = previousMethod;
    pushTimers.forEach((timer) => clearTimeout(timer));
    clearInterval(clockTimer);
    clearInterval(revalidateTimer);
    clearInterval(attendanceRevalidateTimer);
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("offline", onOffline);
    window.removeEventListener("focus", onVisible);
    window.removeEventListener("pageshow", onVisible);
    window.removeEventListener("storage", onStorageWrite);
    pushNowHook = null;
    refreshNowHook = null;
    retryStartupHook = null;
    manualRefreshHook = null;
    cleanupChannel?.();
  };
}

/* Push a synced key RIGHT NOW, skipping the write debounce. Used by clock
   punches so persistence starts the instant the button is pressed; the
   localStorage write has already made the UI state correct either way. */
let pushNowHook: ((key: SyncedKey) => Promise<void>) | null = null;
let refreshNowHook: (() => void) | null = null;
let retryStartupHook: (() => Promise<boolean>) | null = null;
let manualRefreshHook: ((keys: readonly SyncedKey[]) => Promise<boolean>) | null = null;
export function refreshSharedStateNow() { refreshNowHook?.(); }
export async function retryWorkspaceSyncNow() { return (await retryStartupHook?.()) ?? null; }
export async function refreshCurrentViewNow(keys: readonly SyncedKey[]): Promise<boolean> {
  return manualRefreshHook ? manualRefreshHook(keys) : !supabaseConfigured();
}
export async function pushSyncedKeyNow(key: SyncedKey): Promise<boolean> {
  if (!pushNowHook) return false;
  try {
    await pushNowHook(key);
    return true;
  } catch {
    // The local edit remains available to the sync queue for a later retry.
    return false;
  }
}
