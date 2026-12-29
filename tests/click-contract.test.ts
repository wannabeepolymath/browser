import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { reviewText } from "../apps/desktop/agent-model";
import { driverClient } from "../apps/desktop/driver-client";
import { fromDesktop, pipeReader } from "../apps/desktop/driver-pipe";
import { startService } from "../apps/service";
import { classifyClick } from "../apps/service/policy";
import { type AgentSession, Runtime } from "../packages/browser-runtime";
import { cleanTable } from "../packages/browser-runtime/isolated";
import { Scheduler } from "../packages/core";
import type { Action, Observation } from "../packages/protocol";
import { type Client, connect } from "../packages/sdk";
import { openStore } from "../packages/storage";
import { client, until } from "./client";
import { startFixtureServer } from "./fixtures/server";

// Run via bun apps/desktop/hosted-smoke.mjs --click-contract.
function hostedContract() {
  const pipe = new Socket({ fd: 3, readable: true, writable: true });
  const probe = new Socket({ fd: 4, readable: true, writable: true });
  const driver = driverClient(pipe);
  pipe.on(
    "data",
    pipeReader(
      fromDesktop,
      (line) => assert.equal(line, "test"),
      driver.receive,
      () => driver.close(),
    ),
  );
  pipe.write("ready\n");
  afterAll(() => {
    driver.close();
    pipe.destroy();
    probe.destroy();
  });
  const replies = createInterface({ input: probe })[Symbol.asyncIterator]();
  async function read(source: string, init = false) {
    probe.write(`${JSON.stringify({ source, init })}\n`);
    const reply = await replies.next();
    if (reply.done) throw Error("Page observation channel closed");
    return JSON.parse(reply.value);
  }
  type Page = ReturnType<AgentSession["context"]["pages"]>[number];
  const evaluate: Page["evaluate"] = (fn: unknown, arg?: unknown) =>
    read(`(${fn})(${JSON.stringify(arg)})`);
  return {
    driver,
    page: {
      addInitScript: (fn: () => void) => read(`(${fn})()`, true),
      evaluate,
    },
  };
}
const hosted = process.env.BROWZER_HOSTED_CONTRACT === "1" ? hostedContract() : undefined;

const agent = { id: "owner" };
const target =
  'data-testid="go" onclick="sessionStorage.handled = Number(sessionStorage.handled || 0) + 1"';
const button = `<button type="button" ${target}>Send</button>`;
const cover = '<div id="cover" style="position:fixed;inset:0"></div>';
type Input = { type: string; time: number };

test("table leaves unrelated cells and exact-match context intact", () => {
  const rows = [["$19.50", "2026-12-01", "ID:48269173"]];
  const table = { columns: [], rows, total: 1, offset: 0, truncated: false };
  expect(cleanTable(table, ["48269173", "\n"], new Map())).toMatchObject({
    rows: [["$19.50", "2026-12-01", "ID:…"]],
  });
});

describe("agent clicks", () => {
  const scheduler = new Scheduler();
  let runtime: Pick<Runtime, "session" | "close">;
  let session: AgentSession | undefined;
  let server: ReturnType<typeof Bun.serve>;

  beforeAll(async () => {
    runtime = hosted
      ? {
          session: Runtime.createSession.bind(Runtime, scheduler, hosted.driver),
          async close() {},
        }
      : await Runtime.launch();
  });
  afterEach(async () => {
    await session?.close();
    await server?.stop(true);
  });
  afterAll(async () => {
    await runtime?.close();
  });

  async function visit(
    html: string,
    mode: "browse" | "granted" | "approved",
    refuse = false,
    viewport?: { width: number; height: number },
  ) {
    const started: string[] = [];
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.startsWith("/pause/")) {
          started.push(path);
          await Bun.sleep(Number(path.slice(7)));
        }
        if (path === "/stream")
          return new Response(
            new ReadableStream({
              async start(c) {
                const html = new TextEncoder();
                c.enqueue(html.encode("<body>Loading"));
                await Bun.sleep(300);
                c.enqueue(html.encode("<h1>Final heading</h1>"));
                c.close();
              },
            }),
            { headers: { "Content-Type": "text/html" } },
          );
        return new Response(path === "/" ? html : path === "/child" ? button : "Done", {
          headers: { "Content-Type": "text/html" },
        });
      },
    });
    const { origin } = server.url;
    const choosers: string[] = [];
    const s = await runtime.session(agent, {
      onFileChooser: ({ id }) => choosers.push(id),
      localOrigins: [origin],
      ...(viewport && { viewport }),
      classifyClick: () => (mode === "approved" ? "send" : mode),
    });
    session = s;
    const id = await s.open();
    const c = client(s, id, agent);
    // biome-ignore lint/complexity/useLiteralKeys: independent browser observations in tests
    const page = hosted?.page ?? s["context"].pages()[0];
    if (!page) throw Error("Missing page");
    // Listen before page scripts in every frame. Same-origin session storage survives navigation.
    await page.addInitScript(() => {
      for (const type of ["pointerdown", "pointerup", "click"])
        window.addEventListener(
          type,
          (event) => {
            const events = JSON.parse(sessionStorage.events ?? "[]");
            events.push({ type, time: event.timeStamp });
            sessionStorage.events = JSON.stringify(events);
          },
          true,
        );
    });
    await c.goto(origin);
    const ref = (await c.observe())("go");
    const observed = () =>
      page.evaluate(() => ({
        events: JSON.parse(sessionStorage.events ?? "[]") as Input[],
        handled: Number(sessionStorage.handled ?? 0),
      }));
    if (mode === "approved" && !refuse) {
      await expect(c.click(ref)).rejects.toMatchObject({ code: "approval_required" });
      const review = s.pending;
      if (!review) throw Error("Missing review");
      s.approve(review, Date.now() + 15000);
      expect(await observed()).toEqual({ events: [], handled: 0 });
    }
    const action = { tabId: id, generation: 0, action: { kind: "click", ref } };
    const click = (signal?: AbortSignal) => s.run(agent, action, signal);
    const readClick = (signal?: AbortSignal) =>
      s.run(agent, { ...action, observe: "snapshot" }, signal);
    return { s, id, page, click, observed, readClick, started, choosers };
  }

  describe("navigation and scroll settle", () => {
    let site: Awaited<ReturnType<typeof startFixtureServer>>;
    const scroll = { kind: "scroll", x: 0, y: 5000 } as const;
    afterEach(() => site.close());
    async function open(ms: number) {
      site = await startFixtureServer({ scrollDelayMs: ms });
      const s = await runtime.session(agent, { localOrigins: [site.url] });
      session = s;
      const tabId = await s.open();
      const read = (action: Action) =>
        s.run(agent, { tabId, generation: 0, action, observe: "snapshot" });
      const go = { kind: "goto", url: `${site.url}/scroll` } as const;
      return { s, tabId, read, go, c: client(s, tabId, agent) };
    }

    test("goto observes the first batch before an immediate scroll", async () => {
      const { read, go } = await open(300);
      expect(await read(go)).toMatchObject({
        observation: { text: expect.stringContaining("Observation 25") },
      });
      expect(await read(scroll)).toMatchObject({
        observation: { text: expect.stringContaining("Observation 50") },
      });
    });

    test("scroll observes the next batch", async () => {
      const { c, go, read } = await open(300);
      await c.run(go);
      expect(await c.run({ kind: "wait", text: "Loaded 25 observations" })).toEqual({ met: true });
      expect(await read(scroll)).toMatchObject({
        observation: { text: expect.stringContaining("Observation 50") },
      });
    });

    test("idle navigation and scroll need at most a bounded frame each", async () => {
      const { read } = await open(0);
      for (const action of [{ kind: "goto", url: `${site.url}/article` } as const, scroll]) {
        const start = performance.now();
        expect(await read(action)).toMatchObject({ observation: { title: expect.any(String) } });
        expect(performance.now() - start).toBeLessThan(800);
      }
    });

    test("polls bypass a long request, explicit text shares the navigation budget", async () => {
      const { c, go } = await open(5000);
      const start = performance.now();
      await c.run(go);
      expect(await c.run({ kind: "wait", text: "Loaded 0 observations", timeoutMs: 500 })).toEqual({
        met: true,
      });
      expect(performance.now() - start).toBeLessThan(800);
      expect(await c.text()).toContain("Loaded 0 observations");
      expect(performance.now() - start).toBeGreaterThan(2700);
      expect(performance.now() - start).toBeLessThan(3800);
    });

    for (const kind of ["takeover", "tab close"]) {
      test(`${kind} interrupts the pending observation`, async () => {
        const { s, tabId, go, read } = await open(5000);
        const result = read(go);
        expect(await Promise.race([result, Bun.sleep(150)])).toBeUndefined();
        const start = performance.now();
        const release = kind === "takeover" ? s.takeover(tabId) : s.closeTab(tabId);
        const [reply] = await Promise.all([result, release]);
        expect(performance.now() - start).toBeLessThan(600);
        // Hosted close queues behind the released read, which can return its last snapshot.
        expect(reply).toMatchObject({ actionResult: null });
        if (kind === "takeover")
          expect(reply).toMatchObject({ observation: null, observationError: "cancelled" });
      });
    }
  });

  test("history navigation and reload wait for XHR started before load", async () => {
    const f = await visit(
      `${button}<script>
      const xhr = new XMLHttpRequest();
      xhr.open('GET','/pause/300');
      xhr.onload = () => document.body.append("Complete");
      xhr.send();
    </script>`,
      "browse",
    );
    const c = client(f.s, f.id, agent);
    await c.goto(await f.page.evaluate(() => `${location.origin}/?second`));
    for (const kind of ["back", "forward", "reload"] as const) {
      await c.run({ kind });
      expect(await c.text()).toContain("Complete");
    }
  });

  const update = (ms: number) =>
    `<button data-testid="go" onclick="fetch('/pause/${ms}').then(()=>this.textContent='Updated')">Old</button>`;

  for (const action of [{ kind: "scroll", x: 0, y: 400 }, { kind: "forward" }] as const) {
    test(`settle keeps the pending click across an idle ${action.kind}`, async () => {
      const f = await visit(update(1500), "browse");
      const c = client(f.s, f.id, agent);
      await f.click();
      await until(() => !!f.started.length);
      const start = performance.now();
      await c.run(action);
      expect(performance.now() - start).toBeLessThan(700);
      expect(await c.text()).toContain("Updated");
    });
  }

  test("settle waits for the scroll's own request alongside the click", async () => {
    const f = await visit(
      `${update(200)}<div style="height:3000px"></div><script>
      addEventListener("scroll", () => fetch("/pause/600").then(() => document.body.append("More")),
        { once: true });
    </script>`,
      "browse",
    );
    await f.click();
    const result = await f.s.run(agent, {
      tabId: f.id,
      generation: 0,
      action: { kind: "scroll", x: 0, y: 400 },
      observe: "snapshot",
    });
    expect(result).toMatchObject({
      observation: { text: expect.stringMatching(/Updated[\s\S]*More/) },
    });
  });

  test("settle drops the pending click on a real navigation", async () => {
    const f = await visit(update(5000), "browse");
    const c = client(f.s, f.id, agent);
    await f.click();
    await until(() => !!f.started.length);
    const start = performance.now();
    await c.goto(`${server.url.origin}/next`);
    expect(await c.text()).toContain("Done");
    expect(performance.now() - start).toBeLessThan(800);
  });

  test("settle keeps the click's original deadline through a later scroll", async () => {
    const f = await visit(update(5000), "browse");
    const c = client(f.s, f.id, agent);
    const start = performance.now();
    await f.click();
    await until(() => !!f.started.length);
    await Bun.sleep(1100);
    await c.run({ kind: "scroll", x: 0, y: 5 });
    expect(await c.text()).toContain("Old");
    expect(performance.now() - start).toBeGreaterThan(2700);
    expect(performance.now() - start).toBeLessThan(3800);
  });

  test("settle lets text waits match immediately while explicit text still waits", async () => {
    const f = await visit(
      `<button data-testid="go" onclick="this.textContent='Saved';
      fetch('/pause/5000').then(()=>this.textContent='Finished')">Save</button>`,
      "browse",
    );
    const c = client(f.s, f.id, agent);
    await f.click();
    await until(() => !!f.started.length);
    const start = performance.now();
    for (const absent of [false, true]) {
      const text = absent ? "Saving" : "Saved";
      expect(await c.run({ kind: "wait", text, absent, timeoutMs: 500 })).toEqual({ met: true });
    }
    expect(performance.now() - start).toBeLessThan(350);
    expect(await c.text()).toContain("Saved");
    expect(performance.now() - start).toBeGreaterThan(2200);
  });

  test("settle reads the same document after the response", async () => {
    const f = await visit(update(300), "browse");
    expect(await f.readClick()).toMatchObject({
      observation: { text: expect.stringContaining("Updated") },
    });
    expect(f.started).toEqual(["/pause/300"]);
  });

  test("settle follows one response chain and ignores a third request", async () => {
    const f = await visit(
      `<button data-testid="go" onclick="fetch('/pause/150')
      .then(()=>fetch('/pause/200')).then(()=>{this.textContent='Second';return fetch('/pause/900')})
      .then(()=>this.textContent='Third')">Old</button>`,
      "browse",
    );
    await f.click();
    expect(await client(f.s, f.id, agent).text()).toContain("Second");
  });

  test("settle reads the final heading of streamed HTML", async () => {
    const f = await visit('<a data-testid="go" href="/stream">Next</a>', "browse");
    expect(await f.readClick()).toMatchObject({
      observation: { text: expect.stringContaining("Final heading") },
    });
  });

  test("settle ignores an earlier request and a click with no requests", async () => {
    const f = await visit('<button data-testid="go">Idle</button>', "browse");
    // Start after the navigation observation, outside both dispatch windows.
    await f.page.evaluate(() => {
      void fetch("/pause/1500").then(() => {
        document.body.textContent = "Late";
      });
    });
    await until(() => f.started.length === 1);
    const probe = !hosted && spyOn(f.page, "evaluate");
    try {
      expect(await f.readClick()).toMatchObject({
        observation: { text: expect.stringContaining("Idle") },
      });
      if (probe)
        expect(probe.mock.calls.some(([fn]) => String(fn).includes("setTimeout"))).toBeFalse();
    } finally {
      if (probe) probe.mockRestore();
    }
  });

  for (const interruption of ["abort", "takeover"]) {
    test(`settle releases a read on ${interruption} after the action completed`, async () => {
      const f = await visit(update(5000), "granted");
      const cancel = new AbortController();
      const result = f.readClick(cancel.signal);
      await until(() => !!f.started.length);
      await Bun.sleep(100);
      if (interruption === "abort") cancel.abort();
      else expect((await f.s.takeover(f.id)).settled).toBeTrue();
      expect(await Promise.race([result, Bun.sleep(600)])).toMatchObject({
        actionResult: null,
        observation: null,
        observationError: "cancelled",
      });
      expect(f.s.state).toBe("running");
    });
  }

  test("settle does not delay unobserved activation and cleans up at the cap", async () => {
    const f = await visit(update(5000), "granted");
    // biome-ignore lint/complexity/useLiteralKeys: the real page exposes listener counts
    const page = !hosted && f.s["context"].pages()[0];
    const counts = () =>
      page &&
      ["request", "response", "requestfinished", "requestfailed"].map((name) =>
        (page as unknown as NodeJS.EventEmitter).listenerCount(name),
      );
    const before = counts();
    expect(await Promise.race([f.click(), Bun.sleep(1000).then(() => "stalled")])).toBeUndefined();
    await until(() => !!f.started.length);
    if (page) expect(counts()).not.toEqual(before);
    const start = performance.now();
    expect(await client(f.s, f.id, agent).text()).toContain("Old");
    expect(performance.now() - start).toBeLessThan(3700);
    expect(counts()).toEqual(before);
  });

  test("observe follows document navigation with usable new refs", async () => {
    const { s, id } = await visit('<a href="/child" data-testid="go">Next</a>', "browse");
    const c = client(s, id, agent);
    const ref = (await c.observe())("go");
    const result = await s.run(agent, {
      tabId: id,
      generation: 0,
      action: { kind: "click", ref },
      observe: "snapshot",
    });
    assert(result && typeof result === "object" && "observation" in result && result.observation);
    expect(result.observation.url).toBe(`${server.url.origin}/child`);
    const next = result.observation.elements.find((el) => el.testId === "go");
    assert(next);
    expect(next.ref).not.toBe(ref);
    await expect(c.click(ref)).rejects.toMatchObject({ code: hosted ? "stale_snapshot" : "stale" });
    await c.click(next.ref);
  });

  test("canvas points hide private dimensions after handback and keep short decimals", async () => {
    const { s, id } = await visit(
      `<input autofocus data-testid="go" oninput="document.querySelector('canvas').style.width=this.value+'px'">
       <canvas style="width:240.125px;height:110.375px" aria-label="Chart"></canvas>`,
      "browse",
    );
    const view = (await client(s, id, agent).run({ kind: "snapshot" })) as Observation;
    expect(view.text).toContain("canvas 240.13×110.38");
    const { generation } = await s.takeover(id);
    await s.humanInput(id, { kind: "text", text: "317" }, generation);
    const back = client(s, id, agent, await s.handback(id, generation));
    const masked = (await back.run({ kind: "snapshot" })) as Observation;
    expect(masked.text).toContain("canvas …×110.38");
    expect(masked.text).not.toContain("317×");
  });

  test("observe masks human input exactly like a standalone snapshot", async () => {
    const { s, id } = await visit(
      '<input autofocus data-testid="go" oninput="document.title=this.value; document.querySelector(\'p\').textContent=this.value"><p></p>',
      "browse",
    );
    const { generation } = await s.takeover(id);
    const secret = "masked-48269173";
    await s.humanInput(id, { kind: "text", text: secret }, generation);
    const back = await s.handback(id, generation);
    const c = client(s, id, agent, back);
    const standalone = (await c.run({ kind: "snapshot" })) as Observation;
    const value = await s.run(agent, {
      tabId: id,
      generation: back,
      action: { kind: "scroll", x: 0, y: 1 },
      observe: "snapshot",
    });
    assert(value && typeof value === "object" && "observation" in value && value.observation);
    expect(standalone.title).toBe("…");
    expect(value.observation.title).toBe(standalone.title);
    assert("text" in value.observation);
    expect(value.observation.text).toContain("…");
    expect(JSON.stringify(value)).not.toContain(secret);
  });

  for (const trigger of ["input", "button"]) {
    test(`agent chooser via ${trigger} preserves owner files and permits replacement`, async () => {
      const { s, id, page, choosers } = await visit(
        `<input type="file" id="upload" data-testid="input">
         <button data-testid="button" onclick="upload.click()">Browse</button>
         <button data-testid="go">Next</button>`,
        "browse",
      );
      const files = () =>
        page.evaluate(() =>
          Array.from(document.querySelector("input")?.files ?? [], (f) => f.name),
        );
      async function choose(name: string) {
        const { generation } = await s.takeover(id);
        expect(choosers).toEqual([]);
        const point = await page.evaluate(() => {
          const box = document.getElementsByTagName("input")[0]?.getBoundingClientRect();
          if (!box) throw Error("Missing upload");
          return { x: box.left + 8, y: box.top + 8 };
        });
        for (const kind of ["down", "up"] as const)
          await s.humanInput(id, { kind, ...point }, generation);
        await until(() => choosers.length > 0);
        const path = join(s.directory, name);
        await Bun.write(path, "sample");
        await s.answerFiles(id, String(choosers.shift()), [path], generation);
        expect(await files()).toEqual([name]);
        return client(s, id, agent, await s.handback(id, generation));
      }
      const first = client(s, id, agent);
      await first.click((await first.observe())(trigger));
      expect(await files()).toEqual([]);
      const after = await choose("first.txt");
      await after.click((await after.observe())(trigger));
      await after.text();
      expect(await files()).toEqual(["first.txt"]);
      const next = await choose("second.txt");
      await next.observe();
      await next.run({ kind: "reload" });
      expect(await files()).toEqual([]);
      await choose("third.txt");
    });
  }

  test("file controls explain owner takeover on click and refuse fill without editing", async () => {
    const { s, id, page, readClick } = await visit(
      '<input type="file" aria-label="One file" data-testid="go"><input aria-label="Name" data-testid="name">',
      "browse",
    );
    const result = await readClick();
    assert(result && typeof result === "object" && "observation" in result && result.observation);
    const { observation } = result;
    assert("text" in observation);
    const file = observation.elements.find((el) => el.testId === "go");
    const name = observation.elements.find((el) => el.testId === "name");
    assert(file && name);
    const c = client(s, id, agent);
    await c.fill(name.ref, "Ada");
    await expect(c.fill(file.ref, "note.txt")).rejects.toMatchObject({ code: "invalid_request" });
    expect(
      await page.evaluate(() => Array.from(document.querySelectorAll("input"), (e) => e.value)),
    ).toEqual(["", "Ada"]);
    const note =
      "Only the owner can choose files. Use handoff_request with the file and destination, wait for handback via control_status, then verify with a fresh snapshot without retrying the control.";
    expect(observation.text).toContain(`${note} [ref=${file.ref}]`);
    expect(observation.text.split(note)).toHaveLength(2);
  });

  test("observe stays on the opener even when a link targets a popup", async () => {
    const { s, id } = await visit(
      '<a href="/child" target="_blank" data-testid="go">Next</a>',
      "browse",
    );
    const ref = (await client(s, id, agent).observe())("go");
    const value = await s.run(agent, {
      tabId: id,
      generation: 0,
      action: { kind: "click", ref },
      observe: "snapshot",
    });
    expect(value).toMatchObject({
      observation: { url: server.url.href, text: expect.stringContaining("Next") },
    });
    await until(() => s.tabs.length === 2);
    const child = s.tabs[1];
    assert(child);
    expect(child.ownership.controller).toEqual(agent);
    await until(async () => String(await client(s, child.id, agent).text()).includes("Send"));
  });

  if (hosted) {
    test("no popup capacity pauses the session until a slot is available", async () => {
      const { s, id, click } = await visit(
        `<button data-testid="go" onclick="window.open('/child')">Go</button>`,
        "browse",
      );
      scheduler.pages.resize(1);
      try {
        await click();
        expect(s.tabs).toHaveLength(1);
        expect(s.state).toBe("paused");
        expect(() => s.resume()).toThrow("No page capacity");
      } finally {
        scheduler.pages.resize(scheduler.limits.pages);
      }
      s.resume();
      expect(await client(s, id, agent).text()).toContain("Go");
    });

    test("only the first request from a reviewed click can open a child", async () => {
      const { s, click, id } = await visit(
        `<button data-testid="go" onclick="window.open('/child');window.open('/other')">Send</button>`,
        "approved",
      );
      await click();
      expect(s.tabs).toHaveLength(2);
      const child = s.tabs[1];
      assert(child);
      expect(await client(s, child.id, agent).text()).toContain("Send");
      expect(await client(s, id, agent).text()).toContain("Send");
    });

    for (const [name, html] of [
      [
        "GET form",
        '<form target="_blank" action="/child"><button data-testid="go">Go</button></form>',
      ],
      [
        "POST form",
        '<form target="_blank" method="post" action="/child"><button data-testid="go">Go</button></form>',
      ],
      [
        "timer",
        `<button data-testid="go" onclick="setTimeout(()=>{window.open('/child');this.textContent='Done'},0)">Go</button>`,
      ],
      ["load", `<script>window.open('/child')</script><button data-testid="go">Go</button>`],
      ["hover", `<button data-testid="go" onmouseenter="window.open('/child')">Go</button>`],
      [
        "script click",
        `<button data-testid="go" onmousedown="this.click()" onclick="if(!event.isTrusted)window.open('/child')">Go</button>`,
      ],
      ...[
        "",
        "about:blank",
        "javascript:void(0)",
        "data:text/plain,hi",
        "blob:null/test",
        "file:///no",
        "fixture-test://else",
        "http://127.0.0.1:1/blocked",
      ].map(
        (url) =>
          [
            url || "empty",
            `<button data-testid="go" onclick="window.open('${url}')">Go</button>`,
          ] as const,
      ),
    ] as const) {
      test(`hosted popup denied for ${name}`, async () => {
        const { s, id, click } = await visit(html, "browse");
        const c = client(s, id, agent);
        if (name === "hover") await c.run({ kind: "hover", ref: (await c.observe())("go") });
        else await click();
        if (name === "timer") await until(async () => String(await c.text()).includes("Done"));
        expect((await c.observe())("go")).toBeTruthy();
        expect(s.tabs.map((tab) => tab.id)).toEqual([id]);
        expect(s.state).toBe("running");
      });
    }

    test("a pending review blocks another click and tab creation", async () => {
      const { s, id, click } = await visit(
        `<button data-testid="go" onclick="window.open('/child')">Send</button>`,
        "approved",
        true,
      );
      await expect(click()).rejects.toMatchObject({ code: "approval_required" });
      await expect(click()).rejects.toMatchObject({ code: "closed" });
      await expect(s.open()).rejects.toMatchObject({ code: "closed" });
      expect(s.tabs).toHaveLength(1);
      const review = s.pending;
      assert(review);
      s.approve(review, Date.now() + 15000);
      await click();
      expect(s.tabs).toHaveLength(2);
      expect(await client(s, id, agent).text()).toContain("Send");
    });
  }

  for (const [layout, value, cells, visible] of [
    [
      "inline",
      "48269173",
      "<td>48269173<td><span>4826</span><span>9173</span><td><span>4826</span><span>9173</span><input>",
      ["48269173", "48269173", "4826 9173"],
    ],
    [
      "preserved whitespace",
      "Cedar  Grove\nWest",
      "<td>Cedar  Grove\nWest<input><td>Cedar  Grove\nWest",
      ["Cedar Grove West", "Cedar  Grove\nWest"],
    ],
  ] as const) {
    test(`table masks private ${layout} text after handback`, async () => {
      const { s, id } = await visit(
        `<textarea autofocus data-testid="go"></textarea><table style="white-space:pre">
         <tr>${cells}</tr><tr><td>Ada Lee<td>$19.50<td>2026-12-01<td>12 Oak St\nPortland</td>
         <td><span>Jo</span><span>Lee</span><input value="omit"></table>`,
        "browse",
      );
      const ordinary = ["Ada Lee", "$19.50", "2026-12-01", "12 Oak St\nPortland", "Jo Lee"];
      async function read(generation: number) {
        const c = client(s, id, agent, generation);
        const snapshot = (await c.run({ kind: "snapshot" })) as Observation;
        const list = await c.run({ kind: "table" });
        assert(list && typeof list === "object" && "tables" in list && list.tables[0]);
        const table = await c.run({ kind: "table", ref: list.tables[0].ref });
        return { snapshot, table, text: await c.text() };
      }
      expect((await read(0)).table).toMatchObject({ rows: [visible, ordinary] });
      const { generation } = await s.takeover(id);
      await s.humanInput(id, { kind: "text", text: value }, generation);
      const back = await read(await s.handback(id, generation));
      expect(String(back.text).split("\n")[0]).toBe(visible.map(() => "…").join("\t"));
      expect(back.snapshot.text).not.toContain(value);
      expect(back.table).toMatchObject({ rows: [visible.map(() => "…"), ordinary] });
    });
  }
  const other = "http://localhost:43210";
  for (const [source, label, href, expected, secret] of [
    ["Ticket", "Delete", "", "delete"],
    ["Ticket", "Delete", "/folder", "delete"],
    ["Ticket", "Delete", `${other}/folder`, "delete"],
    ["Send", "Inbox", "/folder", "send"],
    ["Ticket", "Inbox", "", "browse"],
    ["Buy", "Confirm", "/folder", "purchase", "private-493"],
  ] as const) {
    test(`drag policy for ${source} to ${label} ${href}`, async () => {
      const tag = href ? "a" : "button";
      const html = `<button draggable="true" data-testid="from">${source}</button>
        <${tag} data-testid="to" href="${href}">${label}</${tag}>
        <input type="password" value="${secret ?? ""}">`;
      server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => new Response(html, { headers: { "Content-Type": "text/html" } }),
      });
      const url = `${server.url.origin}/board${secret ? `?id=${secret}` : ""}`;
      let decision: ReturnType<typeof classifyClick> | undefined;
      const s = await runtime.session(agent, {
        localOrigins: [server.url.origin, other],
        classifyClick: (_, __, info) => (decision = classifyClick(info)),
      });
      session = s;
      const c = client(s, await s.open(), agent);
      await c.goto(url);
      const ref = await c.observe();
      // biome-ignore lint/complexity/useLiteralKeys: observe the original destination check
      const allows = s["allows"];
      const checked: string[] = [];
      // biome-ignore lint/complexity/useLiteralKeys: keep this session's real policy in force
      s["allows"] = async (address, navigation) => {
        checked.push(address.href);
        return allows(address, navigation);
      };
      const result = await c
        .run({ kind: "drag", from: ref("from"), to: ref("to") })
        .catch((e) => e.code);
      const review = expected !== "browse";
      expect([decision, checked, result, s.pending?.destination]).toEqual([
        expected,
        [hosted && secret ? server.url.href : url],
        review ? "approval_required" : undefined,
        review ? (secret ? url.replace(secret, "…") : url) : undefined,
      ]);
    });
  }

  test("custom viewport applies at first script and accepts clicks at its far edge", async () => {
    const { page, click, observed } = await visit(
      `<script>sessionStorage.size = [innerWidth, innerHeight]</script>
       <button style="position:fixed;bottom:0;right:0" ${target}>Send</button>`,
      "browse",
      false,
      { width: 911, height: 611 },
    );
    expect(await page.evaluate(() => sessionStorage.size)).toBe("911,611");
    await click();
    expect((await observed()).handled).toBe(1);
  });

  for (const mode of ["browse", "granted", "approved"] as const) {
    for (const [name, html] of Object.entries({
      button,
      "form button": `<form>${button}</form>`,
      submit: `<form method="post" action="/send"><button type="submit" ${target}>Send</button></form>`,
      link: `<a href="/send" ${target}>Send</a>`,
      iframe: '<iframe src="/child"></iframe>',
      shadow: `<div><template shadowrootmode="open">${button}</template></div>`,
    })) {
      // Hosted frame clicks are not supported yet.
      const refuse = !!hosted && name === "iframe";
      const outcome = refuse ? "refuses before input" : "delivers one press, release and click";
      test(`${mode} ${name} ${outcome}`, async () => {
        const { click, observed } = await visit(html, mode, refuse);
        if (refuse) {
          await expect(click()).rejects.toMatchObject({
            code: "permission_denied",
            dispatched: false,
          });
          expect(await observed()).toEqual({ events: [], handled: 0 });
          return;
        }
        await click();
        const { events, handled } = await observed();
        expect({ events: events.map((e) => e.type), handled }).toEqual({
          events: ["pointerdown", "pointerup", "click"],
          handled: 1,
        });
      });
    }
  }

  test("a permanently covered button refuses without a press, release or click", async () => {
    const { page, click, observed } = await visit(button + cover, "approved");
    if ("setDefaultTimeout" in page) page.setDefaultTimeout(1000);
    const start = performance.now();
    if (hosted) {
      await expect(click()).rejects.toMatchObject({ code: "permission_denied", dispatched: false });
      expect(performance.now() - start).toBeGreaterThanOrEqual(4900);
      expect(performance.now() - start).toBeLessThan(7500);
    } else await expect(click()).rejects.toBeInstanceOf(Error);
    expect(await observed()).toEqual({ events: [], handled: 0 });
  });

  const disabled = button.replace("<button", "<button disabled");
  for (const [state, html] of [
    ["disabled", disabled],
    ["covered", button + cover],
  ] as const) {
    test(`a ${state} target that becomes ready after 300 ms gets exactly one click`, async () => {
      const { page, click, observed } = await visit(html, "approved");
      const running = click().catch((error) => error);
      await Bun.sleep(300);
      expect(await observed()).toEqual({ events: [], handled: 0 });
      await page.evaluate(() => {
        document.getElementById("cover")?.remove();
        document.querySelector("button")?.removeAttribute("disabled");
      });
      expect(await running).toBeUndefined();
      const { events, handled } = await observed();
      expect(events.map((e) => e.type)).toEqual(["pointerdown", "pointerup", "click"]);
      expect(handled).toBe(1);
    });
  }
  test("takeover cancels a disabled target wait before the target is enabled", async () => {
    const { s, id, page, click, observed } = await visit(disabled, "approved");
    let done = false;
    const running = click()
      .catch((error) => error)
      .finally(() => {
        done = true;
      });
    await Bun.sleep(200);
    expect(done).toBe(false);
    const start = performance.now();
    expect((await s.takeover(id)).settled).toBe(true);
    expect(await running).toBeInstanceOf(Error);
    expect(performance.now() - start).toBeLessThan(500);
    await page.evaluate(() => document.querySelector("button")?.removeAttribute("disabled"));
    await Bun.sleep(300);
    expect(await observed()).toEqual({ events: [], handled: 0 });
  });
  test("a browse target renamed while covered cannot use its old classification", async () => {
    const { page, click, observed } = await visit(
      button.replace("Send", "Preview") + cover,
      "browse",
    );
    const running = click().catch((error) => error);
    await Bun.sleep(300);
    await page.evaluate(() => {
      const el = document.querySelector("button");
      if (el) el.textContent = "Send";
      document.getElementById("cover")?.remove();
    });
    expect(await running).toMatchObject({ code: hosted ? "stale_snapshot" : "stale" });
    expect(await observed()).toEqual({ events: [], handled: 0 });
  });

  test("an edited draft requires approval again without a press, release or click", async () => {
    const { page, click, observed } = await visit(
      `<textarea>Hello</textarea>${button}`,
      "approved",
    );
    if ("locator" in page) await page.locator("textarea").fill("Different message");
    else
      await page.evaluate(() => {
        const field = document.querySelector("textarea");
        if (!field) throw Error("Missing draft");
        field.value = "Different message";
      });
    await expect(click()).rejects.toMatchObject({ code: "approval_required" });
    expect(await observed()).toEqual({ events: [], handled: 0 });
  });

  for (const owner of ["A", "B"]) {
    test(`a field nested in form A belongs only to its declared form ${owner}`, async () => {
      const { page, click, observed } = await visit(
        `<form id="A"><input name="amount" form="${owner}" value="50">${button}</form><form id="B"></form>`,
        "approved",
      );
      await page.evaluate(() => {
        const field = document.querySelector("input");
        if (field) field.value = "500";
      });
      if (owner === "A") {
        await expect(click()).rejects.toMatchObject({ code: "approval_required" });
        expect(await observed()).toEqual({ events: [], handled: 0 });
      } else {
        await click();
        expect((await observed()).handled).toBe(1);
      }
    });
  }

  for (const first of [true, false]) {
    test(`a disabled fieldset ${first ? "permits its first" : "blocks its second"} legend button`, async () => {
      const { page, click, observed } = await visit(
        `<fieldset disabled>${first ? "" : "<legend>Group</legend>"}<legend>${button}</legend></fieldset>`,
        "approved",
      );
      if (first) {
        await click();
        expect((await observed()).handled).toBe(1);
      } else {
        if ("setDefaultTimeout" in page) page.setDefaultTimeout(700);
        await expect(click()).rejects.toBeInstanceOf(Error);
        expect(await observed()).toEqual({ events: [], handled: 0 });
      }
    });
  }

  for (const [name, html, selector] of [
    [
      "submitter",
      `<form method="post" onsubmit="return false"><button ${target} name="decision" value="yes">Confirm</button></form>`,
      "button",
    ],
    [
      "shadow draft",
      `<textarea>Draft</textarea><div><template shadowrootmode="open">${button}</template></div>`,
      "textarea",
    ],
    [
      "link terms",
      `<dialog open><p>Send to Alice</p><a href="#ok" ${target}>Send</a></dialog>`,
      "p",
    ],
  ] as const) {
    test(`changed ${name} requires fresh approval before a single click`, async () => {
      const { s, page, click, observed } = await visit(html, "approved");
      await page.evaluate((selector) => {
        const el = document.querySelector(selector);
        if (el instanceof HTMLButtonElement || el instanceof HTMLTextAreaElement) el.value = "no";
        else if (el) el.textContent = "Send to Bob";
      }, selector);
      await expect(click()).rejects.toMatchObject({ code: "approval_required" });
      expect(await observed()).toEqual({ events: [], handled: 0 });
      assert(s.pending);
      s.approve(s.pending, Date.now() + 15000);
      await click();
      expect((await observed()).handled).toBe(1);
    });
  }

  for (const interruption of ["takeover", "abort"]) {
    for (const delay of [null, 0, 10, 30, 60, 100, 200]) {
      const when = delay === null ? "initially covered" : `covered after ${delay} ms`;
      test(`${interruption} stops late approved input when ${when}`, async () => {
        const { s, id, page, click, observed } = await visit(
          button + (delay === null ? cover : cover.replace("<div", "<div hidden")),
          "approved",
        );
        const cancel = new AbortController();
        const running = click(cancel.signal).catch((error) => error);
        // Let the page uncover itself even if takeover has to drain the click.
        await page.evaluate(async (delay) => {
          const overlay = document.getElementById("cover");
          if (!overlay) throw Error("Missing overlay");
          if (delay !== null) {
            await new Promise<void>((resolve) => setTimeout(resolve, delay));
            overlay.hidden = false;
          }
          setTimeout(() => overlay.remove(), delay === null ? 20 + 300 : 1000);
          await new Promise<void>((resolve) => setTimeout(resolve, 20));
        }, delay);
        if (interruption === "takeover") await s.takeover(id);
        else cancel.abort();
        const resolved = await page.evaluate(() => performance.now());
        const result = await running;
        if ("locator" in page) await page.locator("#cover").waitFor({ state: "detached" });
        else await until(() => page.evaluate(() => !document.getElementById("cover")));
        // Observe past the next retry even if the caller already saw a refusal.
        await Bun.sleep(600);
        const { events, handled } = await observed();
        const late = events
          .map(({ type, time }) => ({ type, afterMs: time - resolved }))
          .filter(({ afterMs }) => afterMs > 100);
        expect(late).toEqual([]);
        if (handled) expect(result).toBeUndefined();
        if (result !== undefined || delay === null) {
          expect(result).toBeInstanceOf(Error);
          expect({ events, handled }).toEqual({ events: [], handled: 0 });
        }
        if (delay === null) expect(s.state).toBe("running");
      });
    }
  }
});

if (hosted)
  describe("hosted sign-in popup", () => {
    const engine = hosted.driver;
    let site: Awaited<ReturnType<typeof startFixtureServer>>;
    let peer: typeof site;
    let session: AgentSession;
    let scheduler: Scheduler;

    async function setup(allowed = true, pages = 2, flow = "login", popupResponse?: Promise<void>) {
      site = await startFixtureServer();
      peer = await startFixtureServer(popupResponse ? { popupResponse } : {});
      scheduler = new Scheduler({ pages });
      session = await Runtime.createSession(scheduler, engine, agent, {
        localOrigins: allowed ? [site.url, peer.url] : [site.url],
        classifyClick: () => "browse",
      });
      const id = await session.open();
      const opener = client(session, id, agent);
      await opener.goto(`${site.url}/popup?flow=${flow}&port=${new URL(peer.url).port}`);
      const click = async (name: string) => opener.click((await opener.observe())(name));
      return { id, opener, click };
    }

    afterEach(async () => {
      await session?.close();
      await Promise.all([site?.close(), peer?.close()]);
    });

    test("the protected first document and opener exchange messages and observe self-close", async () => {
      const { id, opener, click } = await setup();
      const notices: string[][] = [];
      session.onTabsChanged(() => notices.push(session.tabs.map((tab) => tab.id)));
      await click("open");
      const child = session.tabs[1];
      assert(child);
      expect(child.ownership.controller).toEqual(agent);
      expect(session.origin(child.id)).toBe(peer.url);
      expect(notices).toEqual([[id, child.id]]);
      expect(peer.popupVisits).toBe(1);
      expect(scheduler.pages.tryAcquire()).toBeUndefined();
      expect(await client(session, child.id, agent).text()).toContain("Protected");
      await until(async () => String(await opener.text()).includes("Live handle Signed in"));
      await click("finish");
      await until(() => session.tabs.length === 1);
      await until(async () => String(await opener.text()).includes("Signed in closed"));
      expect(notices).toEqual([[id, child.id], [id]]);
      expect(session.state).toBe("running");
      expect(await session.open(AbortSignal.timeout(3000))).toBeTruthy();
    });

    test("cancelling a pending popup load closes its handle and releases its slot", async () => {
      const reply = Promise.withResolvers<void>();
      const { id, opener } = await setup(true, 2, "login", reply.promise);
      const stop = new AbortController();
      const ref = (await opener.observe())("open");
      let notices = 0;
      session.onTabsChanged(() => notices++);
      try {
        const click = session.run(
          agent,
          { tabId: id, generation: 0, action: { kind: "click", ref } },
          stop.signal,
        );
        await until(() => peer.popupVisits === 1);
        stop.abort();
        expect(await Promise.race([click.then(() => "settled"), Bun.sleep(2000)])).toBe("settled");
        await until(async () => String(await opener.text()).includes("Live handle closed"));
        expect(notices).toBe(0);
        expect(session.tabs).toHaveLength(1);
        expect(await session.open(AbortSignal.timeout(2000))).toBeTruthy();
      } finally {
        reply.resolve();
      }
    });

    test("an unapproved destination gets no request and consumes no slot", async () => {
      const { id, opener, click } = await setup(false);
      await click("open");
      expect(session.tabs.map((tab) => tab.id)).toEqual([id]);
      expect(session.state).toBe("running");
      expect(await opener.text()).not.toContain("Signed in");
      expect(await session.open(AbortSignal.timeout(3000))).toBeTruthy();
      expect(peer.popupVisits).toBe(0);
    });

    test("initial-document fetches obey opener policy while child workers and opens stay blocked", async () => {
      const { opener, click } = await setup(false, 2, "probe");
      await click("open");
      await until(async () => String(await opener.text()).includes("allowed blocked blocked"));
      const result = String(await opener.text());
      for (const kind of ["dedicated", "shared", "service"])
        expect(result).toContain(`trying-${kind}`);
      expect(result).toContain("dedicated=error");
      expect(result).toContain("shared=error");
      expect(result).toContain("service=InvalidStateError");
      expect(site.popupRequests).toEqual(["/popup/probe/allowed"]);
      expect(peer.popupRequests).toEqual([]);
      expect(peer.popupVisits).toBe(0);
      expect(session.tabs).toHaveLength(1);
    });

    test("a full session discards the empty child and resumes after capacity returns", async () => {
      const { opener, click } = await setup(true, 1);
      await click("open");
      expect(session.state).toBe("paused");
      expect(session.tabs).toHaveLength(1);
      scheduler.pages.resize(2);
      session.resume();
      await until(async () => String(await opener.text()).includes("Live handle closed"));
      expect(peer.popupVisits).toBe(0);
      await click("open");
      expect(peer.popupVisits).toBe(1);
      expect(session.tabs).toHaveLength(2);
    });

    test("closing the opener leaves a counted child with normal takeover and handback", async () => {
      const { id, click } = await setup();
      await click("open");
      const child = session.tabs[1];
      assert(child);
      await session.closeTab(id);
      expect(session.tabs.map((tab) => tab.id)).toEqual([child.id]);
      const owner = await session.takeover(child.id);
      expect(owner.settled).toBeTrue();
      await expect(client(session, child.id, agent).text()).rejects.toBeInstanceOf(Error);
      const generation = await session.handback(child.id, owner.generation);
      const page = client(session, child.id, agent, generation);
      await page.observe();
      expect(await page.text()).toContain("Identity");
      await session.close();
      expect(scheduler.pages.occupied).toBeFalse();
    });

    test("an agent close updates the live handle and allows another popup", async () => {
      const { opener, click } = await setup();
      await click("open");
      const child = session.tabs[1];
      assert(child);
      await until(async () => String(await opener.text()).includes("Live handle Signed in"));
      await session.closeTab(child.id);
      await until(async () => String(await opener.text()).includes("Live handle Signed in closed"));
      await click("open");
      expect(session.tabs).toHaveLength(2);
      expect(peer.popupVisits).toBe(2);
    });
  });

describe("transaction approval", () => {
  let directory: string;
  let service: Awaited<ReturnType<typeof startService>>;
  let human: Client, caller: Client;

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), "click-"));
    const socketPath = join(directory, "browzer.sock");
    const controlToken = crypto.randomUUID();
    // The service eagerly starts its unused default engine. Keep Electron the only browser.
    const stub =
      hosted &&
      spyOn(Runtime, "start").mockResolvedValue({
        onDisconnect() {},
        async close() {},
      } as unknown as Runtime);
    try {
      service = await startService({
        socketPath,
        controlToken,
        ...(hosted && { hosted: hosted.driver, downloads: directory }),
      });
    } finally {
      stub?.mockRestore();
    }
    human = await connect({ name: "owner", socketPath, controlToken });
    caller = await connect({ name: "sender", socketPath });
  });
  afterAll(async () => {
    try {
      await caller?.close();
      await human?.close();
      await service?.close();
    } finally {
      if (directory) rmSync(directory, { recursive: true, force: true });
    }
  });

  if (hosted)
    for (const kind of ["attachment", "download", "blob", "data"]) {
      test(`private hosted ${kind} click exports only after review`, async () => {
        const finish = Promise.withResolvers<void>();
        const name = `report.${kind}.txt`;
        const generated = kind === "blob" || kind === "data";
        const bytes = generated ? 4 : 65536;
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch(req) {
            if (new URL(req.url).pathname === "/favicon.ico")
              return new Response(null, { status: 404 });
            if (generated)
              return new Response(
                `<button onclick="const a=document.createElement('a');
              a.download='${name}'; a.href=${kind === "blob" ? "window.URL.createObjectURL(new Blob(['blob']))" : "'data:text/plain,data'"}; a.click()">Report</button>`,
                { headers: { "Content-Type": "text/html" } },
              );
            if (new URL(req.url).pathname === "/")
              return new Response(
                `<a href="/file" ${kind === "download" ? `download="${name}"` : ""}>Report</a>`,
                { headers: { "Content-Type": "text/html" } },
              );
            const headers = new Headers({ "Content-Type": "text/plain" });
            if (kind === "attachment")
              headers.set("Content-Disposition", `attachment; filename="${name}"`);
            return new Response(
              new ReadableStream({
                start(c) {
                  c.enqueue(new Uint8Array(65536));
                  void finish.promise.then(() => c.close());
                },
              }),
              { headers },
            );
          },
        });
        const { origin } = server.url;
        const { id: sessionId } = await caller.session_create({
          engine: "hosted",
          localOrigins: [origin],
        });
        try {
          const { id: tabId } = await caller.tab_create({ sessionId });
          const run = (action: Action) => caller.action_run({ tabId, generation: 0, action });
          await run({ kind: "goto", url: origin });
          const view = (await run({ kind: "snapshot" })) as Observation;
          const ref = view.elements.find((e) => e.label === "Report")?.ref;
          assert(ref);
          await run({ kind: "click", ref });
          expect((await caller.diagnostics({ tabId })).errors).toEqual([]);
          const read = async () => (await caller.diagnostics({ tabId })).downloads?.[0];
          if (!generated) {
            await until(async () => (await read())?.state === "in_progress");
            expect(await read()).toEqual({ name, bytes: expect.any(Number), state: "in_progress" });
          }
          finish.resolve();
          await until(async () => !!(await read())?.downloadId);
          const downloadId = (await read())?.downloadId;
          assert(downloadId);
          expect(await read()).toEqual({ name, bytes, state: "completed", downloadId });
          const request = { tabId, generation: 0, downloadId };
          await expect(caller.download_export(request)).rejects.toMatchObject({
            code: "approval_required",
          });
          const { approvalId } = await caller.approval_request({ sessionId });
          const saved = `report_${kind}.txt`;
          const path = join(directory, "Browzer", saved);
          expect(await Bun.file(path).exists()).toBeFalse();
          expect((await human.approvals_list())[0]?.review).toMatchObject({
            actionLabel: saved,
            destination: origin,
          });
          await human.approval_decide({ approvalId, decision: "approve_once" });
          expect(await caller.download_export({ ...request, approvalId })).toEqual({
            name: saved,
            path,
            bytes,
          });
          if (generated) expect(await Bun.file(path).text()).toBe(kind);
          else expect(await Bun.file(path).bytes()).toEqual(new Uint8Array(bytes));
        } finally {
          finish.resolve();
          await caller.session_close({ sessionId });
          await server.stop(true);
        }
      });
    }

  if (hosted)
    test("agent clicks create one quiet session tab with the opener's rules", async () => {
      const events: string[] = [];
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          const path = new URL(req.url).pathname;
          events.push(path);
          const html =
            path === "/"
              ? `
          <script>localStorage.token = "sibling"</script>
          <a data-testid="link" target="_blank" href="/link">Link</a>
          <a data-testid="noopener" target="_blank" rel="noopener" href="/noopener">Other</a>
          <a data-testid="related" target="_blank" rel="opener" href="/related">Related</a>
          <button data-testid="isolated" onclick="this.textContent='Isolated '+window.open('/isolated','_blank','noopener')">Isolated</button>
          <button data-testid="plain" onclick="this.textContent=String(window.open('/plain'))">Plain</button>
          <button data-testid="sized" onclick="this.textContent=String(window.open('/sized','_blank','width=320,height=240'))">Sized</button>
          <iframe src="${req.url.replace("127.0.0.1", "localhost")}frame"></iframe>`
              : path === "/frame"
                ? `<button data-testid="frame" onclick="window.open('/child')">Frame</button>`
                : `<button data-testid="send">Send</button><script>
            document.body.append([localStorage.token, opener===null, confirm("Continue?"), Notification.permission].join(" "));
            </script>`;
          return new Response(html, { headers: { "Content-Type": "text/html" } });
        },
      });
      try {
        const { origin } = server.url;
        const { id: sessionId } = await caller.session_create({
          localOrigins: [origin, origin.replace("127.0.0.1", "localhost")],
          engine: "hosted",
        });
        const { id } = await caller.tab_create({ sessionId });
        const run = (tabId: string, action: Action) =>
          caller.action_run({ tabId, generation: 0, action });
        const list = () => caller.tab_list({ sessionId });
        await run(id, { kind: "goto", url: origin });
        for (const name of ["frame", "link", "noopener", "isolated", "plain", "sized", "related"]) {
          const view = (await run(id, { kind: "snapshot" })) as Observation;
          const ref = view.elements.find((e) => e.testId === name)?.ref;
          assert(ref, name);
          const click = caller.action_run({
            tabId: id,
            generation: 0,
            action: { kind: "click", ref },
            observe: "snapshot",
          });
          if (name === "frame") {
            await expect(click).rejects.toMatchObject({ code: "permission_denied" });
            expect(await list()).toHaveLength(1);
            continue;
          }
          const result = await click;
          expect(result).toMatchObject({ observation: { url: server.url.href } });
          if (name === "plain" || name === "sized")
            expect(result).toMatchObject({
              observation: { text: expect.stringContaining("[object Window]") },
            });
          if (name === "isolated")
            expect(result).toMatchObject({
              observation: { text: expect.stringContaining("Isolated null") },
            });
          const tabs = await list();
          expect(tabs).toHaveLength(2);
          const child = tabs.find((t) => t.id !== id);
          assert(child);
          expect(child.sessionId).toBe(sessionId);
          const snapshot = (await run(child.id, { kind: "snapshot" })) as Observation;
          expect(snapshot.url).toBe(`${origin}/${name}`);
          const detached = ["link", "noopener", "isolated"].includes(name);
          expect(snapshot.text).toContain(`sibling ${detached} false denied`);
          expect(events.filter((p) => p === `/${name}`)).toHaveLength(1);
          await expect(
            run(child.id, { kind: "goto", url: "http://127.0.0.1:1/blocked" }),
          ).rejects.toMatchObject({ code: "permission_denied" });
          const send = snapshot.elements.find((e) => e.testId === "send");
          assert(send);
          await expect(run(child.id, { kind: "click", ref: send.ref })).rejects.toMatchObject({
            code: "approval_required",
          });
          const [review] = await human.approvals_list();
          assert(review);
          await human.approval_decide({ approvalId: review.id, decision: "reject" });
          await caller.tab_close({ tabId: child.id });
        }
      } finally {
        await human.stop_all();
        await server.stop(true);
      }
    });

  async function fixture(path: string) {
    const server = await startFixtureServer();
    const { id: sessionId } = await caller.session_create({
      localOrigins: [server.url],
      engine: hosted ? "hosted" : "headless",
    });
    const { id: tabId } = await caller.tab_create({ sessionId });
    const run = (action: Action) => caller.action_run({ tabId, generation: 0, action });
    await run({ kind: "goto", url: server.url + path });
    const view = (await run({ kind: "snapshot" })) as Observation;
    const ref = (id: string) => {
      const node = view.elements.find((e) => e.testId === id);
      assert(node, id);
      return node.ref;
    };
    return {
      view,
      ref,
      run,
      tabs: () => caller.tab_list({ sessionId }),
      async [Symbol.asyncDispose]() {
        await caller.session_close({ sessionId });
        await server.close();
      },
    };
  }

  test("canvas points use the displayed padding box and preserve ordinary centre clicks", async () => {
    await using c = await fixture("/canvas?points");
    const ref = c.ref("canvas");
    expect(c.view.text).toMatch(/Three circular targets.*canvas 248×128.*\[ref=/);
    await c.run({ kind: "click", ref });
    await c.run({ kind: "click", ref, offset: { x: 44, y: 34 } });
    await c.run({ kind: "click", ref, offset: { x: 0, y: 0 } });
    const text = await c.run({ kind: "text" });
    expect(text).toContain("Hits 1");
    expect(text).toContain("canvas 124,64 canvas 44,34 canvas 0,0");
  });

  for (const shape of ["translate", "identity"])
    test(`canvas points accept fractional coordinates on a CSS-sized drawing with ${shape}`, async () => {
      await using c = await fixture("/canvas?points&shape=" + shape);
      expect(c.view.text).toContain("canvas 248×128");
      await c.run({ kind: "click", ref: c.ref("canvas"), offset: { x: 44.5, y: 34 } });
      expect(await c.run({ kind: "text" })).toContain("canvas 44.5,34");
    });

  for (const shape of ["scale", "matrix", "flip", "rotate", "zoom", "parent", "slot"])
    test(`canvas points refuse transformed geometry for ${shape}, preserving centre clicks`, async () => {
      await using c = await fixture("/canvas?points&shape=" + shape);
      const ref = c.ref("canvas");
      expect(c.view.text).not.toContain("CSS px");
      await expect(c.run({ kind: "click", ref, offset: { x: 44, y: 34 } })).rejects.toMatchObject({
        code: "invalid_request",
        message: expect.stringMatching(/transform/i),
      });
      expect(await c.run({ kind: "text" })).not.toMatch(/canvas \d+,/);
      await c.run({ kind: "click", ref });
      expect(await c.run({ kind: "text" })).toMatch(/canvas \d+/);
    });

  test("canvas points distinguish owner reviews and keep approval usable", async () => {
    await using c = await fixture("/canvas?points&shape=review");
    for (const x of [44.5, 65]) {
      const click = () => c.run({ kind: "click", ref: c.ref("canvas"), offset: { x, y: 34 } });
      await expect(click()).rejects.toMatchObject({ code: "approval_required" });
      const [pending] = await human.approvals_list();
      assert(pending);
      const { text, digest } = reviewText(pending.review.details);
      expect(text).toContain(`at ${x}, 34`);
      expect(digest).toBeTruthy();
      await human.approval_decide({ approvalId: pending.id, decision: "approve_once" });
      await click();
    }
    expect(await c.run({ kind: "text" })).toContain("canvas 44.5,34 canvas 65,34");
  });

  test("canvas points preserve popup capture on the original drawing", async () => {
    await using c = await fixture("/canvas?popup");
    await c.run({ kind: "click", ref: c.ref("canvas"), offset: { x: 80, y: 60 } });
    await until(async () => (await c.tabs()).length === 2);
    expect(await c.run({ kind: "text" })).toContain("Hits 1");
  });

  test("canvas points refuse other elements, right and bottom edges and a resize on hover", async () => {
    await using c = await fixture("/canvas?points");
    for (const [id, x, y] of [
      ["button", 1, 1],
      ["canvas", 248, 1],
      ["canvas", 1, 128],
      ["canvas", 200, 100],
    ] as const)
      await expect(
        c.run({ kind: "click", ref: c.ref(id), offset: { x, y } }),
      ).rejects.toMatchObject({
        code: "invalid_request",
        message: expect.stringMatching(/canvas.*inside|inside.*canvas/i),
      });
    expect(await c.run({ kind: "text" })).not.toMatch(/(button|canvas) \d+,/);
  }, 12000);

  for (const [change, y] of [
    ["a cover", 41],
    ["movement", 10],
    ["vertical movement", 25],
  ] as const)
    test(`canvas points recheck ${change} at the chosen point after hover`, async () => {
      await using c = await fixture("/canvas?points");
      await expect(
        c.run({ kind: "click", ref: c.ref("canvas"), offset: { x: 201, y } }),
      ).rejects.toMatchObject({
        code: hosted ? "permission_denied" : "stale_snapshot",
      });
      expect(await c.run({ kind: "text" })).not.toMatch(/(div|canvas) \d+,/);
    }, 12000);

  test("media controls keep page and shadow buttons but omit native playback parts", async () => {
    await using c = await fixture("/media?controls");
    expect(c.ref("video")).toBeTruthy();
    expect(c.ref("audio")).toBeTruthy();
    expect(c.ref("custom")).toBeTruthy();
    expect(
      c.view.elements
        .filter((e) => ["button", "input"].includes(e.tag))
        .map((e) => e.testId)
        .sort(),
    ).toEqual(["clipboard", "custom", "read", "volume", "write"]);
    expect(c.view.text).not.toMatch(/time slider|mute|more options|fullscreen|timeline/i);
  });

  if (hosted)
    for (const guard of ["readonly", "disabled", "redirect", "locked"])
      test(`media controls refuse a ${guard} slider before writing`, async () => {
        await using c = await fixture("/media?controls&guard=" + guard);
        await expect(
          c.run({ kind: "fill", ref: c.ref("volume"), value: "75" }),
        ).rejects.toMatchObject({ code: "permission_denied" });
        expect(await c.run({ kind: "text" })).not.toMatch(/input=|focused/);
      });

  test("media controls fill the page range with input and change, and still edit text", async () => {
    await using c = await fixture("/media?controls");
    expect(await c.run({ kind: "fill", ref: c.ref("volume"), value: " 74 " })).toBeNull();
    expect(await c.run({ kind: "fill", ref: c.ref("volume"), value: "120" })).toBeNull();
    expect(await c.run({ kind: "fill", ref: c.ref("clipboard"), value: " Ada " })).toBeNull();
    expect(await c.run({ kind: "text" })).toContain(
      "input=75 change=75 input=100 change=100 text length=5",
    );
  });

  test("drag delivers page-local data and stepped mouse input, with click approvals", async () => {
    const server = await startFixtureServer();
    try {
      const { id: sessionId } = await caller.session_create({
        localOrigins: [server.url],
        engine: hosted ? "hosted" : "headless",
      });
      const tab = async (suffix = "") => {
        const { id: tabId } = await caller.tab_create({ sessionId });
        const run = (action: Action) => caller.action_run({ tabId, generation: 0, action });
        await run({ kind: "goto", url: `${server.url}/drag${suffix}` });
        const view = (await run({ kind: "snapshot" })) as Observation;
        const ref = (id: string) => {
          if (id === "unknown") return "missing";
          const node = view.elements.find((e) => e.testId === id);
          assert(node, id);
          return node.ref;
        };
        return {
          drag: (from: string, to: string) => run({ kind: "drag", from: ref(from), to: ref(to) }),
          text: () => run({ kind: "text" }),
        };
      };
      const sibling = await tab("?held");
      const { drag, text } = await tab();
      const stale = { code: "stale_snapshot" };
      await expect(drag("unknown", "zone")).rejects.toMatchObject(stale);
      await expect(drag("card", "unknown")).rejects.toMatchObject(stale);
      await expect(drag("card", "card")).rejects.toMatchObject({ code: "invalid_request" });
      for (const pair of [
        ["card", "covered"],
        ["covered", "zone"],
        ["inside", "zone"],
        ["card", "inside"],
      ] as const)
        await expect(drag(pair[0], pair[1])).rejects.toMatchObject(
          hosted ? { code: "permission_denied" } : stale,
        );
      expect(await drag("cancel", "zone")).toBeNull();
      expect(await drag("card", "reject")).toBeNull();
      expect(await text()).toMatch(/start end\s*$/);
      expect(await text()).not.toContain("zone=");
      expect(await drag("card", "zone")).toBeNull();
      expect(await text()).toContain("start zone=ticket-7 end");
      expect(await drag("a", "b")).toBeNull();
      expect(await text()).toContain("down Beta,Alpha");
      expect(await text()).toMatch(/Draft\s+Ready/);
      expect(await drag("p", "q")).toBeNull();
      const pointer = await text();
      expect(pointer).toMatch(/Ready\s+Draft/);
      expect(pointer).toContain(
        `pointerdown mousedown ${"pointermove mousemove ".repeat(8)}pointerup mouseup`,
      );
      expect(pointer).toContain("NotFoundError");
      await expect(drag("card", "hidden")).rejects.toMatchObject(stale);
      await expect(drag("card", "archive")).rejects.toMatchObject({ code: "approval_required" });
      const [pending] = await human.approvals_list();
      assert(pending);
      expect(pending.review).toMatchObject({
        operation: "delete",
        actionLabel: "Drag Ticket to Delete",
      });
      await human.approval_decide({ approvalId: pending.id, decision: "approve_once" });
      expect(await drag("card", "archive")).toBeNull();
      expect(await text()).toMatch(
        /start zone=ticket-7 end down Beta,Alpha start archive=ticket-7 end\s*$/,
      );
      expect(await text()).not.toContain("unexpected");
      await expect(drag("card", "zone")).rejects.toMatchObject(stale);
      expect(await sibling.text()).toMatch(/down\s*$/);
      const store = openStore(join(directory, "browzer.sqlite"));
      try {
        const attempt = store.actions
          .list()
          .find((a) => a.taskId === sessionId && a.request.action.kind === "drag");
        expect(attempt?.consequential).toBe(true);
        expect(store.approvals.get(pending.id)?.status).toBe("consumed");
      } finally {
        store.close();
      }
    } finally {
      await human.stop_all();
      await server.close();
    }
  }, 30000);

  test("table reads page through spans, preserve refs and omit field values", async () => {
    const server = await startFixtureServer();
    try {
      const { id: sessionId } = await caller.session_create({
        localOrigins: [server.url],
        engine: hosted ? "hosted" : "headless",
      });
      const { id: tabId } = await caller.tab_create({ sessionId });
      const run = (action: Action) => caller.action_run({ tabId, generation: 0, action });
      await run({ kind: "goto", url: `${server.url}/tables` });
      const view = (await run({ kind: "snapshot" })) as Observation;
      const ref = (id: string) => view.elements.find((e) => e.testId === id)?.ref ?? "";
      await run({ kind: "fill", ref: ref("note"), value: "typed-canary" });
      const list = await run({ kind: "table" });
      assert(list && typeof list === "object" && "tables" in list);
      expect(list.tables.map((t) => [t.caption, t.total])).toEqual([
        ["Region Area Area", 2],
        ["", 1],
        ["", 1],
        ["", 1],
        ["Log", 150],
      ]);
      const read = async (ref: string, offset = 0) => {
        const page = await run({ kind: "table", ref, offset });
        assert(page && typeof page === "object" && "rows" in page);
        expect(JSON.stringify(page).length).toBeLessThanOrEqual(16000);
        return page;
      };
      const [, nested, grid, aria, log] = list.tables;
      assert(nested && grid && aria && log);
      expect(await read(ref("regions"))).toEqual({
        columns: ["Region", "Area", "Area"],
        rows: [
          ["North", "Coast", "Coast"],
          ["North", "Port", "Bay"],
        ],
        offset: 0,
        total: 2,
        truncated: false,
      });
      expect((await read(ref("regions"), 1)).rows).toEqual([["North", "Port", "Bay"]]);
      expect(await read(grid.ref)).toMatchObject({ columns: [], rows: [["OK"]] });
      expect((await read(aria.ref)).rows).toEqual([["One"]]);
      expect((await read(nested.ref)).rows).toEqual([["Bay"]]);
      const first = await read(log.ref);
      expect(first).toMatchObject({
        columns: ["ID", "Notes"],
        total: 150,
        offset: 0,
        truncated: true,
        nextOffset: first.rows.length,
      });
      const last = await read(log.ref, first.nextOffset);
      expect([...first.rows, ...last.rows]).toEqual(
        Array.from({ length: 150 }, (_, i) => [String(i + 1), "note ".repeat(36).trim()]),
      );
      expect(last.rows[99 - last.offset]?.[0]).toBe("100");
      expect(last.rows.at(-1)?.[0]).toBe("150");
      expect(last).toMatchObject({ total: 150, truncated: false });
      await expect(read(ref("title"))).rejects.toThrow("The referenced element is not a table.");
      await run({ kind: "table" });
      await expect(read(grid.ref)).rejects.toMatchObject({ code: "stale_snapshot" });
      await run({ kind: "snapshot" });
      for (const kind of ["table", "text"] as const)
        await expect(run({ kind, ref: ref("regions") })).rejects.toMatchObject({
          code: "stale_snapshot",
        });
    } finally {
      await human.stop_all();
      await server.close();
    }
  });

  test("classifies a private Send label without storing it in approval, action or activity", async () => {
    const name = "Send private-493";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(
          `<input type="password" value="${name}"><dialog open>Order for Alice
          <button type="button" data-testid="go">${name}</button></dialog>`,
          { headers: { "Content-Type": "text/html" } },
        ),
    });
    try {
      const { origin } = server.url;
      const { id: sessionId } = await caller.session_create({
        localOrigins: [origin],
        engine: hosted ? "hosted" : "headless",
      });
      const { id: tabId } = await caller.tab_create({ sessionId });
      const run = (action: Action) => caller.action_run({ tabId, generation: 0, action });
      await run({ kind: "goto", url: origin });
      const snapshot = (await run({ kind: "snapshot" })) as Observation;
      const ref = snapshot.elements.find((e) => e.testId === "go")?.ref;
      assert(ref);
      const click = () => run({ kind: "click", ref });
      const error = await click().catch((e) => e);
      expect(error).toMatchObject({ code: "approval_required" });
      const [pending] = await human.approvals_list();
      assert(pending);
      expect(pending.review).toMatchObject({ operation: "send", actionLabel: "…" });
      await human.approval_decide({ approvalId: pending.id, decision: "approve_once" });
      await click();
      const store = openStore(join(directory, "browzer.sqlite"));
      try {
        const approval = store.approvals.get(pending.id);
        const actions = store.actions
          .list()
          .filter((a) => a.taskId === sessionId && a.consequential);
        const activity = store.events.list(sessionId);
        expect(approval?.status).toBe("consumed");
        expect(actions).toHaveLength(2);
        expect(activity.some((e) => "kind" in e && e.kind === "click")).toBe(true);
        expect(JSON.stringify([error, pending, approval, actions, activity])).not.toContain(
          "private-493",
        );
      } finally {
        store.close();
      }
    } finally {
      await human.stop_all();
      await server.stop(true);
    }
  });

  for (const [container, open, close] of [
    ["dialog", "<dialog open>", "</dialog>"],
    ["role=dialog", '<div role="dialog">', "</div>"],
    ["form in dialog", "<dialog open><form>", "</form></dialog>"],
  ] as const) {
    for (const terms of ["visible text", "editable fields"]) {
      test(`${container} requires a new approval for changed ${terms}`, async () => {
        const text = terms === "visible text";
        const initial = "Transfer 50 to Alice";
        const replacement = "Transfer 5000 to Bob";
        const content = text
          ? `<span id="terms">${initial}</span>`
          : 'Transfer <input name="amount" value="50"> to <input name="recipient" value="Alice">';
        const change = Promise.withResolvers<void>();
        const changed = Promise.withResolvers<void>();
        let handled = 0;
        // The page changes its own transaction after approval, without a new observation.
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(req) {
            const path = new URL(req.url).pathname;
            if (path === "/change") await change.promise;
            if (path === "/changed") changed.resolve();
            if (path === "/confirmed") handled++;
            if (path !== "/") return new Response("OK");
            return new Response(
              `${open}${content} <button type="button">Confirm</button>${close}
              <script>
                document.querySelector("button").onclick = () => {
                  const xhr = new XMLHttpRequest();
                  xhr.open("POST", "/confirmed", false);
                  xhr.send();
                };
                fetch("/change").then(() => {
                  const terms = document.querySelector("#terms");
                  if (terms) terms.textContent = "${replacement}";
                  else {
                    document.querySelector("[name=amount]").value = "5000";
                    document.querySelector("[name=recipient]").value = "Bob";
                  }
                  fetch("/changed");
                });
              </script>`,
              { headers: { "Content-Type": "text/html" } },
            );
          },
        });
        try {
          const { origin } = server.url;
          const { id: sessionId } = await caller.session_create({
            localOrigins: [origin],
            engine: hosted ? "hosted" : "headless",
          });
          const { id: tabId } = await caller.tab_create({ sessionId });
          const run = (action: Action) => caller.action_run({ tabId, generation: 0, action });
          await run({ kind: "goto", url: origin });
          const snapshot = (await run({ kind: "snapshot" })) as Observation;
          const ref = snapshot.elements.find((e) => e.label === "Confirm")?.ref;
          if (!ref) throw Error("Missing Confirm");
          const click = () => run({ kind: "click", ref });
          await expect(click()).rejects.toMatchObject({ code: "approval_required" });
          const [original] = await human.approvals_list();
          if (!original) throw Error("Missing approval");
          const approvalId = original.id;
          await human.approval_decide({ approvalId, decision: "approve_once" });
          change.resolve();
          await changed.promise;
          const retry = await click().catch((e) => e);
          const [next] = await human.approvals_list();
          const old = await caller.approval_status({ approvalId });
          expect({
            result: retry?.code,
            handled,
            originalUsable: old.status === "approved" || old.status === "pending",
            ...(text && {
              before: reviewText(original.review.details).text,
              after: next && reviewText(next.review.details).text,
            }),
          }).toEqual({
            result: "approval_required",
            handled: 0,
            originalUsable: false,
            ...(text && {
              before: expect.stringContaining(initial),
              after: expect.stringContaining(replacement),
            }),
          });
          expect(next).toMatchObject({ id: retry.approvalId, status: "pending" });
          expect(next?.id).not.toBe(approvalId);
        } finally {
          change.resolve();
          await human.stop_all();
          await server.stop(true);
        }
      });
    }
  }

  test("observe loads, fills and submits a form in three calls with fresh refs", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(
          `<form action="/search" onsubmit="event.preventDefault();document.body.textContent='Results for '+this.q.value">
         <input type="search" data-testid="field" name="q"><button>Search</button></form>`,
          { headers: { "Content-Type": "text/html" } },
        ),
    });
    try {
      const { id: sessionId } = await caller.session_create({
        localOrigins: [server.url.origin],
        engine: hosted ? "hosted" : "headless",
      });
      const { id: tabId } = await caller.tab_create({ sessionId });
      async function run(action: Action) {
        const result = await caller.action_run({
          tabId,
          generation: 0,
          action,
          observe: "snapshot",
        });
        assert(
          result && typeof result === "object" && "observation" in result && result.observation,
          JSON.stringify(result),
        );
        expect(result.actionResult).toBeNull();
        assert("text" in result.observation);
        return result.observation;
      }
      function field(view: Observation) {
        const ref = view.elements.find((e) => e.testId === "field")?.ref;
        assert(ref);
        return ref;
      }
      const ref = field(await run({ kind: "goto", url: server.url.href }));
      const next = field(await run({ kind: "fill", ref, value: "boots" }));
      expect(next).not.toBe(ref);
      expect((await run({ kind: "submit", ref: next })).text).toContain("Results for boots");
    } finally {
      await human.stop_all();
      await server.stop(true);
    }
  });

  describe("submit contract", () => {
    let server: ReturnType<typeof Bun.serve>;
    afterEach(async () => {
      await human.stop_all();
      await server.stop(true);
    });

    async function form(html: string, pause?: number) {
      const events: string[] = [],
        requests: string[] = [];
      // Synchronous fixture reports survive navigation and are visible even during approval.
      const watch = `<link rel="icon" href="data:,"><script>
        function record(name) {
          const xhr = new XMLHttpRequest();
          xhr.open("POST", "/event/" + name, false);
          xhr.send();
        }
        for (const type of ["keydown","keyup","pointerdown","pointerup","click","submit"])
          window.addEventListener(type, e => record(type === "click" ? "click:" + e.target.id :
            type === "submit" ? "submit:" + (e.submitter?.id || "-") : type), true);
      </script>`;
      server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const { pathname, search } = new URL(req.url);
          if (pathname.startsWith("/event/")) {
            events.push(pathname.slice(7));
            return new Response(null);
          }
          if (pathname === "/favicon.ico") return new Response(null);
          if (pathname !== "/") requests.push(`${req.method} ${pathname}${search}`);
          if (pathname === "/register" && pause) await Bun.sleep(pause);
          return new Response(
            pathname === "/" ? (pause === undefined ? watch : "") + html : "Results for boots",
            {
              headers: { "Content-Type": "text/html" },
            },
          );
        },
      });
      const { origin } = server.url;
      const { id: sessionId } = await caller.session_create({
        localOrigins: [origin],
        engine: hosted ? "hosted" : "headless",
      });
      const { id: tabId } = await caller.tab_create({ sessionId });
      const run = (action: Action, generation = 0) =>
        caller.action_run({ tabId, generation, action });
      await run({ kind: "goto", url: origin });
      async function observe(generation = 0) {
        const view = (await run({ kind: "snapshot" }, generation)) as Observation;
        return (id: string) => {
          const ref = view.elements.find((e) => e.testId === id)?.ref;
          assert(ref, `Missing ${id}`);
          return ref;
        };
      }
      const ref = await observe();
      const act = (kind: "click" | "submit" = "submit", id = "field") =>
        run({ kind, ref: ref(id) });
      async function review(kind: "click" | "submit" = "submit", id = "field") {
        const result = await act(kind, id).catch((e) => e);
        expect({ code: result?.code, events, requests }).toEqual({
          code: "approval_required",
          events: [],
          requests: [],
        });
        const [pending] = await human.approvals_list();
        assert(pending && pending.id === result.approvalId);
        return pending;
      }
      return { sessionId, tabId, run, observe, ref, origin, events, requests, act, review };
    }

    const field = '<input data-testid="field" name="qty" value="1">';
    const buy = '<button id="buy" data-testid="buy" formaction="/order">Buy now</button>';
    const order = `<form action="/fallback" method="post">${field}${buy}</form>`;
    const pressed = (id: string) => ["pointerdown", "pointerup", `click:${id}`, `submit:${id}`];
    const approve = (approvalId: string) =>
      human.approval_decide({ approvalId, decision: "approve_once" });

    const registration = `<form action="/confirmed" method="post">${field}<button>Register</button></form>
      <script>document.forms[0].onsubmit = async e => {
        e.preventDefault(); await fetch('/register', {method: 'POST'}); location.assign('/confirmed');
      }</script>`;

    for (const ms of [0, 300, 1500, 5000]) {
      test(`settle observes one approved submission after ${ms}ms`, async () => {
        const f = await form(registration, ms);
        await approve((await f.review()).id);
        const start = performance.now();
        const result = await caller.action_run({
          tabId: f.tabId,
          generation: 0,
          action: { kind: "submit", ref: f.ref("field") },
          observe: "snapshot",
        });
        const elapsed = performance.now() - start;
        expect(f.requests.filter((r) => r.startsWith("POST"))).toEqual(["POST /register"]);
        const events = await human.events_list({ taskId: f.sessionId });
        expect(events.filter((e) => e.kind === "submit" && e.outcome === "completed")).toHaveLength(
          1,
        );
        const capped = ms > 3000;
        if (capped) {
          expect(elapsed).toBeGreaterThan(2700);
          expect(elapsed).toBeLessThan(3800);
        }
        expect(result).toMatchObject({
          actionResult: null,
          observation: {
            url: f.origin + (capped ? "/" : "/confirmed"),
            text: expect.stringContaining(capped ? "Register" : "Results for boots"),
          },
        });
      });
    }

    test("settle preserves the completed submission when the session closes", async () => {
      const f = await form(registration, 5000);
      await approve((await f.review()).id);
      expect(await f.act()).toBeNull();
      await until(() => f.requests.length > 0);
      await caller.session_close({ sessionId: f.sessionId });
      const events = await human.events_list({ taskId: f.sessionId });
      expect(events.filter((e) => e.kind === "submit" && e.outcome).map((e) => e.outcome)).toEqual([
        "approval_required",
        "completed",
      ]);
    });

    for (const kind of ["click", "submit"] as const) {
      test(`${kind} searches via the first associated button in tree order without approval`, async () => {
        const f =
          await form(`<button id="search" data-testid="search" form="s" formaction="/search">Search</button>
          <form id="s" action="/wrong"><input type="search" data-testid="field" name="q" value="boots">
          <button id="later">Search again</button></form>`);
        expect(await f.act(kind, kind === "click" ? "search" : "field")).toBeNull();
        expect(f.events).toEqual(pressed("search"));
        await until(() => f.requests.length > 0);
        expect(await f.run({ kind: "text" })).toContain("Results for boots");
        expect(f.requests).toEqual(["GET /search?q=boots"]);
      });

      test(`${kind} follows a link directly`, async () => {
        const f = await form('<a data-testid="field" id="next" href="/next">Next</a>');
        expect(await f.act(kind)).toBeNull();
        expect(f.events).toEqual(["pointerdown", "pointerup", "click:next"]);
        expect(f.requests).toEqual(["GET /next"]);
      });

      test(`${kind} on a purchase button requires approval and submits once`, async () => {
        const f = await form(order);
        const pending = await f.review(kind, "buy");
        expect(pending.review).toMatchObject({
          operation: "purchase",
          destination: `${f.origin}/order`,
        });
        await approve(pending.id);
        expect(await f.act(kind, "buy")).toBeNull();
        expect(f.events).toEqual(pressed("buy"));
        expect(f.requests).toEqual(["POST /order"]);
      });

      test(`${kind} blocks a destination swapped by the approved button's click handler`, async () => {
        const f = await form(
          order.replace("<button", `<button onclick="this.formAction='/changed'"`),
        );
        const id = kind === "click" ? "buy" : "field";
        await approve((await f.review(kind, id)).id);
        await expect(f.act(kind, id)).rejects.toMatchObject({ code: "permission_denied" });
        expect(f.events).toEqual(pressed("buy"));
        expect(f.requests).toEqual([]);
      });
    }

    test("a form ref is invalid and leaves the submit button available for review", async () => {
      const f = await form(`<form data-testid="order" method="post">
        <fieldset hidden><button>Next</button></fieldset>
        ${field}${buy}</form>`);
      await expect(f.act("submit", "order")).rejects.toMatchObject({ code: "invalid_request" });
      expect(await human.approvals_list()).toEqual([]);
      const pending = await f.review("submit", "buy");
      expect(pending.review).toMatchObject({
        operation: "purchase",
        destination: `${f.origin}/order`,
      });
      await approve(pending.id);
      expect(await f.act("submit", "buy")).toBeNull();
      expect(f.events).toEqual(pressed("buy"));
      expect(f.requests).toEqual(["POST /order"]);
    });

    test("field submission requires the same purchase review and digest as its default button", async () => {
      const f = await form(order);
      const click = await f.review("click", "buy");
      await human.approval_decide({ approvalId: click.id, decision: "reject" });
      const pending = await f.review();
      const { details, destination, actionLabel } = click.review;
      expect(reviewText(details).digest).toBeTruthy();
      expect(pending.review).toMatchObject({
        operation: "purchase",
        details,
        destination,
        actionLabel,
      });
      await approve(pending.id);
      expect(await f.act()).toBeNull();
      expect(f.events).toEqual(pressed("buy"));
      expect(f.requests).toEqual(["POST /order"]);
      expect((await caller.approval_status({ approvalId: pending.id })).status).toBe("consumed");
    });

    test("one implicit field without a button submits its reviewed form", async () => {
      const f = await form(
        `<form method="post" action="/reserve">${field}<input type="hidden" name="item" value="boots"></form>`,
      );
      const pending = await f.review();
      expect(pending.review).toMatchObject({
        operation: "submit",
        destination: `${f.origin}/reserve`,
      });
      expect(reviewText(pending.review.details).text).toContain("qty: 1");
      await approve(pending.id);
      expect(await f.act()).toBeNull();
      expect(f.events).toEqual(["submit:-"]);
      expect(f.requests).toEqual(["POST /reserve"]);
    });

    for (const [name, html] of [
      [
        "disabled default before an enabled fallback",
        `<form action="/wrong">${field}<button disabled>Search</button><button>Next</button></form>`,
      ],
      [
        "two implicit fields without a button",
        `<form action="/wrong">${field}<input type="email"></form>`,
      ],
      [
        "script-driven chat field without an owner",
        '<input data-testid="field" onkeydown="record(\'chat\')">',
      ],
      ...['type="password"', 'autocomplete="cc-number"', 'type="file"'].map(
        (attr) =>
          [
            attr,
            `<form action="/wrong"><input data-testid="field" ${attr}><button>Search</button></form>`,
          ] as const,
      ),
    ] as const) {
      test(`refuses ${name} without page input`, async () => {
        const f = await form(html);
        const result = await f.act().catch((e) => e);
        expect([result?.code, f.events, f.requests]).toEqual(["permission_denied", [], []]);
      });
    }

    test("refuses a field privately edited during takeover after a fresh snapshot", async () => {
      const f = await form(
        `<form action="/search"><input autofocus data-testid="field" oninput="record('edited')"><button>Search</button></form>`,
      );
      const { tabId } = f;
      const { generation } = await human.takeover({ tabId });
      await human.human_input({ tabId, generation, input: { kind: "text", text: "owner entry" } });
      const back = await human.handback({ tabId, generation });
      const ref = (await f.observe(back.generation))("field");
      expect(f.events.splice(0)).toEqual(["edited"]);
      await expect(f.run({ kind: "submit", ref }, back.generation)).rejects.toMatchObject({
        code: "permission_denied",
      });
      expect([f.events, f.requests]).toEqual([[], []]);
    });

    test("a new snapshot expires the old field ref", async () => {
      const f = await form(order);
      await f.observe();
      await expect(f.act()).rejects.toMatchObject({ code: "stale_snapshot" });
      expect([f.events, f.requests]).toEqual([[], []]);
    });

    for (const change of ["field", "destination"]) {
      test(`a changed ${change} needs a new approval before input`, async () => {
        const f = await form(
          order +
            `<input data-testid="edit" oninput="document.getElementById('buy').formAction='/other'">`,
        );
        const first = await f.review();
        await approve(first.id);
        await f.run({
          kind: "fill",
          ref: f.ref(change === "field" ? "field" : "edit"),
          value: "3",
        });
        const next = await f.review();
        expect(next.id).not.toBe(first.id);
        expect(next.review.details).not.toBe(first.review.details);
        if (change === "field") expect(reviewText(next.review.details).text).toContain("qty: 3");
        else expect(next.review.destination).toBe(`${f.origin}/other`);
      });
    }

    test("a standing purchase grant covers both the button and its field", async () => {
      const f = await form(order.replace("<form", '<form onsubmit="return false"'));
      const grant = await human.grant_create({
        agentId: caller.agentId,
        operation: "purchase",
        resources: [f.origin],
        reusable: true,
        expiresAt: Date.now() + 60000,
      });
      try {
        expect(await f.act("click", "buy")).toBeNull();
        expect(await f.act()).toBeNull();
        expect(f.events).toEqual([...pressed("buy"), ...pressed("buy")]);
        expect(f.requests).toEqual([]);
      } finally {
        await human.grant_revoke({ grantId: grant.id });
      }
    });
  });
});
