"use client";

/* Device history for the account screen. The server decides when email
 * verification is due using the saved Platform Settings and verified address.
 */

const DEVICE_KEY = "larsaDeviceId";

export type TrustedDevice = {
  id: string;
  label: string;
  firstSeen: string;
  lastSeen: string;
  /* When this device last passed an email code. */
  lastVerified: string;
  /* Kept for records created by older releases. */
  lastAccountingVerified?: string;
};

function randomId(): string {
  try {
    if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  } catch {
    // Falls through to the manual path below.
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  let out = "";
  bytes.forEach((byte) => { out += byte.toString(16).padStart(2, "0"); });
  return out;
}

/* Stable for as long as the browser keeps its storage. */
export function getDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_KEY);
    if (existing) return existing;
    const fresh = randomId();
    localStorage.setItem(DEVICE_KEY, fresh);
    return fresh;
  } catch {
    // Storage blocked: every sign-in then looks like a new device, which means
    // an email check every time rather than a silent bypass.
    return randomId();
  }
}

/* A name a person will recognise in a list of their own devices. Deliberately
   coarse -- the point is "is this the laptop or the phone", not fingerprinting
   the exact build. */
export function describeDevice(): string {
  const agent = typeof navigator === "undefined" ? "" : String(navigator.userAgent || "");
  const has = (needle: string) => agent.toLowerCase().indexOf(needle.toLowerCase()) >= 0;

  let browser = "Browser";
  if (has("Edg/")) browser = "Edge";
  else if (has("OPR/") || has("Opera")) browser = "Opera";
  else if (has("Firefox")) browser = "Firefox";
  else if (has("Chrome")) browser = "Chrome";
  else if (has("Safari")) browser = "Safari";

  let platform = "device";
  if (has("iPhone")) platform = "iPhone";
  else if (has("iPad")) platform = "iPad";
  else if (has("Android")) platform = "Android";
  else if (has("Windows")) platform = "Windows";
  else if (has("Mac OS") || has("Macintosh")) platform = "Mac";
  else if (has("Linux")) platform = "Linux";

  return browser + " on " + platform;
}

function daysSince(iso: string | undefined): number {
  if (!iso) return Number.POSITIVE_INFINITY;
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return Number.POSITIVE_INFINITY;
  return (Date.now() - then) / 86400000;
}

/* Returns the updated list rather than writing it, so the caller can fold it
   into whatever save it is already doing instead of racing with one. */
export function withDeviceRecorded(
  existing: TrustedDevice[] | undefined,
  deviceId: string,
  label: string,
  mark: { verified?: boolean },
): TrustedDevice[] {
  const now = new Date().toISOString();
  const list = Array.isArray(existing) ? existing.slice() : [];
  const index = list.findIndex((row) => row.id === deviceId);

  if (index < 0) {
    list.push({
      id: deviceId,
      label,
      firstSeen: now,
      lastSeen: now,
      lastVerified: mark.verified ? now : "",
    });
    return list;
  }

  // A familiar device with the same label was already seen today. Do
  // not rewrite several megabytes just to update this display-only stamp.
  if (!mark.verified && list[index].label === label && daysSince(list[index].lastSeen) >= 0 && daysSince(list[index].lastSeen) < 1) return existing!;
  list[index] = {
    ...list[index],
    label,
    lastSeen: now,
    ...(mark.verified ? { lastVerified: now } : {}),
  };
  return list;
}

export function withDeviceRemoved(existing: TrustedDevice[] | undefined, deviceId: string): TrustedDevice[] {
  const list = Array.isArray(existing) ? existing : [];
  return list.filter((row) => row.id !== deviceId);
}

/* "3 days ago", for the device list. */
export function describeWhen(iso: string | undefined): string {
  if (!iso) return "never";
  const days = daysSince(iso);
  if (!Number.isFinite(days)) return "never";
  if (days < 1) return "today";
  if (days < 2) return "yesterday";
  if (days < 30) return Math.floor(days) + " days ago";
  if (days < 60) return "last month";
  return Math.floor(days / 30) + " months ago";
}
