import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, type WebContents, webContents } from "electron";

const dir = process.env.POOL_SMOKE_DIR;
const url = process.env.POOL_FIXTURE;
assert(dir && url);
app.setActivationPolicy("accessory");
app.dock?.hide();
app.enableSandbox();
app.commandLine.appendSwitch("disable-background-networking");
for (const path of ["userData", "sessionData", "downloads", "crashDumps"] as const)
  app.setPath(path, dir);
function fail(error: unknown) {
  console.error(error);
  app.exit(1);
}
function mark(event: string) {
  console.log(Date.now(), event);
}
process.on("uncaughtException", fail);
app.on("window-all-closed", () => mark("window-all-closed"));
app.on("before-quit", () => mark("before-quit"));
app.on("will-quit", () => mark("will-quit"));
app.on("quit", () => mark("quit"));
process.on("exit", () => mark("process exit"));
let created = 0;
app.on("browser-window-created", (_, win) => {
  created++;
  const id = win.id;
  win.once("closed", () => mark(`window ${id} closed`));
  assert(!win.isVisible() && !win.isFocused());
  const unexpected = () => fail(Error("Window shown, focused or fullscreen"));
  win.on("show", unexpected);
  win.on("focus", unexpected);
  win.on("enter-full-screen", unexpected);
  win.on("enter-html-full-screen", unexpected);
});

async function navigate(wc: WebContents, script: string) {
  const loaded = new Promise<void>((resolve) => wc.once("did-finish-load", () => resolve()));
  await wc.executeJavaScript(script, true);
  await loaded;
}
async function signIn(wc: WebContents, user: string) {
  await wc.loadURL(`${url}/auth`);
  await navigate(
    wc,
    `get("username").value="${user}"; get("password").value="${user}-test";
    get("sign-in").click()`,
  );
  assert.equal(wc.getURL(), `${url}/auth/account`);
}

async function check() {
  mark("ready");
  if (process.argv.includes("--empty")) return;
  // @ts-expect-error Native type stripping requires the explicit TypeScript extension.
  const { createHostedSession } = await import("./hosted/windows.ts");
  const a = createHostedSession();
  const b = createHostedSession();
  const first = a.openPage();
  const wc = first.webContents;
  const win = BrowserWindow.fromWebContents(wc);
  assert(win);
  const run = (script: string) => wc.executeJavaScript(script, true);
  assert(!win.isFocusable() && !win.isFullScreenable());
  assert(win.excludedFromShownWindowsMenu && win.isHiddenInMissionControl());
  assert(wc.audioMuted);
  await wc.loadURL(`${url}/dashboard`);
  assert.equal(
    await run("typeof require + typeof process + typeof window.pool"),
    "undefined".repeat(3),
  );
  await run(`new Promise(resolve => {
    let frames = 0;
    const initial = get('tick').textContent;
    function frame() {
      if (++frames > 2 && get('tick').textContent !== initial) resolve();
      else requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  })`);
  assert(!(await wc.capturePage()).isEmpty());
  assert(!win.isVisible());
  console.log("PASS hidden animation, timer and capture");

  const sibling = a.openPage().webContents;
  const other = b.openPage().webContents;
  const human = new BrowserWindow({
    show: false,
    focusable: false,
    skipTaskbar: true,
    hiddenInMissionControl: true,
    webPreferences: { partition: "persist:human", sandbox: true },
  });
  assert(human.webContents.session.isPersistent());
  assert(!wc.session.isPersistent() && !other.session.isPersistent());
  assert.equal(wc.session, sibling.session);
  assert.notEqual(wc.session, other.session);
  await signIn(human.webContents, "member");
  await signIn(wc, "member");
  await signIn(other, "admin");
  const cookies = new Set();
  for (const [page, user] of [
    [human.webContents, "member"],
    [wc, "member"],
    [other, "admin"],
    [sibling, "member"],
  ] as const) {
    await page.loadURL(`${url}/auth/account`);
    assert.equal(
      await page.executeJavaScript("get('identity').textContent"),
      `Signed in as ${user}`,
    );
    const jar = await page.session.cookies.get({ name: "fixture" });
    assert.equal(jar.length, 1);
    cookies.add(jar[0]?.value);
  }
  assert.equal(cookies.size, 3);
  console.log("PASS form submits, separate accounts and shared sibling cookies");

  await wc.loadURL(`${url}/popup`);
  const attempt = (id: string, suffix = "result") =>
    run(`
    get("${id}").click();
    new Promise(resolve => {
      const output = get("${id}-${suffix}");
      function check() {
        if (["Requested", "Pending", ""].includes(output.textContent)) setTimeout(check, 10);
        else resolve(output.textContent);
      }
      check();
    })`);
  assert.equal(await attempt("open-one"), "blocked");
  await attempt("blank");
  assert.equal(await attempt("alert"), "dismissed");
  assert.equal(await attempt("confirm"), "false");
  assert.match(await run("try { prompt() } catch(e) { e.message }"), /prompt.*not supported/i);
  assert.equal(created, 4);
  for (const [id, scheme] of [
    ["mail", "mailto:"],
    ["custom", "fixture-test:"],
  ] as const) {
    const cancelled = new Promise<void>((resolve) =>
      wc.once("will-frame-navigate", (e) => {
        const prevented = e.defaultPrevented;
        e.preventDefault(); // Never hand a test URL to macOS, even on regression.
        assert(prevented && e.url.startsWith(scheme));
        resolve();
      }),
    );
    await attempt(id);
    await cancelled;
  }
  await run("get('fullscreen').click()");
  assert.equal(await attempt("notifications"), "denied");
  assert.equal(await attempt("camera"), "NotAllowedError");
  assert.equal(await attempt("microphone"), "NotAllowedError");
  assert.equal(await attempt("location"), "Location error 1");
  // Electron denies fullscreen but can leave the request promise pending.
  assert(!win.isFullScreen() && !(await run("!!document.fullscreenElement")));
  assert.equal(await attempt("beforeunload"), "armed");
  await navigate(wc, "get('leave').click()");
  assert.equal(wc.getURL(), `${url}/article`);
  await wc.loadURL(`${url}/files`);
  const download = new Promise<boolean>((resolve) =>
    wc.session.once("will-download", (e) => {
      resolve(e.defaultPrevented);
      e.preventDefault();
    }),
  );
  await run("get('attachment').click()");
  assert(await download);
  await wc.loadURL(`${url}/media`);
  assert.equal(await run("document.hasFocus()"), false);
  assert.equal(await attempt("read", "status"), "Failed: NotAllowedError");
  assert.equal(await attempt("write", "status"), "Failed: NotAllowedError");
  console.log("PASS refused UI, external protocols, permissions and download, ordinary link works");

  await run("get('audio').loop = true; get('audio').play()");
  assert(await run("!get('audio').paused"));
  assert(wc.audioMuted && !human.webContents.audioMuted);
  console.log("PASS muted playback without muting the human window");

  await wc.loadURL(`${url}/popup`);
  assert.equal(await attempt("beforeunload"), "armed");
  const renderers = app
    .getAppMetrics()
    .filter((p) => p.type === "Tab")
    .map((p) => p.pid);
  assert(renderers.includes(wc.getOSProcessId()));
  mark("destroy first");
  await first.destroy();
  assert(wc.isDestroyed());
  assert.equal(
    await sibling.executeJavaScript("get('identity').textContent"),
    "Signed in as member",
  );
  const partition = sibling.session;
  mark("destroy A");
  await a.destroy();
  mark("cleared A");
  assert.throws(() => a.openPage(), /closed/);
  assert.deepEqual(await partition.cookies.get({}), []);
  assert(sibling.isDestroyed() && !other.isDestroyed());
  mark("destroy B");
  await b.destroy();
  mark("cleared B");
  assert(other.isDestroyed() && !human.isDestroyed());
  human.destroy();
  for (let i = 0; i < 60 && app.getAppMetrics().some((p) => p.type === "Tab"); i++) await delay(50);
  assert.equal(BrowserWindow.getAllWindows().length, 0);
  for (const pid of renderers) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert(!app.getAppMetrics().some((p) => p.type === "Tab"));
  console.log(Date.now(), "PASS teardown, exited renderers", renderers);
}
app
  .whenReady()
  .then(check)
  .then(() => {
    console.log(
      Date.now(),
      "request quit",
      BrowserWindow.getAllWindows().length,
      webContents.getAllWebContents().map((w) => [w.id, w.debugger.isAttached()]),
      process.getActiveResourcesInfo(),
      app.getAppMetrics().map((p) => [p.pid, p.type]),
    );
    app.quit();
  }, fail);
