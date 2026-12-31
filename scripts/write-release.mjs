#!/usr/bin/env node

/* A tiny, deployment-specific marker for already-open tabs.
 *
 * Service-worker update events only fire when sw.js itself changes. Most app
 * releases change JavaScript or an engine instead, so relying on that event
 * leaves an old tab running indefinitely. This file changes on every build;
 * the app fetches it without cache and reloads only when the value differs
 * from the build it originally opened. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const target = resolve(root, "public", "larsa-release.json");
const source = process.env.VERCEL_GIT_COMMIT_SHA
  || process.env.GITHUB_SHA
  || process.env.CF_PAGES_COMMIT_SHA
  || "local";
const builtAt = new Date().toISOString();
// Fail the build instead of silently reusing a stale Accounting cache pin.
const html = readFileSync(resolve(root, "public/engines/accounting.html"), "utf8");
const unpinned = html.replace(/(accounting-(?:core|cloud)\.js)\?asset=acct-[0-9a-f]{16}/g, "$1");
const hash = createHash("sha256");
for (const [name, bytes] of [
  ["accounting.html", Buffer.from(unpinned, "utf8")],
  ["accounting-core.js", readFileSync(resolve(root, "public/engines/accounting-core.js"))],
  ["accounting-cloud.js", readFileSync(resolve(root, "public/engines/accounting-cloud.js"))],
]) hash.update(name).update("\0").update(bytes).update("\0");
const accountingAssetVersion = "acct-" + hash.digest("hex").slice(0, 16);
const pin = (path) => readFileSync(resolve(root, path), "utf8").match(/const ACCOUNTING_ASSET_VERSION = "(acct-[0-9a-f]{16})";/)?.[1];
if (pin("app/page.tsx") !== accountingAssetVersion || pin("public/sw.js") !== accountingAssetVersion
  || !html.includes("accounting-core.js?asset=" + accountingAssetVersion)
  || !html.includes("accounting-cloud.js?asset=" + accountingAssetVersion)) {
  throw new Error("Accounting assets changed. Update the exact Accounting asset pin in app/page.tsx, public/sw.js and public/engines/accounting.html to " + accountingAssetVersion + ".");
}

mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, `${JSON.stringify({ release: `${source}:${builtAt}`, builtAt, accountingAssetVersion })}\n`, "utf8");
console.log(`Release marker written for ${source.slice(0, 12)}.`);
