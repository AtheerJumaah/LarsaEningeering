import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const palette = read("public/engines/graphite.css");
const page = read("app/page.tsx");
const tokens = new Map([...palette.matchAll(/--([a-z-]+):\s*(#[\da-f]{6});/gi)].map(m => [m[1], m[2]]));

function luminance(hex) {
  const [r, g, b] = hex.slice(1).match(/../g).map(s => parseInt(s, 16) / 255)
    .map(x => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4);
  return r * .2126 + g * .7152 + b * .0722;
}
function contrast(a, b) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
}

test("Graphite labels and states keep contrast on their actual surfaces", () => {
  const pairs = [
    ["on-key", "key"], ["on-key", "danger"], ["on-selected", "selected"], ["muted", "selected"],
    ["success", "success-soft"], ["danger", "danger-soft"], ["warning", "warning-soft"],
    ...["office","online","site"].map(mode => ["on-key", mode]),
  ];
  for (const surface of ["bg","panel","soft","rail","hover","success-soft","warning-soft","danger-soft"]) {
    for (const label of ["ink","muted"]) pairs.push([label, surface]);
  }
  for (const [ink, fill] of pairs) {
    assert.ok(contrast(tokens.get(ink), tokens.get(fill)) >= 4.5, ink + " on " + fill);
  }
  for (const tone of ["office","online","site","key"]) {
    assert.ok(contrast(tokens.get(tone), tokens.get("track")) >= 3, tone + " on progress track");
  }
});

test("custom schedule labels choose readable ink across dark, mid-tone and light shifts", () => {
  const start = page.indexOf("function readableInk(");
  const code = page.slice(start, page.indexOf("function shiftHours(", start));
  const ctx = vm.createContext({});
  vm.runInContext(ts.transpileModule(code, {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText, ctx);
  for (const color of ["#3cb873","#159b56","#14804a","#2563eb","#7a8190","#777777","#000000","#ffffff"]) {
    assert.ok(contrast(color, ctx.readableInk(color)) >= 4.5, color);
  }
  assert.equal(ctx.readableInk("#fff"), ctx.readableInk("#ffffff"));
});

test("both timesheets and the other engine documents share the shell palette offline", () => {
  const url = "/engines/graphite.css";
  assert.ok(read("app/graphite.css").includes(url));
  assert.ok(read("public/engines/team-timesheet.html").includes(url));
  assert.ok(page.includes(url));
  assert.ok(read("public/sw.js").includes(url));
  assert.match(palette, /body\[data-team-timesheet\]\.dark/);
  assert.ok(palette.includes('html[data-graphite-engine="accounting"] body:not(.light)'));
  const globals = read("app/globals.css");
  for (const selector of [".hier-stat {", ".hier-person {", ".hier-team .hier-head:hover {"]) {
    const rule = globals.slice(globals.indexOf(selector)).split("}")[0];
    assert.match(rule, /background:\s*var\(--/);
  }
});
