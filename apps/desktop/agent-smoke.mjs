import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connect } from "@browzer/sdk";
import { Client, StdioClientTransport } from "../mcp/test-client.ts";

const bun = join(import.meta.dirname, "../../node_modules/.bin/bun");

export function tree(pid) {
  const table = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  const ids = new Set([pid]);
  for (const p of ids) for (const [id, parent] of table) if (parent === p) ids.add(id);
  return [...ids];
}
export async function gone(pids) {
  for (const pid of new Set(pids)) {
    for (let i = 0; i < 120; i++) {
      try {
        process.kill(pid, 0);
      } catch {
        break;
      }
      await delay(50);
    }
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH", message: /ESRCH/ });
  }
  console.log("Exited PIDs", pids);
}

export async function external(socketPath, launch) {
  const env = { ...process.env, BROWZER_SMOKE_DIR: dirname(socketPath) };
  const service = spawn(bun, ["../service/index.ts"], {
    env: { ...env, BROWZER_SOCKET: socketPath, BROWZER_CONTROL_TOKEN: "" },
    stdio: "ignore",
  });
  let pids = [service.pid];
  try {
    let agent;
    for (let i = 0; i < 100 && !agent; i++) {
      agent = await connect({ socketPath, name: "Independent" }).catch(() => undefined);
      if (!agent) await delay(100);
    }
    assert.ok(agent);
    assert.equal((await agent.status()).pid, service.pid);
    const { id } = await agent.session_create();
    pids = tree(service.pid);
    const page = await launch();
    await page.evaluate(() => window.browzer.send("command", "agents"));
    await page.getByText(/running without a control centre/).waitFor({ timeout: 12000 });
    assert.equal(await page.evaluate((id) => window.browzer.agent("pause", id), id), false);
    assert.equal((await agent.session_status({ sessionId: id })).task.state, "running");
    assert.equal(await page.locator("[data-task]").count(), 0);
    assert.equal(await page.locator(".agent-groups, .watch-dock").count(), 0);
    await page.evaluate(() => window.browzer.send("command", "stopAgents"));
    for (let i = 0; i < 100 && (await agent.session_list()).length; i++) await delay(25);
    assert.equal((await agent.session_list()).length, 0);
    assert.equal((await agent.status()).pid, service.pid);
    const next = await agent.session_create();
    await page.getByText("Stop all tasks and restart service").click();
    await page
      .locator(`[data-task="${next.id}"] .agent-status`)
      .getByText("Stopped")
      .waitFor({ timeout: 12000 });
    await agent.close();
    console.log("PASS external service allows emergency stop and stays external until restart");
    return page;
  } finally {
    if (service.exitCode === null && !service.signalCode) service.kill();
    await gone(pids);
  }
}

export async function exerciseWatchHost(page, agent, capture) {
  for (const engine of ["headless", "hosted"]) {
    const change = Promise.withResolvers();
    let frames = 0;
    const off = agent.onPreview(() => {
      frames++;
    });
    const first = createServer(async (req, res) => {
      if (req.url === "/next") return res.end(await change.promise);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<p>Checking availability…</p>
        <script>fetch('/next').then(r => r.text()).then(url => location.replace(url))</script>`);
    });
    const second = createServer((_, res) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html><style>
        body { background: #eff4f7; color: #19394b; font: 18px system-ui; padding: 8% }
        main { background: white; padding: 40px; border-radius: 16px }
        input { display: block; margin-top: 12px; padding: 10px; font: inherit }
      </style><main>Field Station<h1>Coastal survey</h1><p>Saturday · 9:00 am</p>
        <label>Contact name<input></label></main>`);
    });
    const listen = async (server) => {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      return `http://127.0.0.1:${server.address().port}`;
    };
    try {
      const start = await listen(first);
      const next = await listen(second);
      const host = new URL(next).host;
      const { id: sessionId } = await agent.session_create({
        engine,
        localOrigins: [start, next],
        objective: "Check coastal survey availability",
      });
      const { id: tabId } = await agent.tab_create({ sessionId });
      await agent.action_run({ tabId, generation: 0, action: { kind: "goto", url: start } });
      const row = page.locator(`[data-watch="${tabId}"]`);
      await assert.rejects(agent.preview_subscribe({ tabId }), { code: "unauthorized" });
      await page.getByRole("button", { name: "Grid", exact: true }).click();
      const tile = page.locator(`[data-tile="${tabId}"]`);
      await tile.getByText(new URL(start).host, { exact: true }).waitFor();
      await tile.locator("img").evaluate((img) => img.decode());
      await tile.click();
      const label = page.locator("#watch-label");
      const preview = page.getByRole("region", { name: "Page preview" });
      await preview.getByText("Live", { exact: true }).waitFor();
      await label.getByText(new URL(start).host, { exact: true }).waitFor();
      change.resolve(`${next}/booking?private=1#contact`);
      await label.getByText(host, { exact: true }).waitFor();
      await capture?.(engine, "watching");
      await preview.getByRole("button", { name: "Take over", exact: true }).click();
      await preview.locator(".preview-bar").getByText("You’re driving", { exact: true }).waitFor();
      await row.getByText("Tab 1", { exact: true }).waitFor();
      assert.equal(await label.locator("bdi").textContent(), host);
      assert.equal(
        await preview.locator(".preview-bar [role=status]").textContent(),
        "You’re driving",
      );
      await capture?.(engine, "takeover");
      const owner = await agent.control_status({ tabId });
      assert.equal(owner.controller, "human");
      const replies = [
        owner,
        await agent.tab_list({ sessionId }),
        await agent.session_status({ sessionId }),
        await agent.session_list(),
      ];
      const events = await page.evaluate((id) => window.browzer.timeline(id), sessionId);
      assert.ok(events.some((e) => e.operation === "takeover"));
      assert.ok(!JSON.stringify([events, replies]).includes(host));
      await preview.locator("img").dispatchEvent("error");
      await preview.getByText("Preview unavailable").waitFor();
      await label.getByText("Tab 1", { exact: true }).waitFor();
      const back = preview.getByRole("button", { name: "Hand back to agent" });
      await back.click();
      await back.waitFor({ state: "detached" });
      await agent.session_close({ sessionId });
      await label.waitFor({ state: "detached" });
      await page.locator('article.agents[data-grid="true"]').waitFor();
      assert.equal(await tile.count(), 0);
      assert.equal(frames, 0);
      assert.ok(!JSON.stringify(events).includes("base64"));
      await page.getByRole("button", { name: "List", exact: true }).click();
      console.log("PASS", engine, "grid, watch and takeover", start, "→", host);
    } finally {
      off();
      change.resolve("");
      for (const server of [first, second]) {
        server.close();
        server.closeAllConnections();
      }
    }
  }
}

export async function exerciseAgents(page, app, socketPath, menu) {
  const fixture = spawn(bun, ["../../tests/fixtures/server.ts"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  let agent;
  try {
    const site = (await once(fixture.stdout, "data"))[0].toString().trim();
    const button = (name, root = page) => root.getByRole("button", { name, exact: true });
    const send = (...args) => page.evaluate((args) => window.browzer.send(...args), args);
    const action = (...args) => page.evaluate((args) => window.browzer.agent(...args), args);
    await send("command", "new");
    await send("navigate", "browzer://agents");
    await page.getByText(/No agents connected/).waitFor({ timeout: 12000 });
    assert.equal(await page.locator(".agent-link").count(), 0);
    await send("command", "close");
    await page.locator("article.agents").waitFor({ state: "detached" });
    agent = await connect({ name: "Shop helper", socketPath });
    const { pid } = await agent.status();
    assert.ok(tree(app.process().pid).includes(pid));
    // Record the private service's own tagged Chromium child at launch.
    const engine = tree(pid)[1];
    assert.ok(engine);
    const launchTag = () => {
      const row = execFileSync("ps", ["-ww", "-p", String(engine), "-o", "ppid=,command="], {
        encoding: "utf8",
      });
      assert.equal(Number(row.trim().split(/\s+/)[0]), pid);
      return row.match(/ --browzer-launch-id=[a-f0-9-]{36}(?=\s|$)/)?.[0];
    };
    const tag = launchTag();
    assert.ok(tag);
    // Check only this temporary service. Never include the environment in failure output.
    const launchInfo = (flags) =>
      execFileSync("ps", [flags, "-p", String(pid), "-o", "command="], { encoding: "utf8" });
    const environment = launchInfo("eww");
    assert.ok(environment.includes(`BROWZER_SOCKET=${socketPath}`));
    const privateLaunch =
      !environment.includes("BROWZER_CONTROL_TOKEN=") &&
      launchInfo("ww").trim() === `${bun} ${process.cwd()}/service-child.ts`;
    await assert.rejects(agent.tasks_list(), { code: "unauthorized" });
    const shop = { localOrigins: [site], viewport: { width: 800, height: 600 } };
    if (process.env.BROWZER_NOTIFY_SMOKE) {
      const { sessionId } = await pendingShop();
      await page.locator(".agent-link").getByText("1 needs you").waitFor();
      assert.deepEqual(
        await app.evaluate(({ app }) => {
          app.flushNotifications();
          return app.notifications;
        }),
        [
          {
            title: "Shop helper",
            body: `Needs your approval to make a purchase on ${new URL(site).host}`,
            taskId: sessionId,
          },
        ],
      );
      console.log("PASS one hidden pending approval notification");
      return;
    }
    const { id: sessionId } = await agent.session_create({
      ...shop,
      objective: "Check the field supplies",
    });
    await page
      .locator(".agent-link")
      .getByText(/1 working/)
      .waitFor();
    const group = page.locator(`[data-agent-task="${sessionId}"]`);
    assert.equal(await group.count(), 0);
    assert.equal(await action("pause", sessionId), false);
    await page.locator(".agent-link").click();
    const card = page.locator(`[data-task="${sessionId}"]`);
    await card.getByText("Shop helper").waitFor();
    // The summary stays visible and the detailed tabs can be toggled independently.
    assert.equal(await group.count(), 0);
    const showTabs = page.getByRole("button", { name: "Show agent tabs" });
    await showTabs.click();
    await group.getByText("Working", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Hide agent tabs" }).click();
    await group.waitFor({ state: "detached" });
    await showTabs.click();
    const { id: tabId } = await agent.tab_create({ sessionId });
    let generation = 0;
    const run = (action) => agent.action_run({ tabId, generation, action });
    await run({ kind: "goto", url: `${site}/shop` });
    await group.locator('[data-watch] [data-mark="ring"]').waitFor();
    await card.getByText(site, { exact: true }).waitFor();
    await page.getByText("Recent connections and permissions").click();
    const changes = page.getByRole("list", { name: "Agent activity" });
    await changes.getByText(/Agent connected/).waitFor();
    await card.getByText(/1 tab/).waitFor();
    const otherTab = await agent.tab_create({ sessionId });
    await card.getByText(/2 tabs/).waitFor();
    await agent.action_run({
      tabId: otherTab.id,
      generation: 0,
      action: { kind: "goto", url: `${site}/form` },
    });
    const preview = card.getByRole("region", { name: "Page preview" });
    const dock = preview.locator(".watch-dock");
    const row = group.locator(`[data-watch="${tabId}"]`);
    const live = async () => {
      await preview.getByText("Live", { exact: true }).waitFor();
      assert.ok(await preview.getByRole("img").evaluate((img) => img.naturalWidth > 0));
    };
    async function shortcut(enabled) {
      const state = () =>
        app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById("takeover")?.enabled);
      for (let i = 0; i < 50 && (await state()) !== enabled; i++) await delay(20);
      assert.equal(await state(), enabled);
    }
    await shortcut(false);
    await button("Watch tab 1", card).click();
    await live();
    await dock.getByText("Working").waitFor();
    await shortcut(true);
    await preview.locator("img").dispatchEvent("error");
    await preview.getByText("Preview unavailable").waitFor();
    await shortcut(false);
    await button("Try again", preview).click();
    await live();
    assert.ok(
      await page.evaluate(async (id) => {
        const rows = await window.browzer.timeline(id);
        return !JSON.stringify(rows).includes("base64");
      }, sessionId),
    );
    // Exercise the real hide handler without ever showing or focusing a window.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].emit("hide");
    });
    await shortcut(false);
    await button("Resume preview", card).click();
    await live();
    await button("Close preview", card).click();
    await preview.waitFor({ state: "detached" });
    await shortcut(false);
    await button("Watch tab 2", card).click();
    await live();
    const remote = (...args) => page.evaluate((args) => window.browzer.remote(...args), args);
    const other = { tabId: otherTab.id };
    assert.ok(await agent.diagnostics(other));
    const take = button("Take over", preview);
    const back = button("Hand back to agent", preview);
    await page.getByLabel("Filter tasks").selectOption("Working");
    await agent.handoff_request({ ...other, reason: "Please check the booking." });
    await page.locator(".agent-link").getByText("1 needs you").waitFor();
    await button("Open tab to take over", card).waitFor();
    await button("Close preview", card).waitFor();
    await button("Watch tab 1", card).waitFor();
    await shortcut(true);
    await menu("Alt+Shift+T", "Take Over Watched Tab");
    await back.waitFor();
    await shortcut(false);
    await preview.locator(".preview-bar").getByText("You’re driving").waitFor();
    const period = { ...other, generation: (await agent.control_status(other)).generation };
    assert.equal(
      await remote("human_input", { ...period, tabId, input: { kind: "text", text: "wrong" } }),
      false,
    );
    await page.keyboard.down("Shift");
    await page.keyboard.press("Tab");
    await page.keyboard.up("Shift");
    await button("Close preview", card).click();
    await preview.waitFor({ state: "detached" });
    await card.getByText(/You’re driving tab/).waitFor();
    await card.getByText(/Browzer masks edited fields/).waitFor();
    await button("Hand back to agent", card).click();
    await card.locator(".agent-status").getByText("Working").waitFor();
    await page.getByLabel("Filter tasks").selectOption("All tasks");
    assert.equal(await remote("handback", period), false);
    await button("Watch tab 2", card).click();
    await live();
    await button("Take over", dock).click();
    await dock.getByText("You’re driving").waitFor();
    await group.getByText("You’re driving").waitFor();
    await group.locator(`[data-watch="${otherTab.id}"] [data-mark="cursor"]`).waitFor();
    await button("Hand back to agent", dock).waitFor();
    await preview.locator(".preview-bar").getByText("You’re driving", { exact: true }).waitFor();
    assert.equal(
      await remote("human_input", { ...period, input: { kind: "text", text: "late" } }),
      false,
    );
    const img = preview.locator("img");
    const box = await img.boundingBox();
    await img.click({ position: { x: box.width * 0.13, y: box.height * 0.38 } });
    await page.keyboard.press("Escape");
    await page.keyboard.type("Ada");
    await page.keyboard.press("Tab");
    await page.evaluate(() => {
      window.dispatchEvent(new Event("blur"));
    });
    await preview.getByText("Input paused").waitFor();
    await page.keyboard.type("invalid@");
    await page.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "ada@example.test");
      document.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData }));
    });
    await page.keyboard.press("Enter");
    await back.click();
    await take.waitFor();
    await shortcut(true);
    let after = (await agent.control_status(other)).generation;
    const actOther = (action) => agent.action_run({ ...other, generation: after, action });
    await assert.rejects(actOther({ kind: "scroll", x: 0, y: 10 }), { code: "stale_snapshot" });
    const snapshot = await actOther({ kind: "snapshot" });
    assert.ok(snapshot.text.includes("Choose a workshop"));
    await actOther({ kind: "scroll", x: 0, y: 10 });
    const log = await page.evaluate((id) => window.browzer.timeline(id), sessionId);
    assert.ok(!JSON.stringify(log).includes("ada@example.test"));
    await assert.rejects(agent.diagnostics(other), { code: "permission_denied" });
    console.log("PASS takeover, stale periods, focus, form input, privacy and fresh observation");
    await take.click();
    await back.waitFor();
    await img.click({ position: { x: box.width * 0.13, y: box.height * 0.38 } });
    const plant = button("Plant survey", preview);
    try {
      await plant.waitFor();
    } catch (error) {
      console.error("Workshop selection", {
        original: box,
        current: await img.boundingBox(),
        click: [box.width * 0.13, box.height * 0.38],
        focus: await page.evaluate(() => document.activeElement?.tagName),
        generation: (await agent.control_status(other)).generation,
        options: await preview.getByRole("button", { name: "Plant survey" }).count(),
        driving: await back.isVisible(),
      });
      throw error;
    }
    // Supersede exactly the displayed menu without changing ownership.
    const current = await agent.control_status(other);
    const options = await remote("human_input", {
      ...other,
      generation: current.generation,
      input: { kind: "options", x: 104, y: 228 },
    });
    assert.ok(options.some((item) => item.label === "Plant survey" && item.menuId));
    await plant.click();
    await preview.getByText(/choose again/i).waitFor();
    await plant.click();
    await plant.waitFor({ state: "detached" });
    await back.click();
    await take.waitFor();
    after = (await agent.control_status(other)).generation;
    const chosen = await actOther({ kind: "snapshot" });
    assert.ok(
      chosen.text
        .split("\n")
        .some((line) => line.includes("Plant survey") && line.includes("selected")),
    );
    await actOther({ kind: "goto", url: `${site}/files` });
    await take.click();
    await back.waitFor();
    for (const key of ["Tab", "Tab", "Enter"]) await page.keyboard.press(key);
    const cancel = button("Cancel", preview);
    await cancel.click();
    await cancel.waitFor({ state: "detached" });
    const upload = join(dirname(socketPath), "survey.txt");
    writeFileSync(upload, "fixture note");
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async (_win, options) => {
        if (options.properties.join() !== "openFile") throw Error("Expected a single file");
        return { canceled: false, filePaths: [path] };
      };
    }, upload);
    await page.keyboard.press("Enter");
    const choose = button("Choose file", preview);
    await choose.click();
    await choose.waitFor({ state: "detached" });
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await back.click();
    await take.waitFor();
    after = (await agent.control_status(other)).generation;
    const fileView = await actOther({ kind: "snapshot" });
    let receipt = "";
    for (let i = 0; i < 40 && !receipt.includes('"size":12'); i++) {
      receipt = await actOther({ kind: "text" });
      await delay(40);
    }
    assert.ok(receipt.includes('"size":12'));
    const fileHistory = await page.evaluate((id) => window.browzer.timeline(id), sessionId);
    const agentView = JSON.stringify([receipt, fileView, fileHistory]);
    assert.ok(!agentView.includes("survey.txt") && !agentView.includes("fixture note"));
    console.log("PASS service-backed select menu, file cancellation and private file selection");
    const panel = preview.getByRole("region", { name: "Agent panel" });
    await group.locator(`[data-watch="${otherTab.id}"]`).click();
    await panel.getByRole("heading", { name: "Check the field supplies" }).waitFor();
    await panel
      .getByRole("list", { name: "Task steps" })
      .getByText("Opened a tab")
      .first()
      .waitFor();
    await live();
    const label = `Pressed “${"a".repeat(80)}”`;
    await agent.task_progress({ taskId: sessionId, message: label });
    const step = panel.locator(".task-steps li").filter({ hasText: label });
    await step.waitFor();
    assert.ok(
      await step.evaluate((el) => {
        const panel = el.closest(".panel-content");
        const line = parseFloat(getComputedStyle(el).lineHeight);
        return (
          el.clientHeight > 2 * line &&
          el.scrollWidth <= el.clientWidth &&
          panel.scrollWidth <= panel.clientWidth &&
          el.firstElementChild.getBoundingClientRect().top - el.getBoundingClientRect().top < line
        );
      }),
    );
    const watchLabel = page.locator("#watch-label");
    await watchLabel.getByText("Agent tab").waitFor();
    await watchLabel.getByText(new URL(site).host).waitFor();
    const [width, cardWidth, top, natural] = await preview
      .getByRole("img")
      .evaluate((img) => [
        img.width,
        img.closest("main").clientWidth,
        img.getBoundingClientRect().top - img.parentElement.getBoundingClientRect().top,
        img.naturalWidth,
      ]);
    assert.ok(
      Math.abs(width - cardWidth) <= 2 && Math.abs(top) <= 1 && width <= natural,
      JSON.stringify({ width, cardWidth, top, natural }),
    );
    assert.ok(await preview.locator(".preview-bar").evaluate((el) => el.clientHeight <= 32));
    assert.equal(await preview.locator('[data-driving="true"]').count(), 0);
    const shellWindow = await app.browserWindow(page);
    const size = await shellWindow.evaluate((w) => w.getSize());
    try {
      await shellWindow.evaluate((w) => w.setSize(780, 580));
      await page.locator('[data-compact="true"]').waitFor();
      assert.ok(await page.locator("main").evaluate((el) => el.clientWidth > 365));
      const atLatest = () =>
        page.waitForFunction(() => {
          const steps = document.querySelector(".task-steps");
          return steps && steps.scrollHeight - steps.scrollTop - steps.clientHeight <= 2;
        });
      await atLatest();
      // Chromium can restore the old compact scroll offset after new steps arrive.
      await shellWindow.evaluate((w, [width, height]) => w.setSize(width, height), size);
      await page.locator('[data-compact="false"]').waitFor();
      await agent.task_progress({ taskId: sessionId, message: "Checked availability" });
      await panel.getByText("Checked availability").waitFor();
      await atLatest();
      await shellWindow.evaluate((w) => w.setSize(780, 580));
      await page.locator('[data-compact="true"]').waitFor();
      await atLatest();
      const steps = panel.locator(".task-steps");
      await steps.evaluate((node) => {
        node.scrollTop = 0;
        return new Promise((resolve) =>
          node.addEventListener("scroll", () => resolve(), { once: true }),
        );
      });
      await agent.task_progress({ taskId: sessionId, message: "Reviewed options" });
      await panel.getByText("Reviewed options").waitFor();
      assert.equal(await steps.evaluate((node) => node.scrollTop), 0);
      await page.keyboard.press("Escape");
      await panel.waitFor({ state: "detached" });
      await page.locator('[data-compact="false"]').waitFor();
      assert.ok(
        await row.evaluate(
          (el) =>
            el.getBoundingClientRect().bottom <= el.closest("nav").getBoundingClientRect().bottom,
        ),
      );
    } finally {
      await shellWindow.evaluate((w, [width, height]) => w.setSize(width, height), size);
      await shellWindow.dispose();
    }
    await live();
    await button("Toggle agent panel").click();
    await button("Take over", panel).click();
    await panel.getByText("You’re driving").waitFor();
    await panel.getByText(/Browzer masks edited fields/).waitFor();
    await preview.locator('.preview-page[data-driving="true"]').waitFor();
    await watchLabel.getByText(new URL(site).host).waitFor();
    assert.equal(
      await preview.locator(".preview-bar [role=status]").textContent(),
      "You’re driving",
    );
    assert.equal((await agent.control_status(other)).controller, "human");
    await button("Hand back to agent", panel).click();
    await button("Take over", panel).waitFor();
    console.log("PASS sidebar opens task panel, goal, timeline, Escape, takeover and handback");
    await agent.tab_close({ tabId: otherTab.id });
    await preview.waitFor({ state: "detached" });
    await watchLabel.waitFor({ state: "detached" });
    assert.equal(await page.getByLabel("Address or search").inputValue(), "browzer://agents/");
    console.log("PASS live preview, pause on hide, resume, deselect and tab close");
    await card.getByText(/1 tab/).waitFor();
    await agent.task_progress({ taskId: sessionId, message: "<b>Checking stock</b>" });
    await card.getByText("<b>Checking stock</b>").waitFor();
    await button("Full activity log", card).click();
    await card
      .getByRole("list")
      .getByText(/Opened (a page|127\.0\.0\.1)/)
      .nth(2)
      .waitFor();
    await button("Hide activity log", card).click();
    console.log(
      "PASS hidden until connected, sidebar, task summary, text-only activity and scoped IPC",
    );
    const approvals = page.locator(".review");
    const approve = button("Approve once");
    const orders = async () => await (await fetch(`${site}/shop/api/orders`)).json();
    async function observe(act = run) {
      const { elements } = await act({ kind: "snapshot" });
      return (name) => elements.find((e) => e.testId === name).ref;
    }
    async function checkout(fromPanel = false) {
      const ref = await observe();
      await run({ kind: "click", ref: ref("add-book") });
      const click = () => run({ kind: "click", ref: ref("checkout") });
      await assert.rejects(click(), { code: "approval_required" });
      const request = await agent.approval_request({ sessionId });
      await approvals.getByText("Press “Checkout”").waitFor();
      if (fromPanel) {
        await approvals.getByText("Tab 1 of 2").waitFor();
        await button("View page", approvals).click();
        await panel.waitFor();
        assert.equal(await row.getAttribute("aria-current"), "page");
        assert.equal(await button("Review", dock).count(), 0);
        assert.ok(
          await button("Take over", dock).evaluate((b) => b.classList.contains("secondary")),
        );
        const full = panel.locator(".review");
        assert.equal(await button("View page", full).count(), 0);
        await full.getByText(/Browzer can’t confirm the amount/).waitFor();
        assert.ok(!(await full.innerText()).includes("expiry:"));
        await full.getByText("Review details").click();
        await full.getByText(`${site}/shop`, { exact: true }).waitFor();
        await button("Reject", full).waitFor();
        const decide = button("Approve once", full);
        await decide.scrollIntoViewIfNeeded();
        await decide.click({ scroll: "none" });
        await approvals.waitFor({ state: "detached" });
        assert.equal((await agent.approval_status(request)).status, "approved");
        await button("Close preview", card).click();
      } else await approve.click();
      await approvals.waitFor({ state: "detached" });
      await click();
      assert.equal((await agent.approval_status(request)).status, "consumed");
      return observe();
    }
    async function review(ref, early = false, reject = false) {
      const click = () => run({ kind: "click", ref });
      await assert.rejects(click(), { code: "approval_required" });
      const request = await agent.approval_request({ sessionId });
      await approvals.getByText(`${site}/shop`, { exact: true }).waitFor({ state: "attached" });
      await approvals.getByText("Place order", { exact: true }).waitFor();
      await approvals.getByText(/Test payment/).waitFor();
      await approvals.getByText("Review details").waitFor();
      assert.equal(await approvals.locator(".review-detail *").count(), 0);
      await page.locator('.agent-link[data-waiting="true"]').getByText("1 needs you").waitFor();
      if (early) {
        assert.ok(await approve.isDisabled());
        assert.equal(await action("approve_once", request.approvalId), false);
        const box = await approve.boundingBox();
        await page.mouse.click(box.x + 12, box.y + 10);
        await page.mouse.down();
        await approvals.locator(".primary:enabled").waitFor();
        await page.mouse.up();
        assert.equal((await agent.approval_status(request)).status, "pending");
        assert.deepEqual(await orders(), []);
      }
      if (reject) await button("Reject").click();
      else await approve.click();
      await approvals.waitFor({ state: "detached" });
      assert.equal((await agent.approval_status(request)).status, reject ? "denied" : "approved");
      assert.equal(await action("approve_once", request.approvalId), false);
      if (!reject) {
        await click();
        assert.equal((await agent.approval_status(request)).status, "consumed");
      }
    }
    const sibling = await agent.tab_create({ sessionId });
    await agent.action_run({
      tabId: sibling.id,
      generation: 0,
      action: { kind: "goto", url: `${site}/shop` },
    });
    await group.locator(`[data-watch="${sibling.id}"]`).click();
    await panel.waitFor();
    const ref = await checkout(true);
    await agent.tab_close({ tabId: sibling.id });
    console.log("PASS full approval card in task panel authorizes synthetic checkout");
    for (const [name, value] of Object.entries({
      card: "4242424242424242",
      expiry: "12/40",
      cvv: "123",
    }))
      await run({ kind: "fill", ref: ref(name), value });
    await review(ref("place-order"), true);
    for (let i = 0; i < 50 && !(await orders()).length; i++) await delay(50);
    assert.deepEqual(await orders(), [{ id: "order-1", items: ["book"] }]);
    const nextOrder = (await checkout())("place-order");
    await assert.rejects(run({ kind: "click", ref: nextOrder }), { code: "approval_required" });
    const expiring = await agent.approval_request({ sessionId });
    await approve.waitFor();
    await group.getByText("Needs you").waitFor();
    await row.locator('[data-mark="dot"]').waitFor();
    await page.locator(".agent-link").getByText("needs you").waitFor();
    await row.click();
    await dock.getByText("Needs you").waitFor();
    assert.equal(await dock.getByRole("button", { name: /approve|reject/i }).count(), 0);
    const reviewWindow = await app.browserWindow(page);
    const beforeSize = await reviewWindow.evaluate((w) => w.getSize());
    try {
      await reviewWindow.evaluate((w) => w.setSize(780, 580));
      await button("View page", panel).waitFor();
      await page.waitForFunction(() => {
        const label = document.querySelector("#watch-label");
        const bar = document.querySelector(".preview-bar");
        const host = label?.querySelector("bdi")?.textContent;
        if (!host || !bar) return false;
        const clipped = label.scrollWidth > label.clientWidth;
        return clipped === bar.textContent.includes(host);
      });
      await button("View page", panel).click();
      await panel.waitFor({ state: "detached" });
      await button("Review", dock).click();
    } finally {
      await reviewWindow.evaluate((w, size) => w.setSize(...size), beforeSize);
      await reviewWindow.dispose();
    }
    await page.locator(".review:focus").waitFor();
    assert.ok(await approvals.evaluate((el) => el === document.activeElement));
    await button("Close preview", card).click();
    await approvals.waitFor({ state: "detached", timeout: 8000 });
    assert.equal(await action("approve_once", expiring.approvalId), false);
    assert.equal((await agent.approval_status(expiring)).status, "denied");
    console.log("PASS idle approval expires without a decision");
    generation = (await agent.control_status({ tabId })).generation;
    await review((await observe())("place-order"), false, true);
    assert.equal((await orders()).length, 1);
    console.log(
      "PASS real review destination, early and held input, one order, stale decisions and rejection",
    );
    async function pendingShop() {
      const { id: sessionId } = await agent.session_create(shop);
      const { id: tabId } = await agent.tab_create({ sessionId });
      const run = (action) => agent.action_run({ tabId, generation: 0, action });
      await run({ kind: "goto", url: `${site}/shop` });
      const ref = await observe(run);
      await run({ kind: "click", ref: ref("add-book") });
      const click = () => run({ kind: "click", ref: ref("checkout") });
      await assert.rejects(click(), { code: "approval_required" });
      const request = await agent.approval_request({ sessionId });
      return { sessionId, request, click };
    }
    const first = await pendingShop();
    await approvals.locator(".primary:enabled").waitFor();
    const second = await pendingShop();
    const requestedAt = Date.now();
    await approvals.nth(1).waitFor();
    assert.ok(privateLaunch);
    assert.ok(await approve.first().isDisabled());
    assert.equal(await action("approve_once", first.request.approvalId), false);
    const stable = () => approvals.locator(".primary:enabled").nth(1).waitFor();
    await stable();
    const original = await approve.first().boundingBox();
    const fingerprint = approvals.first().locator("summary");
    await fingerprint.click();
    await approvals.locator(".primary:disabled").nth(1).waitFor({ timeout: 450 });
    assert.ok(await approve.first().isDisabled());
    await fingerprint.click();
    await stable();
    // Send both before chrome receives the updated list.
    const decisions = await page.evaluate(
      ([one, two]) =>
        Promise.all([
          window.browzer.agent("reject", one),
          window.browzer.agent("approve_once", two),
        ]),
      [first.request.approvalId, second.request.approvalId],
    );
    assert.deepEqual(decisions, [true, false]);
    await approvals.nth(1).waitFor({ state: "detached" });
    const shifted = await approve.boundingBox();
    assert.ok(Math.abs(original.y - shifted.y) < 1 && Math.abs(original.x - shifted.x) < 1);
    assert.ok(await approve.isDisabled());
    await page.mouse.click(original.x + 12, original.y + 10);
    assert.equal(await action("approve_once", second.request.approvalId), false);
    assert.equal((await agent.approval_status(second.request)).status, "pending");
    await approve.click();
    await approvals.waitFor({ state: "detached" });
    const decision = await agent.approval_status(second.request);
    assert.equal(
      decision.status,
      "approved",
      JSON.stringify({ decision, elapsed: Date.now() - requestedAt }),
    );
    await second.click();
    assert.equal((await agent.approval_status(second.request)).status, "consumed");
    assert.equal((await agent.approval_status(first.request)).status, "denied");
    await agent.session_close({ sessionId: first.sessionId });
    await agent.session_close({ sessionId: second.sessionId });
    console.log("PASS private service startup and approval re-arming on list and position changes");
    async function hostedSession() {
      const mcp = new Client(
        { name: "In-app shopper", version: "1" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      const transport = new StdioClientTransport({
        command: bun,
        args: ["--no-install", join(import.meta.dirname, "../cli/index.ts"), "mcp"],
        env: { BROWZER_SOCKET: socketPath },
      });
      const call = async (name, args = {}) => {
        const { isError, structuredContent: data } = await mcp.callTool({ name, arguments: args });
        if (isError) throw Object.assign(new Error(name), data);
        return data.result;
      };
      const watcher = await app.evaluateHandle(({ app, BrowserWindow }) => {
        const windows = BrowserWindow.getAllWindows();
        let shown = windows.some((window) => window.isVisible());
        const show = () => {
          shown = true;
        };
        for (const window of windows) window.on("show", show);
        const created = (_, window) => {
          windows.push(window);
          window.on("show", show);
        };
        app.on("browser-window-created", created);
        return () => {
          app.off("browser-window-created", created);
          for (const window of windows) if (!window.isDestroyed()) window.off("show", show);
          return shown;
        };
      });
      try {
        await mcp.connect(transport);
        assert.ok(transport.pid);
        const status = await call("status");
        assert.equal(status.pid, pid);
        assert.equal(status.hostedAvailable, true);
        const { id: sessionId } = await call("session_create", {
          engine: "hosted",
          localOrigins: [site],
        });
        const card = page.locator(`[data-task="${sessionId}"]`);
        await card.getByText(/· In app/).waitFor();
        assert.equal(
          (await call("session_list")).find((s) => s.id === sessionId)?.engine,
          "hosted",
        );
        const { id: tabId, ownership } = await call("tab_create", { sessionId });
        let generation = ownership.generation;
        const run = (action) => call("action_run", { tabId, generation, action });
        await run({ kind: "goto", url: `${site}/shop` });
        const ref = await observe(run);
        await run({ kind: "click", ref: ref("add-book") });
        const checkout = () => run({ kind: "click", ref: ref("checkout") });
        await assert.rejects(checkout(), { code: "approval_required" });
        const request = await call("approval_request", { sessionId });
        await approvals.getByText("Press “Checkout”").waitFor();
        await approve.click();
        await approvals.waitFor({ state: "detached" });
        await checkout();
        assert.equal((await call("approval_status", request)).status, "consumed");
        assert.ok((await observe(run))("card"));
        await app.evaluate(({ BrowserWindow }, url) => {
          const shop = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === url);
          return shop.webContents.executeJavaScript('console.log("Checkout ready")');
        }, `${site}/shop`);
        const log = await call("diagnostics", { tabId });
        assert.ok(
          log.console.some((entry) => entry.type === "log" && entry.text === "Checkout ready"),
        );
        await button("Watch tab 1", card).click();
        const preview = card.getByRole("region", { name: "Page preview" });
        await preview.getByText("Live", { exact: true }).waitFor();
        await button("Take over", preview).click();
        const back = button("Hand back to agent", preview);
        await back.waitFor();
        const human = await call("control_status", { tabId });
        assert.equal(human.controller, "human");
        assert.ok(human.generation > generation);
        await back.click();
        await button("Take over", preview).waitFor();
        const returned = await call("control_status", { tabId });
        assert.deepEqual(returned.controller, ownership.controller);
        assert.ok(returned.generation > human.generation);
        generation = returned.generation;
        const scroll = () => run({ kind: "scroll", x: 0, y: 10 });
        await assert.rejects(scroll(), { code: "stale_snapshot" });
        assert.ok((await observe(run))("card"));
        await scroll();
        await call("tab_close", { tabId });
        assert.deepEqual(await call("tab_list", { sessionId }), []);
        await call("session_close", { sessionId });
        assert.deepEqual(await call("session_list"), []);
      } finally {
        const child = transport.pid;
        try {
          await mcp.close();
          if (child) await gone([child]);
        } finally {
          const shown = await watcher.evaluate((stop) => stop());
          await watcher.dispose();
          assert.equal(shown, false, "A window was shown during the in-app session");
        }
      }
    }
    await hostedSession();
    console.log("PASS hosted MCP session, approval, preview, takeover, handback and close");
    const notes = await agent.session_create(shop);
    const note = await agent.tab_create({ sessionId: notes.id });
    const edit = (action) => agent.action_run({ tabId: note.id, generation: 0, action });
    await edit({ kind: "goto", url: `${site}/collab` });
    async function saved(text) {
      for (let n = 0; n < 100; n++) {
        if ((await edit({ kind: "text" })).includes(text)) return;
        await delay(30);
      }
      assert.fail("Fixture note did not update");
    }
    await saved("Loaded");
    const field = await observe(edit);
    await edit({ kind: "fill", ref: field("text"), value: "Survey checked" });
    const save = () => edit({ kind: "click", ref: field("save") });
    await assert.rejects(save(), { code: "approval_required" });
    const grantRequest = await agent.approval_request({ sessionId: notes.id });
    // Check the early rejection before Playwright waits for rendering and reads the label.
    assert.equal(await action("always_allow", grantRequest.approvalId), false);
    const always = approvals.getByRole("button", { name: /Always allow/ });
    await always.waitFor();
    assert.ok((await always.innerText()).includes(site));
    await always.scrollIntoViewIfNeeded();
    await always.click({ scroll: "none" });
    await changes.getByText(/Permission created/).waitFor();
    const granted = approvals.getByText(/Permission granted/);
    await granted.waitFor();
    await button("Revoke").click();
    // A click retry can scroll again and re-arm the review under the pointer.
    await always.scrollIntoViewIfNeeded();
    await always.click({ scroll: "none" });
    await granted.waitFor();
    assert.equal((await agent.approval_status(grantRequest)).status, "pending");
    await approve.scrollIntoViewIfNeeded();
    await approve.click({ scroll: "none" });
    await approvals.waitFor({ state: "detached" });
    await save();
    await saved("Saved");
    await save();
    const purchase = await pendingShop();
    await approve.waitFor();
    assert.equal(await always.count(), 0);
    await button("Reject").click();
    await agent.session_close({ sessionId: purchase.sessionId });
    await button("Revoke").click();
    await changes
      .getByText(/Permission revoked/)
      .nth(1)
      .waitFor();
    await page.getByText("No active permissions.").waitFor();
    await assert.rejects(save(), { code: "approval_required" });
    await button("Reject").click();
    await agent.session_close({ sessionId: notes.id });
    console.log("PASS reusable site grant, separate approval, purchase exclusion and revocation");
    const identities = page.getByRole("region", { name: "Saved sign-ins" });
    await button("Watch tab 1", card).click();
    await live();
    await button("Add sign-in").click();
    await page.getByLabel("Sign-in name").fill("Station");
    await page.getByLabel("Start URL").fill(`${site}/auth`);
    await button("Open site").click();
    await identities.getByText("You’re driving", { exact: true }).waitFor();
    await identities.getByText(site, { exact: true }).waitFor();
    await preview.getByText("Preview paused").waitFor();
    await button("Resume preview", preview).click();
    await live();
    await button("Resume preview", identities).click();
    await identities.getByText("You’re driving", { exact: true }).waitFor();
    await button("Close preview", card).click();
    await button("Agent page", identities).focus();
    await page.keyboard.press("Tab");
    for (const text of ["member", "member-test"]) {
      await page.keyboard.press("Tab");
      await page.keyboard.type(text);
    }
    await page.keyboard.press("Enter");
    // Allow the fixture to set its session cookie on the redirect.
    await delay(750);
    await button("Save sign-in").click();
    try {
      await button("Add sign-in").waitFor();
    } catch (error) {
      console.error("Sign-in state after Save", {
        save: await button("Save sign-in").isVisible(),
        close: await button("Close sign-in").isVisible(),
        alert: await identities.getByRole("alert").count(),
        status: await identities.getByRole("status").count(),
      });
      throw error;
    }
    await button("New permission").click();
    assert.ok(await button("Create permission").isDisabled());
    await page.locator('select[name="agent"]').selectOption(agent.agentId);
    assert.ok(await button("Create permission").isDisabled());
    assert.equal(await page.getByText("Upload a file").count(), 0);
    const [identityId] = await page.locator('select[name="resource"]').selectOption({ index: 1 });
    assert.ok(await button("Create permission").isEnabled());
    await page.getByLabel("Allow more than one use").check();
    await button("Create permission").click();
    await button("Revoke").waitFor();
    const open = () => agent.session_create({ ...shop, identityId });
    const signed = await open();
    await identities.getByText(/Only one session/).waitFor();
    await assert.rejects(open(), { code: "busy" });
    const remove = button("Delete", identities);
    const confirm = button("Delete sign-in", identities);
    await remove.click();
    await identities.getByText(/Agents will lose access/).waitFor();
    await button("Cancel", identities).click();
    await remove.click();
    await confirm.click();
    await identities.getByRole("alert").filter({ hasText: /busy/ }).waitFor();
    await button("Cancel", identities).click();
    const account = await agent.tab_create({ sessionId: signed.id });
    const visit = (action) => agent.action_run({ tabId: account.id, generation: 0, action });
    await visit({ kind: "goto", url: `${site}/auth/account` });
    assert.ok((await visit({ kind: "text" })).includes("Signed in as member"));
    await identities.getByText("Task details").click();
    await identities.getByText(new RegExp(signed.id.slice(0, 8))).waitFor();
    await page.getByText("Revoking will stop 1 task.").waitFor();
    await button("Revoke").click();
    await page.getByText("No active permissions.").waitFor();
    await assert.rejects(agent.session_status({ sessionId: signed.id }), {
      code: "session_not_found",
    });
    const revoked = page.locator(`[data-task="${signed.id}"]`);
    await button("Full activity log", revoked).click();
    await revoked
      .getByRole("list", { name: "Task activity" })
      .getByText("Stopped because sign-in access was revoked.")
      .waitFor();
    await identities.getByText(/Only one session/).waitFor({ state: "detached" });
    await assert.rejects(open(), { code: "permission_denied" });
    console.log("PASS sign-in, scoped grant, exclusive hold and revocation");
    await button("Pause", card).click();
    await card.locator(".agent-status").getByText("Paused").waitFor();
    await page.getByLabel("Filter tasks").selectOption("Working");
    assert.equal(await card.count(), 0);
    await page.getByLabel("Filter tasks").selectOption("All tasks");
    await button("Resume", card).click();
    await card.locator(".agent-status").getByText("Working").waitFor();
    await row.click();
    await live();
    await watchLabel.getByText(new URL(site).host).waitFor();
    const location = page.getByLabel("Address or search");
    await location.focus();
    assert.equal(await location.inputValue(), "browzer://agents/");
    await location.blur();
    await watchLabel.waitFor();
    await button("Stop", dock).click();
    await card.locator(".agent-status").getByText("Stopped").waitFor();
    await dock.waitFor({ state: "detached" });
    await group.getByText("Stopped").waitFor();
    console.log("PASS task groups, watch dock, review link, control transfer and stop");
    await exerciseWatchHost(page, agent);
    async function draft() {
      await button("Add sign-in").click();
      await page.getByLabel("Sign-in name").fill("Unfinished");
      await page.getByLabel("Start URL").fill(`${site}/auth`);
      await button("Open site").click();
      await identities.getByText("You’re driving", { exact: true }).waitFor();
      await identities.getByText(/discard/i).waitFor();
    }
    await draft();
    for (const shortcut of [false, true]) {
      const ids = [(await agent.session_create()).id, (await agent.session_create()).id];
      if (shortcut) await menu("Alt+Shift+.", "Stop All Agents");
      else await page.getByRole("button", { name: /Stop all agents/ }).click();
      for (const id of ids)
        await page.locator(`[data-task="${id}"] .agent-status`).getByText("Stopped").waitFor();
      assert.equal((await agent.session_list()).length, 0);
      await button("Add sign-in").waitFor();
      assert.equal(await identities.getByText("Unfinished").count(), 0);
      const banner = page.getByRole("status").filter({ hasText: "All agents are stopped" });
      await banner.waitFor();
      await assert.rejects(agent.session_create(), { code: "emergency_stopped" });
      await button("Resume", banner).click();
      await banner.waitFor({ state: "detached" });
      assert.deepEqual(await agent.session_list(), []);
    }
    console.log(
      "PASS grant creation and revocation, filter, pause, resume, stop, stop all and shortcut",
    );
    const lost = await agent.session_create(shop);
    await agent.tab_create({ sessionId: lost.id });
    const old = tree(engine);
    assert.equal(launchTag(), tag);
    process.kill(engine, "SIGKILL");
    await page.getByText(/The agent browser stopped/).waitFor();
    await gone(old);
    assert.equal((await agent.status()).engine, "stopped");
    await page.locator(`[data-task="${lost.id}"]`).getByText("Task failed.").waitFor();
    const starting = page.getByText("Starting the agent browser…");
    const [next] = await Promise.all([agent.session_create(shop), starting.waitFor()]);
    await starting.waitFor({ state: "detached" });
    assert.equal((await agent.status()).engine, "running");
    await assert.rejects(agent.session_status({ sessionId: lost.id }), {
      code: "session_not_found",
    });
    await agent.tab_create({ sessionId: next.id });
    await agent.task_complete({ taskId: next.id, result: "Survey complete" });
    await page.locator(`[data-agent-task="${next.id}"] [data-mark="check"]`).waitFor();
    console.log("PASS agent browser stopped, starting, running with only new work");
    await draft();
    const crash = await agent.session_create();
    const recovered = page.locator(`[data-task="${crash.id}"]`);
    await recovered.locator(".agent-status").getByText("Working").waitFor();
    const pids = tree(pid);
    process.kill(pid, "SIGKILL");
    await page.getByText(/service disconnected/).waitFor();
    await gone(pids);
    await button("Restart service").click();
    await recovered.locator(".agent-status").getByText("Recovering").waitFor({ timeout: 12000 });
    assert.equal(await button("Resume", recovered).count(), 0);
    await button("Add sign-in").waitFor();
    assert.equal(await identities.getByText("Unfinished").count(), 0);
    await identities.getByText("Station", { exact: true }).waitFor();
    await remove.click();
    await confirm.click();
    await identities.getByText("No saved sign-ins yet.").waitFor();
    console.log("PASS sign-in deletion requires confirmation and respects active sessions");
    assert.equal(
      await page.locator("[data-task]").getByText("Browzer desktop", { exact: true }).count(),
      0,
    );
    await button("Stop", recovered).click();
    await recovered.locator(".agent-status").getByText("Stopped").waitFor();
    await send("command", "close");
    await page.locator("article.agents").waitFor({ state: "detached" });
    console.log("PASS service crash, explicit restart and recovery without auto-resume");
  } finally {
    fixture.kill();
    await agent?.close();
    await gone([fixture.pid]);
  }
}

// Run directly with Bun after bundling. No service, accounts or native windows.
const sharedCaptures = process.env.BROWZER_SHARED_CAPTURES;
if (import.meta.main && sharedCaptures) {
  const { chromium } = await import("playwright-core");
  const { newWindow } = await import("./model.ts");
  const { sidebarTasks } = await import("./agent-model.ts");
  const { Control } = await import("./control.ts");
  const agents = new Control("", () => {}, "").state(true);
  const data = agents.centre;
  const agent = { id: "shop", name: "Scout" };
  data.agents.push(agent);
  const sites = ["https://store.example:8443", "https://account.example"];
  const long = `https://${"international-reservations.".repeat(6)}example.test:8443`;
  const now = Date.now();
  const base = { agent, live: true, start: now, handoffs: [], recent: [], engine: "hosted" };
  const pending = { status: "pending", expiresAt: now + 60000, generation: 0 };
  for (const [id, objective] of [
    ["site_access", "Check availability"],
    ["purchase", "Order a book"],
    ["running", "Track my order"],
  ]) {
    const tabId = `${id}-2`,
      tabs = [id, tabId];
    const sharedSites = id === "site_access" ? [] : sites;
    const state = id === "running" ? id : "waiting_approval";
    const reviewTab = { id: tabId, generation: 0 };
    const task = { ...base, id, tabs, objective, sharedSites, state, reviewTab };
    data.cards.push({ ...task, currentOrigin: sharedSites[0] });
    if (id === "running") continue;
    const destination = sharedSites[0] ?? long;
    const details = id === "purchase" ? "One book · $24" : "";
    const target = { agentId: agent.id, taskId: id, operation: id, destination };
    const review = { ...target, details, grantableOrigin: null };
    data.approvals.push({ ...pending, id, tabId, review });
  }
  Object.assign(agents, { status: "connected", waiting: 2, running: 1, visible: true });
  agents.groups = sidebarTasks(agents);
  const state = { ...newWindow("browzer://agents/"), agents, blocking: {}, bookmarks: [], zoom: 1 };
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.setContent('<div id="root"></div>');
    await page.addStyleTag({ path: join(import.meta.dirname, "dist/style.css") });
    await page.evaluate(() => {
      window.browzer = {
        subscribe: (send) => {
          window.update = send;
        },
        agent: async (...args) => {
          window.last = args;
          return [];
        },
        send() {},
        preview() {},
        timeline: async () => [],
      };
    });
    await page.addScriptTag({ path: join(import.meta.dirname, "dist/chrome.js") });
    await page.waitForFunction(() => !!window.update);
    for (const theme of ["light", "dark"]) {
      await page.evaluate((s) => window.update(s), { ...state, prefs: { theme } });
      await page.locator(`[data-theme="${theme}"]`).waitFor();
      for (const width of [1250, 760]) {
        await page.setViewportSize({ width, height: 850 });
        for (const id of ["site_access", "purchase", "running"]) {
          const item = page.locator(id === "running" ? '[data-task="running"]' : `#review-${id}`);
          await item.evaluate((el) => el.scrollIntoView({ block: "center" }));
          if (id !== "running") await item.locator(".primary:enabled").waitFor();
          assert(await item.evaluate((el) => el.scrollWidth <= el.clientWidth));
          await item.screenshot({ path: join(sharedCaptures, `${theme}-${width}-${id}.png`) });
        }
      }
    }
    assert.equal(await page.locator("#review-site_access p strong").textContent(), long);
    const allow = page.getByRole("button", { name: "Allow for this session" });
    await allow.scrollIntoViewIfNeeded();
    await allow.click();
    assert.deepEqual(await page.evaluate(() => window.last), ["approve_once", "site_access"]);
    await page.getByRole("button", { name: "Show agent tabs" }).click();
    await page.locator(".agent-groups").getByText("Using your sign-ins").first().waitFor();
    await page.locator('[data-watch="running"]').click();
    await page.locator(".preview-bar").getByText("Using your sign-ins").waitFor();
    await page.getByText("Stop and revoke access").click();
    assert.deepEqual(await page.evaluate(() => window.last), ["stop", "running"]);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
