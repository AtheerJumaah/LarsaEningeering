import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("../public/engines/workspace-storage-v1.js", import.meta.url), "utf8");
const key = "larsaStaffV8";

function openWorkspace(shared, limit) {
  class Storage {
    constructor(entries = new Map()) { this.entries = entries; }
    getItem(key) { return this.entries.get(key) ?? null; }
    setItem(key, value) {
      const otherSize = [...this.entries].reduce((size, [name, text]) => name === key ? size : size + name.length + text.length, 0);
      if (2 * (otherSize + key.length + value.length) > limit) {
        throw new DOMException("Browser storage quota reached", "QuotaExceededError");
      }
      this.entries.set(key, value);
    }
  }
  const localStorage = new Storage(shared);
  const sessionStorage = new Storage();
  const env = { Storage, localStorage, TextEncoder, TextDecoder, atob, btoa, DOMException };
  env.window = env;
  runInNewContext(script, env);
  return { localStorage, sessionStorage };
}

test("a full-sized staff workspace fits the browser quota and remains readable across app frames", () => {
  const shared = new Map([["accounting-cache", "a".repeat(900_000)]]);
  const { localStorage } = openWorkspace(shared, 5 * 1024 * 1024);
  const logs = "سجل الدوام 🕒 ".repeat(230_000);
  const initial = JSON.stringify({ logs, users: [{ id: "staff" }], history: ["مراجعة"] });
  assert.ok(initial.length > 3_000_000);
  localStorage.setItem(key, initial);
  assert.match(shared.get(key), /^larsa-deflate-v1:/);
  assert.ok(shared.get(key).length < 60_000);
  const reopened = openWorkspace(shared, 5 * 1024 * 1024).localStorage;
  assert.equal(reopened.getItem(key), initial);
  const updated = JSON.stringify({ logs, users: [{ id: "staff" }], history: ["مراجعة", "Clock Out"] });
  reopened.setItem(key, updated);
  assert.equal(localStorage.getItem(key), updated);
  assert.equal(shared.get("accounting-cache").length, 900_000);
});

test("small staff records and session storage keep their existing representation", () => {
  const shared = new Map();
  const { localStorage, sessionStorage } = openWorkspace(shared, 1024);
  const value = '{"users":[{"id":"staff"}]}';
  localStorage.setItem(key, value);
  sessionStorage.setItem(key, value);
  assert.equal(shared.get(key), value);
  assert.equal(sessionStorage.getItem(key), value);
});

test("a write that still exceeds quota keeps the previous workspace", () => {
  const previous = '{"users":[{"id":"staff"}]}';
  const shared = new Map([[key, previous]]);
  const { localStorage } = openWorkspace(shared, 100);
  assert.throws(() => localStorage.setItem(key, JSON.stringify({ text: "م".repeat(2000) })),
    { name: "QuotaExceededError" });
  assert.equal(localStorage.getItem(key), previous);
});
