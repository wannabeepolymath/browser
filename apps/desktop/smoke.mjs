import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import executablePath from "electron";
import { _electron } from "playwright-core";

delete process.env.ELECTRON_RUN_AS_NODE;
const dir = mkdtempSync(join(tmpdir(), "pool-hidden-"));
const startup = new DatabaseSync(join(dir, "browser.sqlite"));
startup.exec("CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT)");
const space = crypto.randomUUID(),
  id = crypto.randomUUID();
startup.prepare("INSERT INTO kv VALUES('session',?)").run(
  JSON.stringify([
    {
      current: space,
      collapsed: false,
      spaces: [
        {
          id: space,
          name: "Restored",
          colour: "Sage",
          active: id,
          tabs: [{ id, title: "New tab", url: "pool://new/", muted: false, pinned: false }],
        },
      ],
    },
  ]),
);
startup.close();
const server = createServer((req, res) => {
  if (req.url === "/slow") {
    res.setHeader("Content-Disposition", 'attachment; filename="slow.txt"');
    res.setHeader("Content-Type", "application/octet-stream");
    res.write("Start".repeat(2000));
    const timer = setInterval(() => res.write("more".repeat(1024)), 100);
    res.on("close", () => clearInterval(timer));
    return;
  }

  if (req.url === "/file") {
    res.setHeader("Content-Disposition", 'attachment; filename="hello.txt"');
    res.end("Local download");
    return;
  }
  res.setHeader("Content-Type", "text/html");
  res.end(
    '<!doctype html><title>Local library</title><p>Local reading list</p><a target="_blank" href="/two">Another page</a>',
  );
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/`;
const front = () =>
  process.platform === "darwin"
    ? execFileSync("lsappinfo", ["front"], { encoding: "utf8" }).trim()
    : "unknown";
const before = front();
console.log("Before", before, dir);
let app;
try {
  app = await _electron.launch({
    executablePath,
    args: ["."],
    env: { ...process.env, POOL_SMOKE_DIR: dir },
    timeout: 15000,
  });
  console.log("PID", app.process().pid, "after launch", front());
  assert.equal(front(), before);
  await app.firstWindow({ timeout: 7000 });
  for (let i = 0; i < 100 && !app.windows().some((p) => p.url() === "pool://chrome/"); i++)
    await delay(50);
  const page = app.windows().find((p) => p.url() === "pool://chrome/");
  assert.ok(page);
  page.setDefaultTimeout(5000);
  page.on("pageerror", console.error);
  page.on("console", (m) => {
    if (m.type() === "error") console.error(m.text());
  });
  const send = (...a) => page.evaluate((a) => window.pool.send(...a), a);
  const cmd = (c) => send("command", c);
  const visible = () =>
    app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible()));
  assert.equal(await visible(), false);
  await page.locator("main h1").waitFor();
  assert.equal(await page.locator("main h1").textContent(), "Pool");
  assert.equal(await page.locator(".workspaces > span").nth(1).textContent(), "Restored");
  console.log("PASS hidden chrome, saved workspace and internal page");
  await cmd("sidebar");
  await page.locator('[data-compact="true"]').waitFor();
  await cmd("sidebar");
  await page.locator('[data-compact="false"]').waitFor();
  const address = page.getByLabel("Address or search");
  await address.fill(url);
  await address.press("Enter");
  await page.getByRole("button", { name: "Local library", exact: true }).waitFor();
  const info = await app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const view = win.contentView.children.at(-1);
    const wc = view.webContents;
    return [
      wc.getURL(),
      await wc.executeJavaScript("[typeof window.pool,typeof require,typeof process]"),
      view.getBounds(),
      wc.session.isPersistent(),
    ];
  });
  assert.deepEqual(info[1], ["undefined", "undefined", "undefined"]);
  assert.equal(info[0], url);
  assert.equal(info[3], true);
  assert.ok(info[2].x > 150 && info[2].y > 30);
  console.log("PASS navigation, view bounds and page isolation", info);
  const local = app.windows().find((p) => p.url() === url);
  assert.ok(local);
  const tray = page.getByRole("alert");
  const allow = tray.getByRole("button", { name: "Allow" });
  const openPopup = () =>
    local.evaluate(() => {
      window.open("/two");
    });
  const tabCount = (n) =>
    page.waitForFunction((n) => document.querySelectorAll(".tab").length === n, n);
  await page.evaluate(() => {
    const stop = window.pool.subscribe(({ prompt }) => {
      if (!prompt) return;
      stop();
      window.pool.send("answer", prompt.id, "allow");
    });
  });
  await page.keyboard.down("Enter");
  await openPopup();
  await tray.waitFor();
  assert.ok(await allow.isDisabled());
  assert.ok(await allow.evaluate((b) => b !== document.activeElement));
  const box = await allow.boundingBox();
  await page.mouse.click(box.x + 10, box.y + 10);
  await page.mouse.down();
  await tray.locator(".primary:enabled").waitFor();
  await page.mouse.up();
  await allow.focus();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  assert.deepEqual(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].contentView.children.at(-1).getBounds(),
    ),
    info[2],
  );
  assert.equal(await page.locator(".tab").count(), 1);
  assert.ok(await tray.isVisible());
  await allow.click();
  await tabCount(2);
  await cmd("close");
  await tabCount(1);
  await openPopup();
  await tabCount(2);
  await cmd("close");
  await tabCount(1);
  const other = url.replace("127.0.0.1", "localhost");
  await local.evaluate(
    (src) =>
      new Promise((resolve) => {
        const f = document.createElement("iframe");
        f.onload = () => resolve();
        f.src = src;
        document.body.append(f);
      }),
    other,
  );
  const child = local.frame({ url: other });
  assert.ok(child);
  const openChild = () =>
    child.evaluate(() => {
      window.open("/two");
    });
  await openChild();
  await delay(150);
  assert.equal(await page.locator(".tab").count(), 1);
  await send("revoke", new URL(url).origin, "popups");
  console.log(
    "PASS stable bounds, early, held and repeated input ignored, deliberate Allow remembered",
  );
  await openChild();
  await child.evaluate(() => {
    window.open("mailto:reader@example.com");
  });
  const mail = () => {
    const link = document.createElement("a");
    link.href = "mailto:reader@example.com";
    link.target = "_top";
    link.click();
  };
  await child.evaluate(mail);
  await local.evaluate(() => {
    window.open("/two", "_blank", "noreferrer");
  });
  const cancelled = app.evaluate(
    ({ BrowserWindow }) =>
      new Promise((resolve) => {
        BrowserWindow.getAllWindows()[0]
          .contentView.children.at(-1)
          .webContents.session.once("will-download", (e, item) =>
            resolve([e.defaultPrevented, item.getInitiatorOrigin()]),
          );
      }),
  );
  await child.evaluate(() => {
    const link = document.createElement("a");
    link.href = "/file";
    link.download = "child.txt";
    link.click();
  });
  assert.deepEqual(await Promise.race([cancelled, delay(3500)]), [true, new URL(other).origin]);
  assert.equal(await tray.count(), 0);
  assert.equal(await page.locator(".tab").count(), 1);
  await local.evaluate(mail);
  await tray.getByLabel("Dismiss").click();
  await local.evaluate(() => {
    window.open("mailto:reader@example.com");
  });
  await tray.getByLabel("Dismiss").click();
  console.log(
    "PASS cross-origin popup, external links and download refused, same-origin external links prompt",
  );
  await openPopup();
  await page.getByRole("alert").waitFor();
  assert.equal(await page.locator(".tab").count(), 1);
  await send("answer", "00000000-0000-4000-8000-000000000001", "allow");
  assert.equal(await page.getByRole("alert").count(), 1);
  await page.getByRole("button", { name: "Block", exact: true }).click();
  await local.evaluate(() => {
    window.open("/three");
  });
  await delay(100);
  assert.equal(await page.getByRole("alert").count(), 0);
  assert.equal(await page.locator(".tab").count(), 1);
  await send("navigate", "mailto:reader@example.com");
  await page.getByRole("alert").waitFor();
  assert.ok(await tray.getByRole("button", { name: "Open" }).isDisabled());
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await send("navigate", "pool://chrome/");
  await send("command", "unknown");
  await local.evaluate(() => {
    location.href = "pool://chrome/";
  });
  await delay(150);
  assert.equal(local.url(), url);
  assert.equal(page.url(), "pool://chrome/");
  console.log(
    "PASS blocked popup, stale response, remembered decision, external prompt and navigation policies",
  );
  await local.evaluate(() => {
    const link = document.createElement("a");
    link.href = "/file";
    link.download = "hello.txt";
    link.click();
  });
  await cmd("downloads");
  await page.getByRole("button", { name: "Show in Finder" }).waitFor();
  assert.equal(readFileSync(join(dir, "hello.txt"), "utf8"), "Local download");
  await local.evaluate(() => {
    const link = document.createElement("a");
    link.href = "/slow";
    link.download = "slow.txt";
    link.click();
  });
  await page.getByLabel("Pause", { exact: true }).click();
  await page.getByLabel("Resume", { exact: true }).click();
  await page.getByLabel("Pause", { exact: true }).waitFor();
  await page.getByLabel("Cancel", { exact: true }).click();
  await page.getByText(/cancelled/i).waitFor();
  await cmd("close");
  console.log("PASS downloaded file, pause, resume and cancel");
  await cmd("zoomIn");
  await page.getByRole("button", { name: "110%" }).waitFor();
  await cmd("zoomReset");
  await cmd("back");
  await page.locator("main h1").waitFor();
  await cmd("forward");
  await page.getByRole("button", { name: "Local library", exact: true }).waitFor();
  console.log("PASS zoom and back/forward across internal pages");
  const matches = app.evaluate(
    ({ BrowserWindow }) =>
      new Promise((resolve) => {
        const wc = BrowserWindow.getAllWindows()[0].contentView.children.at(-1).webContents;
        wc.on("found-in-page", (_, result) => {
          if (result.finalUpdate) resolve(result.matches);
        });
      }),
  );
  await cmd("find");
  await page.getByLabel("Find in page").fill("reading");
  assert.equal(await Promise.race([matches, delay(3500).then(() => -1)]), 1);
  await page.getByLabel("Close find").click();
  await cmd("source");
  await page.waitForFunction(() =>
    document.querySelector(".tab[data-active=true]")?.textContent.includes("view-source:"),
  );
  await delay(500);
  const source = await app.evaluate(async ({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0].contentView.children.at(-1).webContents;
    return [wc.getURL(), await wc.executeJavaScript("document.body.innerText.slice(0,250)")];
  });
  assert.equal(source[0], `view-source:${url}`);
  assert.match(source[1], /<title>Local library<\/title>/);
  await cmd("close");
  console.log("PASS find in page and source tab");
  await cmd("bookmark");
  await page.getByLabel("Bookmarks bar").waitFor();
  await cmd("pin");
  await cmd("mute");
  await page.locator('[aria-label="Pinned"]').waitFor();
  await page.locator('[aria-label="Muted"]').waitFor();
  await cmd("duplicate");
  await page.waitForFunction(() => document.querySelectorAll(".tab").length === 2);
  await cmd("close");
  await page.waitForFunction(() => document.querySelectorAll(".tab").length === 1);
  await cmd("reopen");
  await page.waitForFunction(() => document.querySelectorAll(".tab").length === 2);
  await send("create", "Study", "Blue");
  await page.waitForFunction(() =>
    document.querySelector(".workspaces").textContent.startsWith("Study"),
  );
  await page.getByLabel("Workspace", { exact: true }).selectOption({ label: "Restored" });
  await page.waitForFunction(() => document.querySelectorAll(".tab").length === 2);
  console.log("PASS bookmark, duplicate, close, reopen, switch workspaces");
  await cmd("history");
  await page.locator("article .link").first().waitFor();
  await page.getByLabel("Search history").fill("libr");
  await page.waitForFunction(() =>
    document.querySelector("article .link")?.textContent.includes("Local library"),
  );
  await cmd("settings");
  await page.getByRole("button", { name: "Reset", exact: true }).click();
  await page.getByRole("button", { name: "Reset", exact: true }).waitFor({ state: "detached" });
  await page.locator("article select").nth(2).selectOption("horizontal");
  await page.locator(".horizontal").waitFor();
  await page.locator("article select").nth(3).selectOption("dark");
  await page.locator('[data-theme="dark"]').waitFor();
  await cmd("palette");
  await page.waitForFunction(() => document.querySelector(".results"));
  console.log("PASS history, settings, horizontal strip and command palette");
  await cmd("private");
  for (
    let i = 0;
    i < 100 && app.windows().filter((p) => p.url() === "pool://chrome/").length < 2;
    i++
  )
    await delay(50);
  const privateChrome = app.windows().find((p) => p.url() === "pool://chrome/" && p !== page);
  assert.ok(privateChrome);
  await privateChrome.getByText("Private window", { exact: true }).waitFor({ timeout: 5000 });
  const profiles = await app.evaluate(({ BrowserWindow, webContents }) => [
    BrowserWindow.getAllWindows().length,
    webContents
      .getAllWebContents()
      .filter((w) => w.getURL() === "pool://new/")
      .map((w) => w.session.isPersistent()),
  ]);
  assert.equal(profiles[0], 2);
  assert.ok(profiles[1].includes(false));
  assert.equal(await visible(), false);
  console.log("PASS private session and multiple hidden windows");
  const db = new DatabaseSync(join(dir, "browser.sqlite"), { readOnly: true });
  const saved = JSON.parse(db.prepare("SELECT value FROM kv WHERE key='session'").get().value);
  db.close();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].spaces.length, 2);
  assert.equal(saved[0].spaces[0].tabs[0].pinned, true);
  assert.equal(saved[0].spaces[0].tabs[0].muted, true);
  assert.ok(
    saved[0].spaces[0].tabs.some(
      (t) => t.id === saved[0].spaces[0].active && t.url === "pool://settings/",
    ),
  );
  console.log("PASS session checkpoint excludes private windows");
  await page.evaluate((url) => {
    location.href = url;
  }, url);
  await delay(150);
  assert.equal(page.url(), "pool://chrome/");
} finally {
  const pid = app?.process().pid;
  if (app) await app.close();
  server.close();
  if (pid) {
    for (let i = 0; i < 40; i++) {
      try {
        process.kill(pid, 0);
      } catch {
        break;
      }
      await delay(50);
    }
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    console.log("Exited PID", pid);
  }
  rmSync(dir, { recursive: true, force: true });
  const after = front();
  console.log("After", after);
  assert.equal(after, before);
}
