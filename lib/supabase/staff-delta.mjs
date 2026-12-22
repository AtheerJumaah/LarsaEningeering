// Transfer only the changed pieces of a staff document. The database hashes
// its JSONB chunks and the browser hashes its local candidates. An omitted
// chunk is accepted only when the server explicitly confirms its SHA-256.
// The complete reconstructed object then uses the existing sync/CAS logic.
const CHUNK = 128;
const owns = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const encoder = new TextEncoder();
const record = (o) => o !== null && typeof o === "object" && !Array.isArray(o);
const hex = (bytes) => Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, "0")).join("");
// JSONB renders object keys in byte-length then byte order, with a space
// after each delimiter. A formatting difference only causes a cache miss.
const keyBytes = new Map();
const bytesOf = (key) => {
  let bytes = keyBytes.get(key);
  if (!bytes) { bytes = encoder.encode(key); if (keyBytes.size < 512) keyBytes.set(key, bytes); }
  return bytes;
};
function pgOrder(a, b) {
  const aa = bytesOf(a), bb = bytesOf(b);
  if (aa.length !== bb.length) return aa.length - bb.length;
  for (let i = 0; i < aa.length; i++) if (aa[i] !== bb[i]) return aa[i] - bb[i];
  return 0;
}
export function canonicalJsonb(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJsonb).join(", ") + "]";
  if (record(value)) return "{" + Object.keys(value).sort(pgOrder).map(k => JSON.stringify(k) + ": " + canonicalJsonb(value[k])).join(", ") + "}";
  return JSON.stringify(value);
}
export function splitStaffSnapshot(data) {
  const parts = Object.create(null);
  if (!record(data)) return parts;
  for (const [key, value] of Object.entries(data)) {
    if (["logs", "history"].includes(key) && Array.isArray(value)) {
      for (let i = 0; i < Math.max(value.length, 1); i += CHUNK) parts["a:" + key + ":" + Math.floor(i / CHUNK)] = value.slice(i, i + CHUNK);
    } else parts["f:" + key] = value;
  }
  return parts;
}
export async function prepareStaffDelta(text) {
  const parts = splitStaffSnapshot(JSON.parse(text));
  const tags = Object.create(null);
  await Promise.all(Object.entries(parts).map(async ([key, value]) => {
    tags[key] = hex(await crypto.subtle.digest("SHA-256", encoder.encode(canonicalJsonb(value))));
  }));
  return { parts, tags };
}
export function assembleStaffDelta(response, baseline) {
  if (!record(response) || typeof response.updated_at !== "string" || !Array.isArray(response.keys) || !record(response.tags) || !record(response.parts)) throw new Error("Invalid staff snapshot");
  const pieces = Object.create(null);
  for (const [key, tag] of Object.entries(response.tags)) {
    if (owns(response.parts, key)) pieces[key] = response.parts[key];
    else if (owns(baseline.parts, key) && baseline.tags[key] === tag) pieces[key] = baseline.parts[key];
    else throw new Error("Missing staff snapshot piece");
  }
  const data = Object.create(null);
  let used = 0;
  for (const key of response.keys) {
    if (typeof key !== "string" || owns(data, key)) throw new Error("Duplicate staff snapshot field");
    if (owns(pieces, "f:" + key)) { data[key] = pieces["f:" + key]; used++; continue; }
    if (!["logs", "history"].includes(key)) throw new Error("Missing staff snapshot field");
    const chunks = [];
    for (let i = 0; owns(pieces, "a:" + key + ":" + i); i++) {
      const part = pieces["a:" + key + ":" + i];
      if (!Array.isArray(part) || (i > 0 && chunks[i - 1].length !== CHUNK) || part.length > CHUNK) throw new Error("Invalid staff snapshot chunk");
      chunks.push(part); used++;
    }
    if (!chunks.length) throw new Error("Missing staff snapshot array");
    data[key] = chunks.flat();
  }
  if (used !== Object.keys(pieces).length || !Array.isArray(data.users)) throw new Error("Incomplete staff snapshot");
  return { data, updated_at: response.updated_at };
}

