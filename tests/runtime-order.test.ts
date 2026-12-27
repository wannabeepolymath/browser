import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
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

test("repeat takeover during key release keeps the new human in control", async () => {
  const { s, id, page, held } = await visit('<input onkeyup="hold()">');
  const { generation } = await s.takeover(id);
  await page.locator("input").focus();
  await s.humanInput(id, { kind: "keyDown", key: "Shift" }, generation);
  const back = s.handback(id, generation).catch((e) => e);
  await held;
  const next = s.takeover(id);
  release();
  expect(await back).toMatchObject({ code: "stale" });
  expect(await next).toEqual({ generation: generation + 1, settled: true });
  expect(s.state).toBe("running");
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

test("closing during handle disposal preserves a completed approved click", async () => {
  const { s, c, page, approve } = await visit(button);
  let title: string | undefined;
  onHandle(page, (node) => {
    const dispose = node.dispose.bind(node);
    node.dispose = async () => {
      title = await page.title();
      if (title === "1") await s.close();
      await dispose();
    };
  });
  const { go } = await approve();
  const result = await c.click(go).catch((e) => e);
  expect({ title, result, state: s.state }).toEqual({
    title: "1",
    result: undefined,
    state: "cancelled",
  });
});

test("a granted click excludes a sibling after classification and before its effect", async () => {
  let first = true;
  const { s, c, page, url, held } = await visit(button, {
    classifyClick: () => {
      if (first) {
        first = false;
        void page.evaluate("hold()");
      }
      return "granted";
    },
  });
  const other = client(s, await s.open(), agent);
  await other.goto(url);
  const go = (await other.observe())("go");
  const click = c.click((await c.observe())("go"));
  await held;
  const second = await other.click(go).catch((e) => e);
  release();
  await click;
  expect(await page.title()).toBe("1");
  expect(await page.context().pages()[1]?.title()).toBe("");
  expect(second).toMatchObject({ code: "closed" });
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
  expect(await Promise.race([wait, Bun.sleep(1000)])).toBeInstanceOf(Error);
});

test("a queued forced handback suppresses file chooser requests", async () => {
  const requests: string[] = [];
  const { s, id, c, page } = await visit('<input type="file">', {
    onFileChooser: (req) => requests.push(req.id),
  });
  // Keep the tab queue occupied while both synchronous transfers take effect.
  const wait = c.run({ kind: "wait", ms: 1000 });
  await Bun.sleep(0);
  s.transfer(id, "human");
  s.transfer(id, agent);
  const chooser = page.waitForEvent("filechooser");
  await page.evaluate(() => document.querySelector("input")?.click());
  await (await chooser).element().getAttribute("accept");
  await wait;
  expect(requests).toHaveLength(0);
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
    '<button data-testid="go" onclick="fetch(\'/send\')">Send</button>',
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
  expect(s.state).toBe("running");
  remove = false;
  await page.evaluate("document.body.append(saved)");
  await expect(c.click(go)).rejects.toMatchObject({ code: "approval_required" });
  expect(s.pending).toEqual(review);
  expect(sent).toHaveLength(0);
}, 15000);

test.todo("handback hides a human select value copied by a change handler", async () => {
  const { s, id, page } =
    await visit(`<select onchange="document.querySelector('p').textContent=this.value">
    <option>One</option><option value="private-28">Two</option></select><p></p>`);
  const { generation } = await s.takeover(id);
  const point = { x: 12, y: 15 };
  const options = await s.humanInput(id, { kind: "options", ...point }, generation);
  if (!options?.[1]) throw Error("Missing choice");
  await s.humanInput(
    id,
    { kind: "select", menuId: options[1].menuId, index: 1, ...point },
    generation,
  );
  expect(await page.locator("p").innerText()).toBe("private-28");
  const back = client(s, id, agent, await s.handback(id, generation));
  expect(JSON.stringify(await back.run({ kind: "snapshot" }))).not.toContain("private-28");
  expect(await back.text()).not.toContain("private-28");
  await expect(back.run({ kind: "screenshot" })).rejects.toMatchObject({ code: "denied" });
});
