import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, type WebContents, webContents } from "electron";

const dir = process.env.BROWZER_SMOKE_DIR;
const url = process.env.BROWZER_FIXTURE;
assert(dir && url);
const crossSite = url.replace("127.0.0.1", "localhost");
const root = mkdtempSync(join(dir, "agents-"));
const fallback = mkdtempSync(join(dir, "fallback-"));
app.setActivationPolicy("accessory");
app.dock?.hide();
app.enableSandbox();
app.commandLine.appendSwitch("disable-background-networking");
for (const path of ["userData", "sessionData", "downloads", "crashDumps"] as const)
  app.setPath(path, path === "downloads" ? fallback : dir);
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

async function checkNetwork(
  create: (options?: import("./hosted/network").NetworkOptions) => Hosted,
) {
  const source = process.env.BROWZER_SOURCE;
  const sink = process.env.BROWZER_SINK;
  assert(source && sink);
  const unlisted = create();
  await assert.rejects(
    (await unlisted.openPage()).webContents.loadURL(`${sink}/default`),
    /BLOCKED_BY_CLIENT/,
  );
  await unlisted.destroy();

  for (const permit of [false, true]) {
    const host = create({ localOrigins: permit ? [source, sink] : [source] });
    const wc = (await host.openPage()).webContents;
    const run = (code: string) => wc.executeJavaScript(code);
    const results = new Map<string, string>();
    wc.session.webRequest.onErrorOccurred((e) => results.set(e.url, e.error));
    wc.session.webRequest.onCompleted((e) => results.set(e.url, "ok"));
    for (const label of permit ? ["allowed", "safe-chain"] : ["unlisted", "private", "bad-chain"]) {
      await wc.loadURL(source);
      const redirect = label.endsWith("chain");
      const target: string = label === "private" ? sink.replace("127.0.0.1", "10.20.30.40") : sink;
      const base = `${redirect ? `${source}/first` : target}/${label}/`;
      const responses = await run(`(async () => {
        const base = ${JSON.stringify(base)};
        const send = (worker, path) => new Promise(resolve => {
          const channel = new MessageChannel();
          channel.port1.onmessage = e => resolve(e.data);
          worker.postMessage(base + path, [channel.port2]);
        });
        await navigator.serviceWorker.register("/sw.js", {scope:"/"});
        const sw = await navigator.serviceWorker.ready;
        const frame = document.createElement("iframe");
        frame.src = base + "frame";
        const result = document.createElement("iframe");
        result.name = "result";
        const form = document.createElement("form");
        form.method = "post";
        form.action = base + "form";
        form.target = "result";
        document.body.append(frame, result, form);
        form.submit();
        navigator.sendBeacon(base + "beacon", "test");
        const attempts = [
          fetch(base + "fetch").then(() => true, () => false),
          new Promise(resolve => {
            const xhr = new XMLHttpRequest();
            xhr.open("GET", base + "xhr");
            xhr.onload = () => resolve(true);
            xhr.onerror = () => resolve(false);
            xhr.send();
          }),
          new Promise(resolve => {
            const image = new Image();
            image.onload = () => resolve(true);
            image.onerror = () => resolve(false);
            image.src = base + "image";
          }),
          send(new Worker("/worker.js"), "worker"),
          send(sw.active, "sw"),
        ];
        attempts.push(new Promise(resolve => {
          const ws = new WebSocket(base.replace("http:", "ws:") + "socket");
          ws.onopen = () => ws.send("probe");
          ws.onmessage = e => { ws.close(); resolve(e.data === "probe"); };
          ws.onerror = () => resolve(false);
        }));
        return Promise.all(attempts);
      })()`);
      // WebSocket handshakes reject redirects, even between allowed origins.
      assert.deepEqual(
        responses,
        [permit, permit, permit, permit, permit, permit && !redirect],
        label,
      );
      for (const name of ["frame", "form", "beacon", "worker", "sw", "fetch", "xhr", "image"]) {
        const key = `${target}/${label}/${name}`;
        for (let i = 0; i < 100 && !results.has(key); i++) await delay(20);
        assert.equal(results.get(key), permit ? "ok" : "net::ERR_BLOCKED_BY_CLIENT", key);
      }
      const load = wc.loadURL(`${base}document`);
      if (permit) {
        await load;
        assert.equal(wc.getURL(), `${target}/${label}/document`);
      } else await assert.rejects(load, /BLOCKED_BY_CLIENT/);
      console.log("PASS channels", label);
    }
    await host.destroy();
  }

  const identity = create({ localOrigins: [source, sink], allowedSites: [source] });
  const wc = (await identity.openPage()).webContents;
  await wc.loadURL(source);
  for (const base of [sink, `${source}/first`])
    await assert.rejects(wc.loadURL(`${base}/identity`), /BLOCKED_BY_CLIENT/);
  await identity.destroy();
  console.log("PASS identity-confined navigation");
}

type Hosted = ReturnType<typeof import("./hosted/windows").createHostedSession>;
async function until(test: () => boolean) {
  for (let i = 0; i < 200 && !test(); i++) await delay(15);
  assert(test(), "Condition not met");
}

async function addFrame(wc: WebContents, src: string, allow = "") {
  await wc.executeJavaScript(`new Promise(resolve=>{
    const f=document.createElement('iframe'); f.onload=()=>resolve();
    f.allow=${JSON.stringify(allow)}; f.src=${JSON.stringify(src)}; document.body.append(f)
  })`);
  const child = wc.mainFrame.frames.find((frame) => frame.url === src);
  assert(child);
  if (src.startsWith(crossSite)) assert.notEqual(child.processId, wc.mainFrame.processId);
  return child;
}

async function checkFiles(host: Hosted) {
  assert(dir);
  const path = join(dir, "approved.txt");
  writeFileSync(path, "approved");
  const page = await host.openPage();
  const wc = page.webContents;
  const run = (code: string) => wc.executeJavaScript(code, true);
  await wc.loadURL(`${url}/files`);
  await run("single.click()");
  assert.equal(page.pendingFiles(), undefined);
  const { generation } = await page.takeover();
  assert.equal(page.pendingFiles(), undefined);
  const answer = (id: string, paths: string[] | null) =>
    page.answerFiles(id, generation, async () => paths);
  const pickers = ["showOpenFilePicker", "showDirectoryPicker", "showSaveFilePicker"];
  for (const name of pickers) {
    assert.equal(await run(`typeof window.${name}`), "undefined");
    assert.equal(await run(`try { window.${name}() } catch(e) { e.name }`), "TypeError");
  }
  async function choose(gesture: () => Promise<unknown>) {
    const previous = page.pendingFiles()?.id;
    await gesture();
    await until(() => page.pendingFiles()?.id !== previous && !!page.pendingFiles());
    const request = page.pendingFiles();
    assert(request);
    return request;
  }
  const point = await run(`single.onclick = e => { window.trusted = e.isTrusted; };
    single.oncancel = e => window.cancelled = e.isTrusted;
    const r=single.getBoundingClientRect(); ({x:r.x+8,y:r.y+8})`);
  const first = await choose(async () => {
    for (const type of ["mousePressed", "mouseReleased"])
      await wc.debugger.sendCommand("Input.dispatchMouseEvent", {
        ...point,
        type,
        button: "left",
        clickCount: 1,
      });
  });
  assert(!first.multiple && (await run("trusted")));
  await assert.rejects(answer("unknown", null), /Stale/);
  await answer(first.id, null);
  assert.deepEqual(await run("[single.files.length, window.cancelled]"), [0, true]);
  const old = await choose(() => run("setTimeout(()=>multiple.click(),50)"));
  assert(old.multiple);
  const current = await choose(() => run("single.click()"));
  await assert.rejects(answer(old.id, [path]), /Stale/);
  await assert.rejects(answer(current.id, [dir]), /individual/);
  await assert.rejects(answer(current.id, ["relative.txt"]), /individual/);
  await assert.rejects(answer(current.id, [path, path]), /individual/);
  await assert.rejects(
    page.answerFiles(current.id, generation - 1, async () => {
      throw Error("unexpected chooser");
    }),
    { code: "stale" },
  );
  assert.equal(page.pendingFiles()?.id, current.id);
  await answer(current.id, [path]);
  await assert.rejects(answer(current.id, null), /Stale/);
  assert.deepEqual(await run("[single.files.length,multiple.files.length]"), [1, 0]);
  const result = await run(`get('send-single').click(); new Promise(resolve=>{
    const out=get("single-result");
    new MutationObserver(()=>resolve(JSON.parse(out.textContent))).observe(out,{childList:true});
  })`);
  assert.deepEqual(result, [
    { name: "approved.txt", size: 8, hash: createHash("sha256").update("approved").digest("hex") },
  ]);
  for (const origin of [url, crossSite]) {
    const child = await addFrame(wc, `${origin}/files`);
    const click = (code: string) => choose(() => child.executeJavaScript(code, true));
    const cancel = await click(
      "multiple.oncancel=e=>window.cancelled=e.isTrusted; multiple.click()",
    );
    assert(cancel.multiple);
    await answer(cancel.id, null);
    assert.equal(await child.executeJavaScript("window.cancelled"), true);
    const nested = await click("single.click()");
    assert(!nested.multiple);
    await answer(nested.id, [path]);
    assert.deepEqual(
      await child.executeJavaScript("[single.files[0].name,multiple.files.length]"),
      ["approved.txt", 0],
    );
  }
  assert.deepEqual(await run("[single.files.length,multiple.files.length]"), [1, 0]);
  const last = await choose(() => run("multiple.webkitdirectory=true; multiple.click()"));
  await assert.rejects(answer(last.id, [dir]), /individual/);
  const gate = Promise.withResolvers<string[]>();
  const opened = Promise.withResolvers<void>();
  const late = page.answerFiles(last.id, generation, async () => {
    opened.resolve();
    return gate.promise;
  });
  await opened.promise;
  await page.handback(generation);
  gate.resolve([path]);
  await assert.rejects(late, { code: "stale" });
  assert.equal(page.pendingFiles(), undefined);
  const masked = await page.snapshot();
  assert.doesNotMatch(JSON.stringify(masked), /approved\.txt/);
  assert.match(masked.text, /Upload file/);
  assert.equal(await run("single.files[0].name"), "approved.txt");
  await page.destroy();
  await assert.rejects(answer(last.id, [path]), { code: "stale" });
  assert(!page.failure);
  const lost = await host.openPage();
  lost.webContents.debugger.detach();
  await until(() => lost.webContents.isDestroyed());
  assert.match(String(lost.failure), /detached/);
  console.log("PASS file chooser, upload binding, lifecycle");
}

async function checkDownloads(a: Hosted, b: Hosted, left: WebContents, right: WebContents) {
  await right.loadURL(`${url}/files`);
  await Promise.all(
    [left, right].map((w) => w.executeJavaScript("get('attachment').click()", true)),
  );
  const run = (code: string) => left.executeJavaScript(code, true);
  await run("get('download').click()");
  for (const href of ["URL.createObjectURL(new Blob(['blob']))", "'data:text/plain,data'"])
    await run(
      `{ const a=document.createElement("a"); a.download="../escape.txt";a.href=${href};a.click() }`,
    );
  await until(
    () =>
      a.downloads.length === 4 &&
      b.downloads.length === 1 &&
      [...a.downloads, ...b.downloads].every((d) => d.state === "completed"),
  );
  const files = [...a.downloads, ...b.downloads];
  assert.equal(new Set(files.map((d) => basename(d.path))).size, 5);
  for (const record of files) {
    assert.equal(record.size, statSync(record.path).size);
    assert.match(basename(record.path), /^[a-f0-9-]{36}$/);
    assert.equal(record.origin, readFileSync(record.path, "utf8") === "data" ? "null" : url);
  }
  for (const host of [a, b]) {
    const folder = dirname(host.downloads[0]?.path ?? "");
    assert.deepEqual(
      readdirSync(folder).sort(),
      host.downloads.map((d) => basename(d.path)).sort(),
    );
    assert(host.downloads.some((d) => d.name === "attachment.txt"));
  }
  assert.deepEqual(files.map((d) => readFileSync(d.path, "utf8")).sort(), [
    "North pier, sample 42\n",
    "Station report\n",
    "Station report\n",
    "blob",
    "data",
  ]);
  await run(`location.href="${process.env.BROWZER_SOURCE}/slow-file"`);
  await until(() => a.downloads.length === 5 && a.downloads[4]?.state === "progressing");
  console.log("PASS contained download names, origins and bytes");
}

const samples = createInterface({ input: process.stdin });
async function unchanged(name: string, check: () => Promise<void>) {
  for (let i = 0; i < 2; i++) {
    const [before] = await once(samples, "line");
    await check();
    const [after] = await once(samples, "line");
    if (before === after) return;
    console.log("Pasteboard count moved during", name);
  }
  assert.fail(name);
}

async function checkChannels(wc: WebContents, frame: Electron.WebFrameMain, session?: string) {
  const run = (script: string) => frame.executeJavaScript(script, true);
  // Never exercise a native clipboard on a regression.
  assert(
    await run(
      "Object.isFrozen(navigator.clipboard) && !Document.prototype.execCommand.toString().includes('[native code]')",
    ),
  );
  await run(`clipboard.focus(); clipboard.select();
    window.onkeydown = e => window.shortcut = [e.key, e.defaultPrevented, e.isTrusted];
    window.addEventListener("paste", e => window.pasted = !!e.clipboardData?.types.length);`);
  const text = frame === wc.mainFrame ? "task copy" : "frame copy";
  for (const method of ["writeText", "readText", "read", "write"]) {
    await unchanged(method, async () => {
      const result = await run(`(async()=>{try {
        await navigator.clipboard.${method}(${method === "writeText" ? JSON.stringify(text) : method === "write" ? "[]" : ""});
        return "ok";
      } catch(e) { return e.name }})()`);
      assert.equal(
        result,
        !method.endsWith("Text")
          ? "TypeError"
          : method === "writeText" && frame === wc.mainFrame
            ? "ok"
            : "NotAllowedError",
      );
    });
  }
  for (const type of ["copy", "cut", "paste"]) {
    await unchanged(type, async () => {
      assert.equal(
        await run(
          `clipboard.dispatchEvent(new ClipboardEvent("${type}", {cancelable:true, bubbles:true}))`,
        ),
        false,
      );
      if (type === "paste") assert.equal(await run("pasted"), false);
    });
    await unchanged(`exec ${type}`, async () => {
      assert.equal(await run(`document.execCommand("${type}")`), false);
    });
  }
  for (const key of ["c", "x", "v"]) {
    await unchanged(`command ${key}`, async () => {
      await run("window.shortcut = null");
      for (const type of ["rawKeyDown", "keyUp"])
        await wc.debugger.sendCommand(
          "Input.dispatchKeyEvent",
          {
            type,
            key,
            modifiers: 4,
            code: `Key${key.toUpperCase()}`,
            windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0),
          },
          session,
        );
      assert.deepEqual(await run("window.shortcut"), [key, true, true]);
      assert(await run("clipboard.value==='Station sample 42' && !window.pasted"));
    });
  }
}

async function checkClipboard(
  wc: WebContents,
  sibling: WebContents,
  other: WebContents,
  human: WebContents,
) {
  await checkChannels(wc, wc.mainFrame);
  let childSession: string | undefined;
  wc.debugger.on("message", (_, method, data) => {
    if (method === "Target.attachedToTarget" && data.targetInfo.type === "iframe")
      childSession = data.sessionId;
  });
  const child = await addFrame(wc, `${crossSite}/media`);
  assert(childSession);
  await checkChannels(wc, child, childSession);
  // @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
  const { paste } = await import("./hosted/clipboard.ts");
  for (const [target, origin] of [
    [other, url],
    [sibling, url],
    [sibling, crossSite],
  ] as const) {
    await target.loadURL(`${origin}/media`);
    const run = (code: string) => target.executeJavaScript(code);
    const send = target.debugger.sendCommand.bind(target.debugger);
    const { root } = await send("DOM.getDocument");
    const { nodeId } = await send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector: "#clipboard",
    });
    const { node } = await send("DOM.describeNode", { nodeId });
    const insert = () => paste({ webContents: target }, node.backendNodeId);
    const refused = () =>
      unchanged("refused paste", async () => {
        await assert.rejects(insert(), /focused editable/);
        assert.equal(await run("clipboard.value"), "");
      });
    await run("clipboard.value='';get('write').focus()");
    await refused();
    await run("clipboard.focus()");
    if (target === other) {
      await refused();
      continue;
    }
    await run("clipboard.readOnly=true");
    await refused();
    await run("clipboard.readOnly=false");
    const prefix = origin === crossSite ? "typed " : "";
    if (prefix) await send("Input.insertText", { text: prefix });
    const focused = await run("document.hasFocus()");
    await unchanged("explicit paste", async () => {
      await run(`clipboard.setSelectionRange(${prefix.length},clipboard.value.length)`);
      assert.deepEqual(await insert(), { sourceOrigin: url, targetOrigin: origin });
      assert.equal(await run("clipboard.value"), `${prefix}task copy`);
      assert.equal(await run("document.hasFocus()"), focused);
      assert(!target.isFocused());
    });
  }
  await assert.rejects(paste({ webContents: human }, 1), /focused editable/);
  assert.equal(
    await human.executeJavaScript(
      "typeof Object.getOwnPropertyDescriptor(Navigator.prototype,'clipboard').get",
    ),
    "function",
  );
  await sibling.loadURL(`${url}/auth/account`);
  console.log(
    "PASS private clipboard, same-site and cross-site, separate sessions, focused target",
  );
}

async function checkObservations(page: Awaited<ReturnType<Hosted["openPage"]>>, baseline: unknown) {
  // @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
  const { checkActions, search } = await import("./hosted/cases.ts");
  const { webContents: wc, snapshot, resolve } = page;
  const run = (script: string) => wc.executeJavaScript(script);
  const stale = { code: "stale" };
  const load = (path: string) => wc.loadURL(`${url}/${path}`);
  for (const name of ["form", "shop", "article"] as const) {
    await load(name);
    if (name === "article") await run(search);
    checkActions(await snapshot(), name);
  }
  assert.deepEqual(await run("[navigator.webdriver,navigator.userAgent]"), baseline);
  const ref = async (id = "findings-link") => {
    const match = (await snapshot()).elements.find((e) => e.testId === id);
    assert(match, id);
    return match.ref;
  };
  const first = await ref();
  const exact = await resolve(first);
  assert.equal((await resolve(first)).backendNodeId, exact.backendNodeId);
  await run(`get("findings-link").setAttribute("aria-label","Current report");
    Object.defineProperty(HTMLAnchorElement.prototype, "href", {get:()=>"/fake"});
    Element.prototype.getAttribute=()=> "fake";
    Element.prototype.closest=()=>null; JSON.stringify=()=> "fake";
    window.browzer = {query:()=>null}; void 0;`);
  const link = await resolve(first);
  assert.equal(link.destination, `${url}/article#findings`);
  assert.equal(link.name, "Current report");
  assert.equal(link.backendNodeId, exact.backendNodeId);
  const updated = await ref();
  await assert.rejects(resolve(first), stale);
  await run("get('findings-link').replaceWith(get('findings-link').cloneNode(true))");
  await assert.rejects(resolve(updated), stale);
  for (const change of [
    () => run("history.pushState({},'', '#changed')"),
    () => navigate(wc, "location.reload()"),
    () => load("form"),
  ]) {
    const old = await ref();
    await change();
    await assert.rejects(resolve(old), stale);
  }
  await run(
    `get("next").formAction="/submit"; Object.defineProperty(HTMLButtonElement.prototype,"formAction",{get:()=>"/fake"}); void 0;`,
  );
  assert.equal((await resolve(await ref("next"))).destination, `${url}/submit`);
  await run("get('name').value='Typed value'; get('step-2').hidden=false");
  const field = await resolve(await ref("name"));
  assert(field.editable && field.name === "Full name");
  assert(!(await snapshot()).text.includes("Typed value"));
  assert.match(
    (await snapshot()).text,
    /combobox Workshop \[ref=.+\]\n option Select a workshop selected\n option Bird count\n option Plant survey\n/,
  );
  await load("shop");
  await addFrame(wc, `${url}/form`);
  await addFrame(wc, `${crossSite}/form`);
  const children = (await snapshot()).elements.filter((e) => e.testId === "next");
  assert.equal(children.length, 2);
  const [left, right] = await Promise.all(children.map((e) => resolve(e.ref)));
  assert(left && right && children[0]);
  assert.notEqual(left.frameId, right.frameId);
  assert.deepEqual(
    [left.destination, right.destination].sort(),
    [url, crossSite].map((o) => `${o}/form`).sort(),
  );
  await assert.rejects(resolve(children[0].ref, right.frameId), stale);
  await load("shop");
  await run(`document.body.innerHTML = '<button hidden>Hidden</button><div inert><button>Inert</button></div>' +
    '<button data-testid="long">'+'A'.repeat(200)+'</button>' +
    '<button>Item</button>'.repeat(3000) + 'z'.repeat(30000)`);
  const start = Date.now();
  const large = await snapshot();
  assert(Date.now() - start < 10000);
  assert(large.truncated && large.text.length <= 16000 && large.elements.length < 100);
  assert.equal(large.elements.find((e) => e.testId === "long")?.label.length, 100);
  assert.doesNotMatch(large.text, /Hidden|Inert/);
  console.log(
    "PASS observation roles, trusted facts, exact refs, frames and bounds",
    Date.now() - start,
  );
}

async function checkDrafts(create: () => Hosted) {
  async function open(host: Hosted) {
    const wc = (await host.openPage()).webContents;
    await wc.loadURL(`${url}/drafts`);
    const run = (script: string) => wc.executeJavaScript(script);
    const { editor, edition } = await run("ready");
    assert(editor && edition);
    return { wc, run, editor, edition };
  }
  const empty = ["", null, null, null];
  const saved = (note: string) => [`note=${note}`, note, note, note];
  const a = create();
  const b = create();
  const north = await open(a);
  const south = await open(b);
  assert.notEqual(north.editor, south.editor);
  assert.notEqual(north.edition, south.edition);
  await north.run("saveNote('north')");
  assert.deepEqual(await south.run("readNote()"), empty);
  await south.run("saveNote('south')");
  for (const [host, tab, note] of [
    [a, north, "north"],
    [b, south, "south"],
  ] as const) {
    const sibling = await open(host);
    assert.equal(sibling.editor, tab.editor);
    assert.equal(sibling.edition, tab.edition);
    assert.deepEqual(await sibling.run("readNote()"), saved(note));
    await sibling.run(`saveNote('${note}-edited')`);
    await tab.run(`received.length || new Promise((resolve, reject) => {
      setTimeout(() => reject(Error('No draft update for ${note}')), 5000);
      updates.addEventListener('message', () => resolve(true), {once: true});
    })`);
  }
  assert.deepEqual(await north.run("received"), ["north-edited"]);
  assert.deepEqual(await south.run("received"), ["south-edited"]);
  const partition = north.wc.session;
  await a.destroy();
  assert(north.wc.isDestroyed());
  assert.deepEqual(await partition.cookies.get({}), []);
  assert.deepEqual(await south.run("readNote()"), saved("south-edited"));
  const replacement = create();
  const fresh = await open(replacement);
  assert.deepEqual(await fresh.run("readNote()"), empty);
  for (const tab of [north, south]) {
    assert.notEqual(fresh.editor, tab.editor);
    assert.notEqual(fresh.edition, tab.edition);
  }
  await replacement.destroy();
  await b.destroy();
  assert.equal(BrowserWindow.getAllWindows().length, 0);
  console.log("PASS draft storage, editor, cached edition and updates across tabs and sessions");
}

function record(wc: WebContents, name: string, result: unknown) {
  const win = BrowserWindow.fromWebContents(wc);
  assert(win);
  const state = { visible: win.isVisible(), focused: win.isFocused(), muted: wc.audioMuted };
  console.log(Date.now(), name, result, state);
  assert.deepEqual(state, { visible: false, focused: false, muted: true }, name);
}

async function checkQuiet(wc: WebContents) {
  const count = created;
  await wc.loadURL(`${url}/quiet`);
  for (const [name, expected] of [
    ["autofocus", /^(true|false)$/],
    ["focus", /^true$/],
    ["open", /^true$/],
    ["sized", /^true$/],
    ["alert", /^undefined$/],
    ["confirm", /^false$/],
    ["prompt", /^Error$/],
    ["notifications", /^denied$/],
    ["fullscreen", /^(pending|TypeError|NotAllowedError)$/],
    ["webAudio", /^running$/],
    ["audio", /^true$/],
  ] as const) {
    const result = await wc.executeJavaScript(`checkQuiet('${name}')`, true);
    record(wc, name, result);
    assert.match(result, expected, name);
    assert.equal(created, count);
    assert.equal(await wc.executeJavaScript("!!document.fullscreenElement"), false);
  }
  await navigate(wc, "checks.leave()");
  const warning = await wc.executeJavaScript("sessionStorage.getItem('exit-warning')");
  record(wc, "beforeunload", { warning, url: wc.getURL() });
  assert.equal(warning, "requested");
  assert.equal(wc.getURL(), `${url}/article`);
}

// The click contract drives the service. Check every actual window, including
// controlled children, from the first navigation rather than after page load.
function checkQuietClicks() {
  app.on("browser-window-created", (_, win) => {
    const wc = win.webContents;
    const send = wc.debugger.sendCommand.bind(wc.debugger);
    let intercepted = false;
    wc.debugger.sendCommand = async (method, params, session) => {
      // A fast local response must still wait for the last setup commands.
      if (!session && method === "Page.setInterceptFileChooserDialog" && !wc.getURL())
        await delay(50);
      const result = await send(method, params, session);
      // Hold the activation reply until the opener has observed all three
      // worker attempts. The service cannot admit or discard the child yet.
      if (
        method === "Input.dispatchMouseEvent" &&
        params?.type === "mouseReleased" &&
        wc.getURL().includes("/popup?flow=probe")
      ) {
        const workers = await wc.executeJavaScript("window.workerResults");
        console.log("Provisional popup workers", JSON.stringify(workers));
        assert.equal(workers.length, 3);
      }
      if (!session && method === "Page.setInterceptFileChooserDialog") intercepted = true;
      return result;
    };
    wc.on("did-start-navigation", () => {
      assert(!win.isVisible() && !win.isFocusable() && !win.isFocused());
      assert(wc.audioMuted);
      assert(win.excludedFromShownWindowsMenu);
      assert(wc.debugger.isAttached());
    });
    wc.on("did-navigate", (_, url) => {
      if (/^https?:/.test(url)) assert(intercepted, "Page committed before file interception");
      if (url.includes("/popup?flow=probe")) {
        wc.session.webRequest.onBeforeSendHeaders((details, done) => {
          if (details.url.includes("/popup/probe/"))
            console.log("Popup request", details.url, details.webContentsId, "opener", wc.id);
          if (details.url.includes("/popup/probe/allowed"))
            assert.equal(
              details.webContentsId,
              wc.id,
              "initial-document fetch must use opener rules",
            );
          done({});
        });
      }
    });
  });
}

async function checkPermissions(wc: WebContents) {
  assert(app.commandLine.hasSwitch("use-fake-device-for-media-stream"));
  await wc.loadURL(`${url}/permissions`);
  const unsupported = new Set(["usb", "hid", "serial", "bluetooth", "protocol-handler"]);
  for (const [name, expected] of [
    ["camera", "NotAllowedError"],
    ["microphone", "NotAllowedError"],
    ["geolocation", "error 1"],
    ["persistent-storage", "false"],
    ["display-capture"],
    ["midi"],
    ["idle-detection"],
    ["clipboard-read"],
    ["clipboard-write"],
    ...Array.from(unsupported, (name) => [name] as const),
  ] as const) {
    const response = await wc.executeJavaScript(`checkPermission('${name}', ${!!expected})`, true);
    record(wc, name, response);
    assert.equal(response.state, unsupported.has(name) ? "TypeError" : "denied", name);
    if (expected) assert.equal(response.result, expected, name);
  }
}

async function checkRequests(page: Awaited<ReturnType<Hosted["openPage"]>>) {
  const { webContents: wc } = page;
  const count = created;
  const win = BrowserWindow.fromWebContents(wc);
  assert(win);
  const request = async (name: string, expected: string) => {
    const probe = (await page.snapshot()).elements.find((e) => e.testId === "probe");
    assert(probe);
    await wc.executeJavaScript(`prepare('${name}'); window.result = null`);
    await page.act({ kind: "click", ref: probe.ref });
    const response = await wc.executeJavaScript("window.result");
    record(wc, name, { response, bounds: win.getBounds() });
    assert.equal(response.active, true, name);
    assert.equal(response.result, expected, name);
    assert.equal(created, count);
    assert.equal(await wc.executeJavaScript("document.pointerLockElement === null"), true);
  };
  for (const [name, expected] of [
    ["move", "undefined"],
    ["resize", "undefined"],
    ["focus", "undefined"],
    ["pointer", "WrongDocumentError"],
    ["notification", "error"],
    ["usb", "NotFoundError"],
    ["hid", "devices 0"],
    ["serial", "NotFoundError"],
    ["midi", "NotAllowedError"],
    ["display", "NotAllowedError"],
  ] as const)
    await request(name, expected);
  for (const frame of [
    wc.mainFrame,
    await addFrame(wc, `${url}/permissions`),
    await addFrame(wc, `${crossSite}/permissions`),
  ]) {
    const support = await frame.executeJavaScript("capabilities()");
    record(wc, frame.url, support);
    assert.deepEqual(support, {
      initial: true,
      blank: "undefined",
      playing: true,
      print: "undefined",
      locked: true,
      pip: "undefined",
      enabled: false,
      documentPip: "undefined",
      bluetooth: "undefined",
      protocol: "undefined",
    });
  }
  // Only attempt calls after verifying that no native function is reachable.
  for (const name of ["print", "pip", "bluetooth", "protocol"]) {
    assert.equal(await wc.executeJavaScript("noNativeUI()"), true);
    await request(name, "TypeError");
  }
  await signIn(wc, "member");
  assert.equal(created, count);
}

async function checkSitePolicy(
  create: (options: import("./hosted/network").NetworkOptions) => Hosted,
) {
  const {
    BROWZER_SOURCE: source,
    BROWZER_SINK: sink,
    BROWZER_HINT: hint,
    BROWZER_RAW: raw,
  } = process.env;
  assert(source && sink && hint && raw);
  // Allow loopback for all fixtures so only allowedSites distinguishes the two sites.
  const other = raw.replace("127.0.0.1", "localhost");
  const host = create({
    localOrigins: [source, sink, hint, other, raw],
    allowedSites: [source, other, raw],
  });
  try {
    const wc = (await host.openPage()).webContents;
    const policy =
      '[document.pictureInPictureEnabled,document.featurePolicy.allowsFeature("picture-in-picture")]';
    for (const kind of ["none", "valid", "legacy", "bad", "size", "near", "mixed", "modern"]) {
      await wc.loadURL(`${raw}/${kind}`);
      const frame = await addFrame(wc, `${other}/${kind}`, "picture-in-picture");
      if (kind === "valid") {
        const camera = await wc.executeJavaScript('document.featurePolicy.allowsFeature("camera")');
        assert.equal(camera, false);
      }
      for (const doc of [wc.mainFrame, frame]) {
        assert.equal(await doc.executeJavaScript("document.title"), `/${kind}`);
        assert.deepEqual(await doc.executeJavaScript(policy), [false, false], doc.url);
      }
    }
    const blocked = new Set<string>();
    wc.session.webRequest.onErrorOccurred(({ url, error }) => {
      if (error === "net::ERR_BLOCKED_BY_CLIENT") blocked.add(url);
    });
    wc.session.on("preconnect", (_, target) => console.log("preconnect hint", target));
    await wc.loadURL(source);
    const base = `${sink}/policy/`;
    const workers = await wc.executeJavaScript(`(async () => {
      const base = ${JSON.stringify(base)};
      const add = (tag, attrs) => {
        const node = Object.assign(document.createElement(tag), attrs);
        document.body.append(node);
        return node;
      };
      add("iframe", {src:base+"iframe"});
      add("iframe", {name:"result"});
      add("form", {action:base+"form", method:"post", target:"result"}).submit();
      add("img", {src:base+"image"});
      add("script", {src:base+"script"});
      add("link", {rel:"stylesheet", href:base+"stylesheet"});
      new FontFace("Probe", "url(" + base + "font)").load().catch(()=>{});
      fetch(base+"fetch").catch(()=>{});
      const xhr = new XMLHttpRequest();
      xhr.open("GET", base+"xhr"); xhr.send();
      navigator.sendBeacon(base+"beacon","test");
      const events = new EventSource(base+"events");
      events.onerror = () => events.close();
      const socket = new WebSocket(base.replace("http:", "ws:")+"socket");
      socket.onopen = () => socket.close();
      add("link", {rel:"prefetch", href:base+"prefetch"});
      add("link", {rel:"preconnect", href:${JSON.stringify(hint)}});
      add("link", {rel:"dns-prefetch", href:base+"dns"});
      const result = [];
      for (const request of [
        () => navigator.serviceWorker.register(base+"service"),
        () => new SharedWorker(base+"shared")
      ]) {
        try { await request(); result.push("started"); }
        catch(error) { result.push(error.name); }
      }
      return result;
    })()`);
    record(wc, "service and shared worker registration", workers);
    assert.deepEqual(workers, ["SecurityError", "SecurityError"]);
    await until(() => blocked.has(`${base}iframe`) && blocked.has(`${base}form`));
    // Give speculative hints a chance to run before replacing the document.
    await delay(1000);
    for (const target of [`${base}navigation`, `${source}/first/policy/redirect`])
      await assert.rejects(wc.loadURL(target), /BLOCKED_BY_CLIENT/);
    console.log("blocked documents", [...blocked]);
  } finally {
    await host.destroy();
  }
}

async function checkExports(host: Hosted, wc: WebContents, directory: string) {
  await wc.loadURL(`${url}/exports`);
  for (const name of ["showOpenFilePicker", "showSaveFilePicker"]) {
    const type = await wc.executeJavaScript(`typeof window.${name}`);
    record(wc, name, type);
    assert.equal(type, "undefined", name);
  }

  const sample = Buffer.byteLength("North pier, sample 42\n");
  for (const [name, size] of [
    ["link", sample],
    ["header", Buffer.byteLength("Station report\n")],
    ["blob", 4],
    ["data", 4],
    ["large", 5_000_000],
    ["batch", sample],
  ] as const) {
    const start = host.downloads.length;
    const count = name === "batch" ? 5 : 1;
    const result = await wc.executeJavaScript(`download('${name}')`, true);
    await until(
      () =>
        host.downloads.length === start + count &&
        host.downloads.slice(start).every((file) => file.state === "completed"),
    );
    const files = host.downloads.slice(start);
    record(wc, name, { result, sizes: files.map((file) => file.size) });
    for (const file of files) {
      assert.equal(dirname(dirname(file.path)), directory);
      assert.equal(file.size, size);
      assert.equal(statSync(file.path).size, size);
    }
    assert.deepEqual(
      readdirSync(dirname(files[0]?.path ?? "")).sort(),
      host.downloads.map((file) => basename(file.path)).sort(),
    );
    assert.deepEqual(readdirSync(fallback), []);
  }
}

async function checkPolicy(host: Hosted, directory: string) {
  try {
    const page = await host.openPage();
    const wc = page.webContents;
    await checkQuiet(wc);
    await checkPermissions(wc);
    await checkRequests(page);
    await checkExports(host, wc, directory);
  } finally {
    await host.destroy();
  }
}

async function check() {
  mark("ready");
  if (process.argv.includes("--empty")) return;
  // Unbundled Electron needs explicit extensions for relative TypeScript imports.
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (
        context.parentURL?.endsWith("/browser-runtime/driver.ts") &&
        specifier === "./destinations"
      )
        return next("./destinations.ts", context);
      if (context.parentURL?.includes("/packages/core/")) {
        if (specifier === "./scheduler") return next("./scheduler.ts", context);
        if (specifier === ".") return next("./index.ts", context);
      }
      return next(specifier, context);
    },
  });
  // @ts-expect-error Native type stripping requires the explicit TypeScript extension.
  const { createHostedSession } = await import("./hosted/windows.ts");
  if (process.argv.includes("--click-contract")) {
    checkQuietClicks();
    // @ts-expect-error Native type stripping requires the explicit TypeScript extension.
    const { checkClicks } = await import("./hosted/pipe-cases.ts");
    hooks.deregister();
    await checkClicks(root);
    assert.deepEqual(readdirSync(fallback), []);
    assert.deepEqual(readdirSync(root), []);
    assert.equal(BrowserWindow.getAllWindows().length, 0);
    return;
  }
  if (process.argv.includes("--pipe")) {
    // @ts-expect-error Native type stripping requires the explicit TypeScript extension.
    const { checkPipe } = await import("./hosted/pipe-cases.ts");
    hooks.deregister();
    assert(dir);
    return checkPipe(root, dir);
  }
  const journey = process.argv.includes("--shared-journey");
  if (journey || process.argv.includes("--shared-sites")) {
    // @ts-expect-error Native type stripping requires the explicit TypeScript extension.
    const { hostedDriver } = await import("./hosted/driver.ts");
    hooks.deregister();
    // @ts-expect-error Native type stripping requires the explicit TypeScript extension.
    const { ownerHandlers } = await import("./request-router.ts");
    const { execFileSync, spawn } = await import("node:child_process");
    const { createServer } = await import("node:https");
    const { X509Certificate } = await import("node:crypto");
    assert(dir);
    const key = join(dir, "fixture.key");
    const cert = execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=127.0.0.1",
        "-keyout",
        key,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const tls = { key: readFileSync(key), cert };
    const fingerprint = new X509Certificate(cert).fingerprint256;
    const hits: string[] = [];
    const start = async () => {
      const server = createServer(tls, (req, res) => {
        const path = req.url;
        hits.push(`https://${req.headers.host}${path}`);
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Content-Type", "text/html");
        if (journey) {
          if (path === "/login" && req.method === "POST") {
            res.writeHead(303, {
              Location: "/account",
              "Set-Cookie": "member=Sam; Path=/; HttpOnly; Secure; SameSite=Lax",
            });
            return res.end();
          }
          if (path === "/login")
            return res.end('<form method="post"><button>Sign in</button></form>');
          if (path === "/logout") res.setHeader("Set-Cookie", "member=; Path=/; Max-Age=0; Secure");
          if (path === "/account")
            return res.end(
              req.headers.cookie === "member=Sam"
                ? '<h1>Signed in as Sam</h1><a href="/logout">Sign out</a>'
                : "<h1>Guest</h1>",
            );
        }
        switch (path) {
          case "/redirect":
            res.writeHead(302, { Location: `${other}/hop` });
            return res.end();
          case "/sw.js":
            res.setHeader("Content-Type", "text/javascript");
            return res.end(`onfetch = e => {
              if (["/account", "/status"].includes(new URL(e.request.url).pathname))
                e.respondWith(new Response("worker", {headers:{"Content-Type":"text/html"}}));
            }`);
          case "/status":
            return res.end("network");
          case "/image":
            res.setHeader("Content-Type", "image/svg+xml");
            return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="7" height="7"/>');
          case "/script":
            res.setHeader("Content-Type", "text/javascript");
            return res.end("window.scriptLoaded = true");
          case "/file":
            res.setHeader("Content-Disposition", "attachment; filename=report.csv");
            return res.end("report");
          default:
            return res.end(`<link rel="icon" href="data:,"><body>${req.headers.cookie ?? "guest"}`);
        }
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert(address && typeof address !== "string");
      return { server, origin: `https://127.0.0.1:${address.port}` };
    };
    const { server, origin: local } = await start();
    // Shared sessions reject localOrigins. Chromium maps these TEST-NET addresses to loopback.
    const origin = journey ? local.replace("127.0.0.1", "192.0.2.1") : local;
    const other = local.replace("127.0.0.1", journey ? "192.0.2.2" : "frame.localhost");
    const third = origin.replace("127.0.0.1", "assets.localhost");
    const http = origin.replace("https:", "http:");
    const owner = new BrowserWindow({
      show: false,
      focusable: false,
      skipTaskbar: true,
      hiddenInMissionControl: true,
      webPreferences: { partition: "persist:shared-sites", sandbox: true },
    });
    const human = owner.webContents;
    const { session } = human;
    assert(session.isPersistent());
    const pin = (partition: Electron.Session) =>
      partition.setCertificateVerifyProc(({ certificate }, done) =>
        done(new X509Certificate(certificate.data).fingerprint256 === fingerprint ? 0 : -2),
      );
    pin(session);
    const account = `${origin}/account`;
    const body = "document.body.innerText";
    if (journey) {
      // @ts-expect-error Native type stripping requires the explicit TypeScript extension.
      const { driverEndpoint } = await import("./hosted/endpoint.ts");
      // @ts-expect-error Native type stripping requires the explicit TypeScript extension.
      const { fromService, pipeReader } = await import("./driver-pipe.ts");
      app.on("session-created", pin);
      try {
        await human.loadURL(`${origin}/login`);
        await navigate(human, "document.querySelector('button').click()");
        assert.equal(human.getURL(), account);
        assert.match(await human.executeJavaScript(body), /Signed in as Sam/);
        console.log("PASS owner signed in by HTTPS form POST");
        const disturbed = () => fail(Error("Owner tab focused or navigated"));
        human.on("focus", disturbed);
        human.on("did-start-navigation", disturbed);
        const child = spawn(
          join(import.meta.dirname, "../../node_modules/.bin/bun"),
          [join(import.meta.dirname, "shared-journey.ts"), origin, other],
          { stdio: ["ignore", "inherit", "inherit", "pipe"] },
        );
        console.log("Journey PID", child.pid);
        const exited = once(child, "exit");
        const pipe = child.stdio[3] as import("node:stream").Duplex;
        const invalid = () => fail(Error("Journey driver disconnected"));
        const endpoint = driverEndpoint(pipe, invalid, hostedDriver, session);
        pipe.on(
          "data",
          pipeReader(fromService, (line) => assert.equal(line, "ready"), endpoint.receive, invalid),
        );
        pipe.write("test\n");
        try {
          assert.equal((await exited)[0], 0);
        } finally {
          await endpoint.close();
        }
        assert.equal(human.getURL(), account);
        assert(!human.isFocused());
        assert.match(await human.executeJavaScript(body), /Signed in as Sam/);
        assert.match(
          await human.executeJavaScript("fetch('/account').then(r => r.text())"),
          /Signed in as Sam/,
        );
        assert(hits.includes(`${origin}/redirect`));
        assert(!hits.some((url) => url.startsWith(other) || url.endsWith("/logout")));
        assert.deepEqual(BrowserWindow.getAllWindows(), [owner]);
        console.log(
          "PASS no blocked requests reached the fixture, owner still signed in without focus or navigation",
        );
      } finally {
        owner.destroy();
        server.close();
      }
      return;
    }
    const alternate = await start();
    const localOrigins = [origin, other, third, alternate.origin, http];
    const status = "fetch('/status').then(r => r.text())";
    const checkOwner = async () => {
      assert.equal(human.getURL(), account);
      assert.equal(await human.executeJavaScript(body), "worker");
      assert.equal(await human.executeJavaScript(status), "worker");
      assert.equal(await human.executeJavaScript("document.cookie"), "member=Sam");
      assert.equal(await human.executeJavaScript("localStorage.marker"), "owner");
    };
    await human.loadURL(origin);
    await human.executeJavaScript(`(async () => {
      document.cookie="member=Sam; Secure; Path=/";
      localStorage.marker="owner";
      await navigator.serviceWorker.register("/sw.js");
      await navigator.serviceWorker.ready;
    })()`);
    await human.loadURL(account);
    await checkOwner();
    const open = async () => {
      const directory = join(root, crypto.randomUUID());
      const driver = hostedDriver(directory, { localOrigins }, session);
      assert(driver.allowOrigin);
      const blocked: unknown[] = [];
      const existing = new Set(webContents.getAllWebContents());
      const page = await driver.openPage((event) => {
        if (event.type === "siteBlocked") blocked.push(event);
      });
      const wc = webContents.getAllWebContents().find((tab) => !existing.has(tab));
      assert(wc && wc.session === session);
      const go = (url: string) => page.execute(0, { kind: "goto", url });
      const checkBlocked = (origin: string) =>
        assert.deepEqual(blocked.splice(0), [{ type: "siteBlocked", origin }]);
      return {
        directory,
        page,
        wc,
        go,
        claim: (id: string) => driver.openPage(() => {}, undefined, undefined, id),
        checkBlocked,
        blocked,
        allow: driver.allowOrigin,
        close: driver.close,
      };
    };
    const a = await open();
    const b = await open();
    const run = (script: string) => a.wc.executeJavaScript(script, true);
    const denied = /BLOCKED_BY_CLIENT/;
    try {
      await assert.rejects(a.go(account), denied);
      a.checkBlocked(origin);
      await a.allow(origin);
      assert(!hits.includes(account));
      await a.go(account);
      assert.equal(await run(body), "member=Sam");
      assert.equal(await run(status), "network");
      await run("console.log('private shared page message')");
      const empty = { console: [], errors: [], network: [], downloads: [] };
      assert.deepEqual(await a.page.diagnostics(), empty);
      assert.equal(hits.filter((url) => url === account).length, 1);
      assert(hits.includes(`${origin}/status`));
      await checkOwner();
      console.log("PASS owner worker, agent network document and fetch, shared cookie");
      // The owner worker can serve /account without a network request. The
      // provisional child must remain empty even while that worker is active.
      await run(`document.body.insertAdjacentHTML("beforeend",
        '<button data-testid="popup" onclick="window.child=window.open(\\'/account\\')">Continue</button>')`);
      const view = await a.page.execute(0, { kind: "snapshot" });
      assert(view && typeof view === "object" && "elements" in view);
      const ref = view.elements.find((e) => e.testId === "popup")?.ref;
      assert(ref);
      const scope = { native: { id: "popup:shared", check() {} }, popup: "" };
      await a.page.inspectClick(0, ref);
      await a.page.activate(0, ref, undefined, undefined, scope);
      assert.equal(scope.popup, account);
      const child = await a.claim(scope.native.id);
      assert.equal(await run("child.location.href"), "about:blank");
      assert.equal(hits.filter((url) => url === account).length, 1);
      await child.execute(0, { kind: "goto", url: account });
      assert.equal(await run("child.document.body.innerText"), "member=Sam");
      assert.equal(hits.filter((url) => url === account).length, 2);
      assert.deepEqual(await child.diagnostics(), empty);
      await child.close();
      await checkOwner();
      console.log("PASS shared popup waits for approval and bypasses the owner's worker");
      console.log(
        "Agent page worker registration",
        await run(`
        navigator.serviceWorker.register('/sw.js', {scope:'/agent/'})
          .then(r => r.scope, e => e.name)`),
      );
      await assert.rejects(b.go(account), denied);
      b.checkBlocked(origin);
      await b.allow(other);
      await b.go(`${other}/sibling`);
      await assert.rejects(a.go(`${alternate.origin}/port`), denied);
      a.checkBlocked(alternate.origin);
      await assert.rejects(a.go(`${http}/scheme`), denied);
      assert.deepEqual(a.blocked, []);
      await assert.rejects(a.go(`${origin}/redirect`), denied);
      a.checkBlocked(other);
      assert(hits.includes(`${origin}/redirect`));
      for (const script of [
        `location.href = "${other}/script-navigation"`,
        `const link = document.createElement("a"); link.href = "${other}/click"; link.click()`,
      ]) {
        await a.go(account);
        await run(`{ ${script}; }`);
        await until(() => a.blocked.length > 0 && !a.wc.isLoading());
        a.checkBlocked(other);
      }
      await a.go(account);
      await run(
        `{ const f = document.createElement('iframe'); f.src='${other}/blocked-frame'; document.body.append(f) }`,
      );
      await until(() => a.blocked.length > 0);
      a.checkBlocked(other);
      assert.equal(await run(body), "member=Sam");
      await a.allow(other);
      const frame = await addFrame(a.wc, `${other}/allowed-frame`);
      assert.equal(await frame.executeJavaScript(body), "guest");
      assert.deepEqual(
        await run(`(async () => {
        const img = new Image(); img.src='${third}/image'; await img.decode();
        await new Promise((resolve, reject) => {
          const script=document.createElement("script"); script.src='${third}/script';
          script.onload=resolve; script.onerror=reject; document.body.append(script);
        });
        return [img.naturalWidth, window.scriptLoaded, await fetch('${third}/status').then(r => r.text())];
      })()`),
        [7, true, "network"],
      );
      let ownerDownloads = 0;
      ownerHandlers(session).download = (event) => {
        ownerDownloads++;
        event.preventDefault();
      };
      const cancelled = new Promise<boolean>((resolve) => {
        session.once("will-download", (event, _item, wc) => {
          resolve(wc === a.wc && event.defaultPrevented);
          event.preventDefault(); // No save dialog even on regression.
        });
      });
      await run(
        `{ const link = document.createElement('a'); link.href='${other}/file'; link.click() }`,
      );
      assert(await cancelled);
      assert.equal(await run(status), "network");
      assert.equal(ownerDownloads, 0);
      assert.deepEqual(await a.page.diagnostics(), empty);
      // Chromium may stage bytes in a temporary file before will-download.
      await until(() => readdirSync(fallback).length === 0);
      assert.deepEqual(readdirSync(a.directory), []);
      assert.deepEqual(readdirSync(fallback), []);
      let previousId: string | undefined;
      for (const href of ["'/file'", "URL.createObjectURL(new Blob(['report']))"]) {
        const done = new Promise<void>((resolve, reject) => {
          session.once("will-download", (event, item, wc) => {
            if (event.defaultPrevented || !item.getSavePath()) {
              event.preventDefault();
              return reject(Error(`No private save for ${href}`));
            }
            assert.equal(wc, a.wc);
            assert.equal(item.getInitiatorOrigin(), origin);
            assert.deepEqual(item.getURLChain(), [item.getURL()]);
            item.once("done", (_, state) =>
              state === "completed" ? resolve() : reject(Error(state)),
            );
          });
        });
        await run(
          `{ const a=document.createElement('a'); a.href=${href}; a.download='report.csv'; a.click() }`,
        );
        await done;
        const log = await a.page.diagnostics();
        const id = log?.downloads?.at(-1)?.downloadId;
        assert(id);
        assert.notEqual(id, previousId);
        previousId = id;
        const file = a.page.download?.(id);
        assert(file && "directory" in file && typeof file.directory === "string");
        assert.equal(file.origin, origin);
        assert.equal(dirname(file.directory), a.directory);
        assert.equal(readFileSync(join(file.directory, file.guid), "utf8"), "report");
        assert.deepEqual(log, { ...empty, downloads: log?.downloads });
        assert.deepEqual(await b.page.diagnostics(), empty);
      }
      assert.equal(ownerDownloads, 0);
      assert.equal(await run(status), "network");
      assert.deepEqual(a.blocked, []);
      await a.close();
      assert(a.wc.isDestroyed());
      await b.go(`${other}/still-allowed`);
      await assert.rejects(b.go(account), denied);
      b.checkBlocked(origin);
      await checkOwner();
      for (const path of ["hop", "script-navigation", "click", "blocked-frame"])
        assert(!hits.includes(`${other}/${path}`), path);
      assert(!hits.includes(`${alternate.origin}/port`));
      console.log(
        "PASS exact sites, redirects, scripts, clicks, frames, resources, downloads and isolation",
      );
    } finally {
      await Promise.all([a.close(), b.close()]);
      owner.destroy();
      server.close();
      alternate.server.close();
    }
    return;
  }
  if (process.argv.includes("--driver")) {
    // @ts-expect-error Native type stripping requires the explicit TypeScript extension.
    const { checkDriver } = await import("./hosted/driver-cases.ts");
    hooks.deregister();
    assert(url);
    await checkDriver(root, url, until);
    assert.deepEqual(readdirSync(root), []);
    assert.equal(BrowserWindow.getAllWindows().length, 0);
    return;
  }
  hooks.deregister();
  assert(url);
  const create = (options?: import("./hosted/network").NetworkOptions) =>
    createHostedSession(join(root, crypto.randomUUID()), options);
  if (process.argv.includes("--shared-host")) {
    // @ts-expect-error Native type stripping requires the explicit TypeScript extension.
    const { ownerHandlers } = await import("./request-router.ts");
    // @ts-expect-error Native type stripping requires the explicit TypeScript extension.
    const { paste } = await import("./hosted/clipboard.ts");
    const owner = new BrowserWindow({
      show: false,
      focusable: false,
      skipTaskbar: true,
      hiddenInMissionControl: true,
      webPreferences: { partition: "persist:shared-smoke", sandbox: true },
    });
    const wc = owner.webContents;
    const { session } = wc;
    assert(session.isPersistent());
    const handlers = ownerHandlers(session);
    const ownerPopups: string[] = [];
    wc.setWindowOpenHandler(({ url }) => {
      ownerPopups.push(url);
      return { action: "deny" };
    });
    let requested = false;
    handlers.check = (page, kind) => {
      if (!page) return false;
      assert.equal(page, wc);
      return kind === "persistent-storage";
    };
    handlers.request = (page, kind, done) => {
      assert.equal(page, wc);
      if (kind === "persistent-storage") requested = true;
      done(kind === "persistent-storage");
    };
    const path = join(root, "owner.txt");
    let completed = 0;
    handlers.download = (_, item, page) => {
      assert.equal(page, wc);
      item.setSavePath(path);
      item.once("done", (_, state) => {
        assert.equal(state, "completed");
        completed++;
      });
    };
    await signIn(wc, "member");
    await wc.executeJavaScript("localStorage.test = 'owner'");
    const host = () =>
      createHostedSession(join(root, crypto.randomUUID()), { localOrigins: [url] }, session);
    const a = host(),
      b = host();
    const left = (await a.openPage()).webContents,
      right = (await b.openPage()).webContents;
    const signedIn = async (page: WebContents) => {
      await page.loadURL(`${url}/auth/account`);
      assert.equal(
        await page.executeJavaScript("get('identity').textContent"),
        "Signed in as member",
      );
    };
    await signedIn(left);
    for (const page of [wc, left, right]) {
      const human = page === wc;
      const run = (code: string) => page.executeJavaScript(code, true);
      assert.equal(page.session, session);
      assert.equal(page.audioMuted, !human);
      const win = BrowserWindow.fromWebContents(page);
      assert(win && !win.isVisible() && !win.isFocusable() && !win.isFocused());
      await page.loadURL(`${url}/files`);
      assert.equal(
        await run("navigator.permissions.query({name:'persistent-storage'}).then(p=>p.state)"),
        human ? "granted" : "denied",
      );
      assert.equal(await run("navigator.storage.persist()"), human);
      assert.equal(await run("document.pictureInPictureEnabled"), human);
      assert.deepEqual(await run("['usb','hid','serial'].map(k=>k in navigator)"), [
        human,
        human,
        human,
      ]);
      assert.equal(await run("document.featurePolicy.allowsFeature('display-capture')"), human);
      assert.equal(
        await run("typeof Object.getOwnPropertyDescriptor(Navigator.prototype,'clipboard').get"),
        human ? "function" : "undefined",
      );
      await run("get('attachment').click()");
    }
    assert(requested, "owner permission request reached its handler");
    await until(
      () =>
        completed === 1 &&
        [a, b].every((h) => h.downloads.length === 1 && h.downloads[0]?.state === "completed"),
    );
    for (const page of [left, right]) {
      await page.loadURL(`${url}/media`);
      assert(await page.executeJavaScript("Object.isFrozen(navigator.clipboard)"));
      await page.executeJavaScript(`navigator.clipboard.writeText('${page.id}')`);
    }
    const checkPaste = async (page: WebContents) => {
      const { result } = await page.debugger.sendCommand("Runtime.evaluate", {
        expression: "clipboard.value=''; clipboard.focus(); clipboard",
      });
      const { node } = await page.debugger.sendCommand("DOM.describeNode", {
        objectId: result.objectId,
      });
      await paste({ webContents: page }, node.backendNodeId);
      assert.equal(await page.executeJavaScript("clipboard.value"), String(page.id));
    };
    await checkPaste(left);
    await assert.rejects(paste({ webContents: wc }, 1), /focused editable/);
    await left.loadURL(`${url}/popup`);
    assert(await left.executeJavaScript("window.open('/article') === null", true));
    assert.deepEqual(ownerPopups, []);
    assert(await wc.executeJavaScript("window.open('/article') === null", true));
    assert.deepEqual(ownerPopups, [`${url}/article`]);
    await left.executeJavaScript("get('beforeunload').click()", true);
    await navigate(left, "get('leave').click()");
    assert.equal(left.getURL(), `${url}/article`);
    await a.destroy();
    assert(left.isDestroyed() && !right.isDestroyed());
    await checkPaste(right);
    await b.destroy();
    assert(right.isDestroyed() && !wc.isDestroyed());
    await signedIn(wc);
    assert.equal(await wc.executeJavaScript("localStorage.test"), "owner");
    assert.equal(readFileSync(path, "utf8"), "Station report\n");
    assert.deepEqual(readdirSync(root), ["owner.txt"]);
    assert.deepEqual(readdirSync(fallback), []);
    owner.destroy();
    console.log("PASS shared login, owner data, permissions, downloads, headers and clipboards");
    return;
  }
  if (process.argv.includes("--request-router")) {
    // @ts-expect-error Native type stripping requires the explicit TypeScript extension.
    const { filterRequests } = await import("./request-router.ts");
    // @ts-expect-error Native type stripping requires the explicit TypeScript extension.
    const { restrictNetwork } = await import("./hosted/network.ts");
    // @ts-expect-error Native type stripping requires the explicit TypeScript extension.
    const { defaults } = await import("./model.ts");
    // @ts-expect-error Native type stripping requires the explicit TypeScript extension.
    const { buildBlocker } = await import("./blocking.ts");
    const window = () =>
      new BrowserWindow({
        show: false,
        focusable: false,
        webPreferences: { partition: "persist:pages", sandbox: true },
      });
    const owner = window();
    const agent = window();
    const wc = owner.webContents;
    const { session } = wc;
    assert.equal(session, agent.webContents.session);
    const blocker = buildBlocker("/sponsored/banner/", "||metrics.example.net^");
    let blocked = 0;
    let upgrade = "";
    filterRequests(
      { session, prefs: defaults, allowedHttp: new Set(), exemptHosts: new Set() },
      new WeakMap([[wc, { onBlock: () => blocked++ }]]),
      new WeakMap([
        [
          wc,
          (_, secure) => {
            upgrade = secure;
          },
        ],
      ]),
      () => blocker,
    );
    // Exercise the hosted network installer only. No shared mode or account access.
    restrictNetwork(session, {}).register(agent.webContents);
    // The fixture resolver rejects external hosts. Check which URL actually failed.
    await assert.rejects(wc.loadURL("http://upgrade.browzer.test/"), {
      url: "https://upgrade.browzer.test/",
      code: "ERR_NAME_NOT_RESOLVED",
    });
    assert.equal(upgrade, "https://upgrade.browzer.test/");
    await wc.loadURL(url);
    const fetchPath = (path: string) =>
      wc.executeJavaScript(`fetch("${path}").then(() => true, () => false)`);
    assert.equal(await fetchPath("/app.js"), true);
    assert.equal(await fetchPath("/sponsored/banner/ad.js"), false);
    assert.equal(blocked, 1);
    await assert.rejects(agent.webContents.loadURL(url), /BLOCKED_BY_CLIENT/);
    const isolated = create({ localOrigins: [url] });
    const page = (await isolated.openPage()).webContents;
    assert.notEqual(page.session, session);
    await page.loadURL(url);
    await assert.rejects(page.loadURL(crossSite), /BLOCKED_BY_CLIENT/);
    await isolated.destroy();
    agent.destroy();
    owner.destroy();
    console.log(
      "PASS owner upgrade and blocking, shared-session routing and isolated hosted policy",
    );
    return;
  }
  const policy = () => {
    const directory = join(root, crypto.randomUUID());
    return checkPolicy(
      createHostedSession(directory, { localOrigins: [url, crossSite] }),
      directory,
    );
  };
  if (process.argv.includes("--policy")) {
    await policy();
    await checkSitePolicy(create);
    assert.deepEqual(readdirSync(root), []);
    assert.deepEqual(readdirSync(fallback), []);
    return;
  }
  const drafts = () => checkDrafts(() => create({ localOrigins: [url] }));
  if (process.argv.includes("--drafts")) {
    await drafts();
    assert.deepEqual(readdirSync(root), []);
    assert.deepEqual(readdirSync(fallback), []);
    return;
  }
  assert.throws(() => createHostedSession("relative"), /absolute/);
  assert.throws(() => createHostedSession(root), /EEXIST/);
  const a = create({ localOrigins: [url, crossSite, String(process.env.BROWZER_SOURCE)] });
  const b = create({ localOrigins: [url] });
  const first = await a.openPage();
  const wc = first.webContents;
  const win = BrowserWindow.fromWebContents(wc);
  assert(win);
  const run = (script: string) => wc.executeJavaScript(script, true);
  assert(wc.debugger.isAttached(), "Debugger must be attached before site navigation");
  assert(!win.isFocusable() && !win.isFullScreenable());
  assert(win.excludedFromShownWindowsMenu && win.isHiddenInMissionControl());
  assert(wc.audioMuted);
  await wc.loadURL(`${url}/dashboard`);
  assert.equal(
    await run("typeof require + typeof process + typeof window.browzer"),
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
  // @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
  const { checkTakeover } = await import("./hosted/takeover-cases.ts");
  await checkTakeover(first, until, unchanged);
  const editor = await addFrame(wc, `${crossSite}/form`);
  const { generation } = await first.takeover();
  await editor.executeJavaScript(
    `const note=document.createElement("div");note.contentEditable="true";document.body.append(note);note.focus();window.blurs=0;note.onblur=()=>blurs++;void 0`,
  );
  await first.humanInput({ kind: "text", text: "Private field" }, generation);
  await first.humanInput({ kind: "text", text: " note" }, generation);
  assert.equal(await editor.executeJavaScript("blurs"), 0);
  assert.equal(await editor.executeJavaScript("note.innerText"), "Private field note");
  await run("get('error').textContent='Public copy: Private field note'");
  await first.handback(generation);
  console.log(
    "Renderer document focus after handback",
    await run("document.hasFocus()"),
    await editor.executeJavaScript("document.hasFocus()"),
  );
  assert(!wc.isFocused() && !win.isFocused());
  assert(!win.isVisible());
  const edited = await first.snapshot();
  assert.match(edited.text, /Public copy: …/);
  assert.doesNotMatch(JSON.stringify(edited), /Private field note/);
  console.log("PASS cross-site contenteditable masking and hidden handback");

  const sibling = (await a.openPage()).webContents;
  const other = (await b.openPage()).webContents;
  const human = new BrowserWindow({
    show: false,
    focusable: false,
    skipTaskbar: true,
    hiddenInMissionControl: true,
    webPreferences: { partition: "persist:human", sandbox: true },
  });
  assert(human.webContents.session.isPersistent());
  await human.loadURL(`${url}/dashboard`);
  const fingerprint = "[navigator.webdriver, navigator.userAgent]";
  const baseline = await human.webContents.executeJavaScript(fingerprint);
  assert.equal(baseline[0], false);
  assert.deepEqual(await run(fingerprint), baseline);
  console.log("PASS webdriver remains false and user agent unchanged");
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
  await checkFiles(a);
  await checkDownloads(a, b, wc, other);
  await wc.loadURL(`${url}/media`);
  assert.equal(await run("document.hasFocus()"), false);
  await checkClipboard(wc, sibling, other, human.webContents);
  console.log("PASS refused UI, external protocols and permissions, ordinary link works");

  await run("get('audio').loop = true; get('audio').play()");
  assert(await run("!get('audio').paused"));
  assert(wc.audioMuted && !human.webContents.audioMuted);
  console.log("PASS mute state during playback: hosted page muted, human-like page unmuted");
  await checkObservations(first, baseline);
  // @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
  const { exercise } = await import("./hosted/action-cases.ts");
  let info: unknown;
  await exercise(
    url,
    first.snapshot,
    async (action) => {
      if (action.kind === "click") info = await first.clickTarget(action.ref);
      return first.act(action);
    },
    (code) => wc.executeJavaScript(code),
    () => info,
  );
  const related = (await first.snapshot()).elements.find((el) => el.testId === "related");
  assert(related);
  await wc.executeJavaScript(
    "get('related').onmouseenter = function(){this.href='#changed'}; void 0",
  );
  await assert.rejects(first.act({ kind: "click", ref: related.ref }), { code: "stale" });
  assert.equal(wc.getURL(), `${url}/article#findings`);

  await wc.loadURL(`${url}/popup`);
  assert.equal(await attempt("beforeunload"), "armed");
  const renderers = app
    .getAppMetrics()
    .filter((p) => p.type === "Tab")
    .map((p) => p.pid);
  assert(renderers.includes(wc.getOSProcessId()));
  mark("destroy first");
  const slow = a.downloads[4];
  await first.destroy();
  assert.equal(slow?.state, "cancelled");
  assert.equal(a.downloads.length, 0);
  assert(wc.isDestroyed());
  assert.equal(
    await sibling.executeJavaScript("get('identity').textContent"),
    "Signed in as member",
  );
  const partition = sibling.session;
  mark("destroy A");
  await a.destroy();
  mark("cleared A");
  await assert.rejects(a.openPage(), /closed/);
  assert.deepEqual(await partition.cookies.get({}), []);
  assert(sibling.isDestroyed() && !other.isDestroyed());
  mark("destroy B");
  await b.destroy();
  mark("cleared B");
  assert(other.isDestroyed() && !human.isDestroyed());
  human.destroy();
  // The cross-site media renderer can linger for 10 s and leave app metrics before OS exit.
  function running(pid: number) {
    try {
      return process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      return false;
    }
  }
  for (let i = 0; i < 240 && renderers.some(running); i++) await delay(50);
  assert.equal(BrowserWindow.getAllWindows().length, 0);
  for (const pid of renderers) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert(!app.getAppMetrics().some((p) => p.type === "Tab"));
  console.log(Date.now(), "PASS teardown, exited renderers", renderers);
  await policy();
  await checkNetwork(create);
  await drafts();
  assert.deepEqual(readdirSync(root), []);
  assert.deepEqual(readdirSync(fallback), []);
  console.log("PASS cancelled slow download and removed private directories");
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
