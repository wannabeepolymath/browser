import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { codeOf } from "../apps/service/tasks";
import { type AgentSession, type Options, Runtime } from "../packages/browser-runtime";
import { Scheduler } from "../packages/core";
import { client } from "./client";

const agent = { id: "owner" };
const scheduler = new Scheduler({ screenshots: 1 });
let runtime: Runtime, current: AgentSession | undefined;
let server: ReturnType<typeof Bun.serve>, release: () => void;
beforeAll(async () => {
  runtime = await Runtime.launch(scheduler);
});
afterEach(async () => {
  release();
  await current?.close();
  current = undefined;
  await server.stop(true);
});
afterAll(async () => {
  await runtime?.close();
});

const button = '<button data-testid="go" onclick="document.title+=1">Send</button>';
async function visit(html: string, options: Options = {}) {
  const held = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  release = resume.resolve;
  const sent: string[] = [];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/hold") {
        held.resolve();
        await resume.promise;
        return new Response("ok");
      }
      if (path === "/send") sent.push(req.method);
      return new Response(
        `<script>function hold() {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", "/hold", false);
        xhr.send();
      }</script>${html}`,
        { headers: { "Content-Type": "text/html" } },
      );
    },
  });
  const url = server.url.origin;
  const s = await runtime.session(agent, { localOrigins: [url], ...options });
  current = s;
  const id = await s.open(),
    c = client(s, id, agent);
  await c.goto(url);
  // biome-ignore lint/complexity/useLiteralKeys: independent browser observations in tests
  const [page] = s["context"].pages();
  if (!page) throw Error("Missing page");

  // Synchronous XHR holds the renderer. Bun.sleep(0) drains host queue admission
  // while the page is still blocked, without racing the speed of Chromium.
  const block = async () => {
    const done = page.evaluate("hold()");
    await held.promise;
    return async () => {
      release();
      await done;
    };
  };
  async function approve() {
    const go = (await c.observe())("go");
    await expect(c.click(go)).rejects.toMatchObject({ code: "approval_required" });
    const review = s.pending;
    if (!review) throw Error("Missing review");
    s.approve(review, Date.now() + 15000);
    return { review, go };
  }
  return { s, id, c, page, approve, url, block, held: held.promise, sent };
}

for (const reason of ["abort", "sibling review"]) {
  test(`a fill still resolving its target stops on ${reason}`, async () => {
    const { s, id, page, c, block, url } = await visit(`<input data-testid="name">${button}`);
    const ref = await c.observe();
    const resume = await block();
    const cancel = new AbortController();
    const action = { kind: "fill", ref: ref("name"), value: "late" };
    const fill = s.run(agent, { tabId: id, generation: 0, action }, cancel.signal).catch((e) => e);
    await Bun.sleep(0);
    if (reason === "abort") cancel.abort();
    else {
      const other = client(s, await s.open(), agent);
      await other.goto(url);
      await expect(other.click((await other.observe())("go"))).rejects.toMatchObject({
        code: "approval_required",
      });
      expect(s.state).toBe("waiting_approval");
    }
    await resume();
    const result = await fill;
    expect(await page.locator("input").inputValue()).toBe("");
    expect(result).toMatchObject(reason === "abort" ? { name: "AbortError" } : { code: "closed" });
  });
}

test("repeat takeover just after an empty handback keeps the session alive", async () => {
  const { s, id, page } = await visit("<input>");
  const { generation } = await s.takeover(id);
  await page.locator("input").focus();
  const back = s.handback(id, generation).catch((e) => e);
  await Promise.resolve();
  const next = s.takeover(id);
  expect(await back).toMatchObject({ code: "stale" });
  expect(await next).toEqual({ generation: generation + 1, settled: true });
  expect(s.state).toBe("running");
  await s.humanInput(id, { kind: "text", text: "current" }, generation + 1);
  expect(await page.locator("input").inputValue()).toBe("current");
});

test("repeat takeover during key release drains all held keys and buttons", async () => {
  const { s, id, page, held } = await visit(`<input>
    <script>
      addEventListener("keyup", e => {
        document.title += e.key + ",";
        if (e.key === "Shift") hold();
      });
      addEventListener("mouseup", e => document.title += e.button + ",");
      addEventListener("mousemove", e => {
        document.body.dataset.move = [e.shiftKey, e.ctrlKey, e.buttons].join();
      });
    </script>`);
  const { generation } = await s.takeover(id);
  for (const key of ["Shift", "Control"])
    await s.humanInput(id, { kind: "keyDown", key }, generation);
  await s.humanInput(id, { kind: "down", x: 20, y: 15 }, generation);
  const back = s.handback(id, generation).catch((e) => e);
  await held;
  const next = s.takeover(id);
  release();
  expect(await back).toMatchObject({ code: "stale" });
  expect(await next).toEqual({ generation: generation + 1, settled: true });
  expect(s.state).toBe("running");
  expect((await page.title()).split(",").filter(Boolean).sort()).toEqual(["0", "Control", "Shift"]);
  await s.humanInput(id, { kind: "move", x: 40, y: 15 }, generation + 1);
  expect(await page.locator("body").getAttribute("data-move")).toBe("false,false,0");
  await page.locator("input").focus();
  await s.humanInput(id, { kind: "text", text: "current" }, generation + 1);
  expect(await page.locator("input").inputValue()).toBe("current");
});

test("repeat takeover supersedes text still marking the focused field", async () => {
  const { s, id, page, block } = await visit("<input>");
  const { generation } = await s.takeover(id);
  await page.locator("input").focus();
  const resume = await block();
  const edit = s.humanInput(id, { kind: "text", text: "late" }, generation).catch((e) => e);
  await Bun.sleep(0);
  const next = s.takeover(id);
  await resume();
  await next;
  const result = await edit;
  expect(await page.locator("input").inputValue()).toBe("");
  expect(result).toMatchObject({ code: "stale" });
  expect(await Promise.resolve().then(() => s.diagnostics(id))).toBeDefined();
});

// A page cannot observe ownerFrame or disposal. Wrap only this page's resolved handles.
type Page = Awaited<ReturnType<typeof visit>>["page"];
type Locator = ReturnType<Page["getByRef"]>;
type Handle = Awaited<ReturnType<Locator["elementHandle"]>>;
function onHandle(page: Page, hook: (node: Handle) => void) {
  const byRef = page.getByRef.bind(page);
  page.getByRef = (...args) => {
    const locator = byRef(...args);
    const resolve = locator.elementHandle.bind(locator);
    locator.elementHandle = async (...options) => {
      const node = await resolve(...options);
      hook(node);
      return node;
    };
    return locator;
  };
}

function onDispose(page: Page, hook: () => Promise<void>) {
  onHandle(page, (node) => {
    const dispose = node.dispose.bind(node);
    node.dispose = async () => {
      await hook();
      await dispose();
    };
  });
}

for (const [kind, target] of [
  ["browse", "iframe"],
  ["granted", "iframe"],
  ["approved", "iframe"],
  ["browse", "main frame"],
  ["approved", "main frame"],
] as const) {
  const outcome = target === "iframe" ? "runs" : "is stale";
  test(`${kind} click ${outcome} when the ${target} changes fragment during classification`, async () => {
    let navigate: (() => Promise<void>) | undefined;
    let navigation: Promise<void> | undefined;
    const { s, c, page, approve } = await visit(`${button}<iframe srcdoc="Child"></iframe>`, {
      classifyClick: () => {
        navigation ??= navigate?.();
        return kind === "approved" ? "submit" : kind;
      },
    });
    const main = page.mainFrame();
    const frame = target === "iframe" ? main.childFrames()[0] : main;
    if (!frame) throw Error("Missing iframe");
    const original = page.url();
    const ref = kind === "approved" ? (await approve()).go : (await c.observe())("go");
    navigate = () =>
      frame.evaluate(() => {
        location.hash = "changed";
      });
    const result = await c.click(ref).catch((e) => e);
    await navigation;
    expect(new URL(frame.url()).hash).toBe("#changed");
    expect(s.state).toBe("running");
    expect(s.pending).toBeUndefined();
    if (target === "main frame") {
      expect(result).toMatchObject({ code: "stale" });
      expect(await page.title()).toBe("");
      return;
    }
    expect(page.url()).toBe(original);
    expect(result).toBeUndefined();
    expect(await page.title()).toBe("1");
    if (kind === "approved") {
      // The iframe navigation expired the snapshot. A second click needs a new approval.
      const next = (await c.observe())("go");
      await expect(c.click(next)).rejects.toMatchObject({ code: "approval_required" });
      expect(await page.title()).toBe("1");
    }
  });
}

for (const abort of [true, false]) {
  const outcome = abort ? "cancelled on abort at handle resolution" : "denied without abort";
  test(`external link is ${outcome}`, async () => {
    const { s, id, c, page } = await visit(
      '<a data-testid="go" href="mailto:test@example.invalid" onclick="document.title+=1">Contact</a>',
    );
    const cancel = new AbortController();
    if (abort) onHandle(page, () => cancel.abort());
    const action = { kind: "click", ref: (await c.observe())("go") };
    const result = await s
      .run(agent, { tabId: id, generation: 0, action }, cancel.signal)
      .catch((e) => e);
    expect(cancel.signal.aborted).toBe(abort);
    expect(await page.title()).toBe("");
    expect(result).toBeInstanceOf(Error);
    expect(codeOf(result)).toBe(abort ? "cancelled" : "permission_denied");
    expect(result).toMatchObject(abort ? { name: "AbortError" } : { code: "denied" });
  });
}

for (const stage of ["initial", "refreshed"]) {
  test(`closing a tab during ${stage} review disposal leaves siblings usable`, async () => {
    const { s, id, c, page, url, approve } = await visit(
      '<a data-testid="go" href="/first" onmouseenter="this.href=\'/send\';document.title=1">Go</a>',
    );
    const sibling = client(s, await s.open(), agent);
    await sibling.goto(url);
    onDispose(page, async () => {
      if (stage === "initial" || (await page.title()) === "1") await s.closeTab(id);
    });
    const go = stage === "initial" ? (await c.observe())("go") : (await approve()).go;
    await expect(c.click(go)).rejects.toBeInstanceOf(Error);
    expect(page.isClosed()).toBe(true);
    expect(s.pending).toBeUndefined();
    expect(s.state).toBe("running");
    expect(await sibling.text()).toBe("Go");
  });
}

test("closing during handle disposal preserves a completed approved click", async () => {
  const { s, c, page, approve } = await visit(button);
  let title: string | undefined;
  onDispose(page, async () => {
    title = await page.title();
    if (title === "1") await s.close();
  });
  const { go } = await approve();
  const result = await c.click(go).catch((e) => e);
  expect({ title, result, state: s.state }).toEqual({
    title: "1",
    result: undefined,
    state: "cancelled",
  });
});

test("closing during disposal after a refused native navigation preserves the denial", async () => {
  const { s, c, page, approve, sent } = await visit(
    '<a data-testid="go" href="/first" onclick="this.href=\'/send\';document.title=1">Go</a>',
  );
  onDispose(page, async () => {
    if ((await page.title()) === "1") await s.close();
  });
  const { go } = await approve();
  await expect(c.click(go)).rejects.toMatchObject({ code: "denied" });
  expect(sent).toHaveLength(0);
  expect(s.state).toBe("cancelled");
});

for (const kind of ["granted", "approved"] as const) {
  test(`${kind} click excludes a sibling after classification and before its effect`, async () => {
    let armed = false;
    const { s, c, page, url, held, approve } = await visit(button, {
      classifyClick: () => {
        if (armed) {
          armed = false;
          void page.evaluate("hold()");
        }
        return kind === "granted" ? "granted" : "submit";
      },
    });
    const other = client(s, await s.open(), agent);
    await other.goto(url);
    const go = (await other.observe())("go");
    const ref = kind === "granted" ? (await c.observe())("go") : (await approve()).go;
    armed = true;
    const click = c.click(ref);
    await held;
    const second = await other.click(go).catch((e) => e);
    release();
    await click;
    expect(await page.title()).toBe("1");
    expect(await page.context().pages()[1]?.title()).toBe("");
    expect(second).toMatchObject({ code: "closed" });
    expect(s.pending).toBeUndefined();
  });
}

for (const kind of ["browse", "granted", "approved"] as const) {
  test(`aborting after classification prevents dispatch of the ${kind} click`, async () => {
    const cancel = new AbortController();
    let armed = false;
    const { s, id, c, page, approve, sent } = await visit(
      `<button data-testid="go" onclick="document.title=1;
        const xhr=new XMLHttpRequest(); xhr.open('POST','/send',false); xhr.send()">Send</button>`,
      {
        classifyClick: () => {
          if (armed) queueMicrotask(() => cancel.abort());
          return kind === "approved" ? "submit" : kind;
        },
      },
    );
    const ref = kind === "approved" ? (await approve()).go : (await c.observe())("go");
    armed = true;
    const action = { kind: "click", ref };
    const result = await s
      .run(agent, { tabId: id, generation: 0, action }, cancel.signal)
      .catch((e) => e);
    expect(sent).toHaveLength(0);
    expect(await page.title()).toBe("");
    expect(result).toMatchObject({ name: "AbortError" });
    expect(s.state).toBe("running");
    // The one-shot approval was spent before the abort. Retrying requires fresh review.
    if (kind === "approved") {
      armed = false;
      await expect(c.click(ref)).rejects.toMatchObject({ code: "approval_required" });
      expect(sent).toHaveLength(0);
    }
  });
}

test("transfer during scoped screenshot disposal returns stale without bytes", async () => {
  const { s, id, c, page } = await visit(button);
  onDispose(page, async () => {
    s.transfer(id, "human");
  });
  const ref = (await c.observe())("go");
  const result = await c.run({ kind: "screenshot", ref }).catch((e) => e);
  expect(s.tabs[0]?.ownership.controller).toBe("human");
  expect(Buffer.isBuffer(result)).toBe(false);
  expect(result).toMatchObject({ code: "stale" });
});

test("aborting during private value inspection returns no screenshot", async () => {
  const { s, id, block } = await visit("<p>Ready</p>");
  const human = await s.takeover(id);
  await s.humanInput(id, { kind: "keyDown", key: "Shift" }, human.generation);
  const generation = await s.handback(id, human.generation);
  await client(s, id, agent, generation).observe();
  const resume = await block();
  const cancel = new AbortController();
  const shot = s
    .run(agent, { tabId: id, generation, action: { kind: "screenshot" } }, cancel.signal)
    .catch((e) => e);
  await Bun.sleep(0);
  cancel.abort();
  await resume();
  expect(Buffer.isBuffer(await shot)).toBe(false);
  expect(await shot).toMatchObject({ name: "AbortError" });
});

test("aborting during approved link frame lookup prevents mouseenter", async () => {
  const { s, id, page, approve } = await visit(
    '<a data-testid="go" href="/send" onmouseenter="document.title=1">Go</a>',
  );
  const cancel = new AbortController();
  onHandle(page, (node) => {
    const owner = node.ownerFrame.bind(node);
    node.ownerFrame = async () => {
      const frame = await owner();
      cancel.abort();
      return frame;
    };
  });
  const { go } = await approve();
  const action = { kind: "click", ref: go };
  await expect(
    s.run(agent, { tabId: id, generation: 0, action }, cancel.signal),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(await page.title()).toBe("");
});

test("closing a tab interrupts its active wait promptly", async () => {
  const { s, id, c } = await visit("Waiting");
  const wait = c.run({ kind: "wait", ms: 2000 }).catch((e) => e);
  await Bun.sleep(50);
  await s.closeTab(id);
  const error = await Promise.race([wait, Bun.sleep(1000)]);
  expect(error).toBeInstanceOf(Error);
  expect(codeOf(error)).toBe("action_failed");
});

test("a queued forced handback cancels choosers and resumes clipboard and diagnostics", async () => {
  const requests: string[] = [];
  const { s, id, c, page } = await visit('<input type="file">', {
    onFileChooser: (req) => requests.push(req.id),
  });
  const input = page.locator("input");
  await input.setInputFiles({
    name: "chosen.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("ok"),
  });
  expect(await input.evaluate((el: HTMLInputElement) => el.files?.length)).toBe(1);
  // Keep the tab queue occupied while both synchronous transfers take effect.
  const wait = c.run({ kind: "wait", ms: 1000 });
  await Bun.sleep(0);
  s.transfer(id, "human");
  s.transfer(id, agent);
  const chooser = page.waitForEvent("filechooser");
  const written = await page.evaluate(async () => {
    document.querySelector("input")?.click();
    console.log("agent resumed");
    return navigator.clipboard.writeText("agent").then(
      () => true,
      () => false,
    );
  });
  await chooser;
  await wait;
  expect(requests).toHaveLength(0);
  const files = await input.evaluate((el: HTMLInputElement) => el.files?.length);
  const logged = (await s.diagnostics(id)).console.some((e) => e.text === "agent resumed");
  expect({ files, written, logged }).toEqual({ files: 0, written: true, logged: true });
});

test("the first snapshot after four queued agent transfers uses the current generation", async () => {
  const { s, id, c } = await visit(button);
  const wait = c.run({ kind: "wait", ms: 200 });
  await Bun.sleep(0);
  let generation = s.transfer(id, "human");
  for (let i = 0; i < 4; i++) generation = s.transfer(id, agent);
  const [, ref] = await Promise.all([wait, client(s, id, agent, generation).observe()]);
  expect(ref("go")).toBeTruthy();
});

test("a scoped screenshot leaves capacity free while resolving its target", async () => {
  const { c, block } = await visit(button);
  const ref = await c.observe();
  const resume = await block();
  const shot = c.run({ kind: "screenshot", ref: ref("go") });
  await Bun.sleep(0);
  const slot = scheduler.screenshots.tryAcquire();
  slot?.();
  await resume();
  expect(Buffer.isBuffer(await shot)).toBe(true);
  expect(slot).toBeDefined();
});

test("a blob document has no HTTP origin for task listings", async () => {
  const { s, id, page } = await visit("Blob");
  await page.goto(
    await page.evaluate(() => URL.createObjectURL(new Blob(["test"], { type: "text/html" }))),
  );
  expect(s.origin(id)).toBeNull();
});

test("a disappearing approved button is stale and its approval is spent", async () => {
  let remove = false;
  const { s, c, page, approve, sent } = await visit(
    '<button data-testid="go" onclick="document.title+=1;fetch(\'/send\')">Send</button>',
    {
      classifyClick: () => {
        if (remove)
          void page.evaluate("window.saved=document.querySelector('button'); saved.remove()");
        return "submit";
      },
    },
  );
  const { review, go } = await approve();
  // A detached ref must time out before we reattach the very same button.
  page.setDefaultTimeout(1000);
  remove = true;
  await expect(c.click(go)).rejects.toMatchObject({ code: "stale" });
  expect(await page.title()).toBe("");
  expect(s.state).toBe("running");
  remove = false;
  await page.evaluate("document.body.append(saved)");
  await expect(c.click(go)).rejects.toMatchObject({ code: "approval_required" });
  expect(s.pending).toEqual(review);
  expect(sent).toHaveLength(0);
}, 15000);
