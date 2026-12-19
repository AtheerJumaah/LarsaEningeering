// Run after a static build using a fixture Supabase URL. All traffic is intercepted.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PACKAGE || "playwright");
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });
const errors = [];
const origin = "http://localhost:4817";
const employee = {
  id: "mobile-clock", name: "Test Employee", role: "Engineer", access: "Engineer", active: true, enabled: true,
  email: "phone@example.invalid", password: "MobileCheck42!", pin: "246810", emailVerified: true,
};
const cors = { "access-control-allow-origin": "*" };
const capture = async (page, name) => {
  if (process.env.CLOCK_SCREENSHOTS) {
    mkdirSync("work", { recursive: true });
    await page.screenshot({ path: "work/clock-" + name + ".png" });
  }
};

async function fixture(method, restored = false, width = 360, height = 640) {
  const context = await browser.newContext({
    serviceWorkers: "block", isMobile: true, hasTouch: true, viewport: { width, height },
  });
  let staff = { users: [employee], logs: [] };
  const events = [];
  const state = { delay: 0 };
  await context.routeWebSocket("**/*", socket => socket.close());
  await context.route("**/*", async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    if (url.origin === origin) {
      const file = join("out", path === "/" ? "index.html" : path);
      return existsSync(file) && statSync(file).isFile() ? route.fulfill({ path: file }) : route.fulfill({ status: 404 });
    }
    if (!url.hostname.endsWith(".supabase.co")) return route.abort();
    let json = [];
    if (path.includes("/auth/")) {
      const id = "00000000-0000-4000-8000-000000000001";
      const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now()/1000) + 3600, sub: id, role: "authenticated" })).toString("base64url");
      json = { access_token: "eyJhbGciOiJIUzI1NiJ9." + payload + ".test", refresh_token: "test", token_type: "bearer",
        expires_in: 3600, user: { id, is_anonymous: true, role: "authenticated" } };
    } else if (path.endsWith("/auth-policy")) {
      json = { ok: true, required: false, policy: { enabled: true, force_relogin: false }, lastVerifiedAt: new Date().toISOString() };
    } else if (path.endsWith("/staff-session")) {
      json = { ok: true, proof: "a".repeat(64) };
    } else if (path.endsWith("/server_now")) {
      json = new Date().toISOString();
    } else if (path.endsWith("/app_state")) {
      const key = url.searchParams.get("store_key");
      const row = { data: staff, updated_at: new Date().toISOString() };
      json = key?.startsWith("eq.") ? { ...row, data: key === "eq.larsaStaffV8" ? staff : {} } : [{ ...row, store_key: "larsaStaffV8" }];
    } else if (path.endsWith("/app_state_put")) {
      const p = req.postDataJSON();
      if (p.p_store_key === "larsaStaffV8") staff = p.p_data;
      json = [{ applied: true, current_data: p.p_data, current_updated_at: new Date().toISOString() }];
    } else if (path.endsWith("/attendance_events")) {
      json = events;
    } else if (path.endsWith("/record_attendance_action")) {
      const p = req.postDataJSON();
      if (state.delay) await new Promise(resolve => setTimeout(resolve, state.delay));
      events.push({ uid: p.p_uid, status: p.p_status, work_mode: p.p_work_mode, client_event_id: p.p_client_event_id, occurred_at: p.p_occurred_at, note: p.p_note });
      json = [{ outcome: "recorded", current_status: p.p_status, current_at: p.p_occurred_at, event_id: p.p_client_event_id,
        current_work_mode: p.p_work_mode, current_note: p.p_note }];
    }
    await route.fulfill({ json, headers: cors }).catch(() => {});
  });
  await context.addInitScript(({ employee, method, restored }) => {
    if (localStorage.getItem("larsaStaffV8")) return;
    localStorage.setItem("larsaStaffV8", JSON.stringify({ users: [employee], logs: [] }));
    if (restored) localStorage.setItem("larsa-control-session-keep", JSON.stringify({ user: employee, method }));
  }, { employee, method, restored });
  const page = await context.newPage();
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(10000);
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  if (!restored) {
    await page.locator("#auth-tab-" + method).click();
    if (method === "email") {
      await page.locator("input[name=email]").fill(employee.email);
      await page.locator("input[name=password]").fill(employee.password);
    } else await page.getByPlaceholder("Enter your PIN").fill(employee.pin);
    await page.locator("#auth-panel button[type=submit]").click();
  }
  await page.locator(".native.active").waitFor();
  return { page, context, events, state };
}

async function visibleAction(page, label, name) {
  const button = page.getByRole("button", { name: label, exact: true });
  await button.waitFor();
  await capture(page, name);
  const rect = await button.boundingBox();
  const { width, height } = page.viewportSize();
  console.log(name, label, width, height, rect);
  assert.equal(await page.locator(".native.active .clock-punch").count(), 1);
  assert.ok(rect.height >= 44 && rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= width && rect.y + rect.height <= height);
  assert.ok(await button.evaluate(el => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }));
  return button;
}

try {
  for (const method of ["email", "pin"]) {
    const { page, context, state, events } = await fixture(method);
    const isHome = method === "email";
    await page.locator(isHome ? ".home-scroll" : ".clock-scroll").waitFor();
    const clockIn = await visibleAction(page, "Clock In", method);
    assert.deepEqual(events, []);
    const mode = isHome ? "Online" : "Site";
    await page.getByRole("button", { name: mode, exact: true }).tap();
    state.delay = 900;
    await clockIn.tap();
    const clockOut = await visibleAction(page, "Clock Out", method + "-pending");
    state.delay = 0;
    await page.waitForFunction(() => document.querySelector(".phone-clock-heading")?.innerText.includes("In since"));
    assert.deepEqual(events.map(e => [e.uid, e.status, e.work_mode]), [[employee.id, "In", mode]]);
    if (isHome) {
      await page.locator(".phone-break", { hasText: "Start Break" }).tap();
      await page.locator(".phone-break", { hasText: "End Break" }).waitFor();
      await capture(page, "break");
      await page.locator(".phone-break", { hasText: "End Break" }).tap();
      await page.locator(".phone-break", { hasText: "Start Break" }).waitFor();
    }
    await visibleAction(page, "Clock Out", method + "-out");
    await clockOut.tap();
    await page.waitForFunction(() => document.querySelector(".phone-clock-heading")?.innerText.includes("Off the clock"));
    assert.deepEqual(events.map(e => e.status), isHome ? ["In", "Break Start", "Break End", "Out"] : ["In", "Out"]);
    assert.equal(events.at(-1).work_mode, mode);
    if (isHome) await page.getByRole("button", { name: "Full clock" }).tap();
    await page.locator(".clock-scroll .clock-note").waitFor();
    await page.locator(".mobile-channel-nav").waitFor();
    await context.close();
  }

  for (const [method, width, height] of [["email",320,568], ["pin",320,568], ["email",390,844], ["pin",640,320], ["email",844,390]]) {
    const { page, context, events } = await fixture(method, true, width, height);
    await visibleAction(page, "Clock In", method + "-" + width);
    if (width === 390) {
      await context.setOffline(true);
      await page.locator(".phone-clock .clock-punch:disabled").waitFor();
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.locator(".home-scroll .clock-punch").waitFor({ state: "detached" });
    }
    assert.deepEqual(events, []);
    await context.close();
  }
  assert.deepEqual(errors, []);
  console.log("Mobile clock checks passed");
} finally {
  await browser.close();
}
