// macOS, after desktop bundle: bun tests/owner-probe.ts --agents 25 --engine headless --out DIR
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { _electron, type ElectronApplication } from "playwright-core";
import { type Client, connect, openSession } from "../packages/sdk";
import { type LoadEvent, runAgent } from "./agent-load";
import { until } from "./client";
import { startFixtureServer } from "./fixtures/server";
import { overlap } from "./overlap";
import { compare, delivered, type Samples, summarizePhase, verdict } from "./owner-metrics";
import { memoryCheck } from "./probe";

async function measure(
  app: ElectronApplication,
  url: string,
  profile: boolean,
  diagnose: boolean,
  workload: () => Promise<unknown>,
  grid?: { n: number; origin: string; dial: (name: string) => Promise<Client> },
) {
  await app.firstWindow({ timeout: 10000 });
  const chrome = () => app.windows().find((p) => p.url() === "browzer://chrome/");
  for (let i = 0; i < 200 && !chrome(); i++) await Bun.sleep(50);
  const shell = chrome();
  assert(shell);
  await shell.waitForLoadState();
  await shell.evaluate(`window.browzer.send("navigate", ${JSON.stringify(url)})`);
  const context = app.context();
  const find = () => context.pages().find((p) => p.url() === url);
  for (let i = 0; i < 200 && !find(); i++) await Bun.sleep(50);
  const page = find();
  assert(page);
  await page.waitForLoadState();
  const setup = { url, profile, diagnose, origin: performance.timeOrigin };
  const main = await app.evaluateHandle(
    async ({ app, webContents, BrowserWindow }, { url, profile, diagnose, origin }) => {
      const owner = webContents.getAllWebContents().find((w) => w.getURL() === url);
      if (!owner || BrowserWindow.getAllWindows().some((w) => w.isVisible()))
        throw Error("Not hidden");
      // Keep rAF running without ever showing the window.
      owner.setBackgroundThrottling(false);
      // Use the runner's clock for ticks, lifecycle events, SDK calls and keys.
      const offset = performance.timeOrigin - origin;
      const now = () => performance.now() + offset;
      const pages: { open: number; close?: number }[] = [];
      const exits: { ms: number; type: string; reason: string }[] = [];
      const failures: unknown[] = [];
      const retries: string[] = [];
      if (diagnose) {
        // Join a failed command to its own window by exception identity. Never copy
        // command payloads, navigation URLs, arbitrary messages or renderer stacks.
        const commands = new WeakMap<Error, object>();
        const frames = (e: Error) =>
          e?.stack?.match(/(?:main\.cjs|node:[\w/.-]+):\d+:\d+/g)?.slice(0, 6);
        Object.assign(process, {
          browzerDriverFailure(error: Error, op: string, action?: string, generation?: number) {
            const message = [
              "Cannot find context with specified id",
              "Execution context was destroyed.",
              "Inspected target navigated or closed",
              "No frame with given id found",
              "Observe the page again",
              "Ownership changed",
              "Page closed",
              "Cancelled",
            ].includes(error?.message)
              ? error.message
              : "[redacted]";
            const name = /^(?:Error|TypeError|Refusal|AbortError|TimeoutError)$/.test(error?.name)
              ? error.name
              : "[redacted]";
            failures.push({
              ms: now(),
              op,
              action,
              generation,
              name,
              message,
              stack: frames(error),
              ...commands.get(error),
            });
          },
        });
        app.on("browser-window-created", (_, win) => {
          const eventsEmitter: NodeJS.EventEmitter = win.webContents;
          eventsEmitter.on("browzer-read-retry", (kind: string) => retries.push(kind));
          const window = win.id;
          const debug = win.webContents.debugger;
          const events: { ms: number; method: string; context?: number }[] = [];
          debug.on("message", (_, method, data) => {
            if (
              /^(Page\.(frameNavigated|frameStartedNavigating|domContentEventFired|loadEventFired)|Runtime\.executionContext(sCleared|Destroyed|Created))$/.test(
                method,
              )
            )
              events.push({
                ms: now(),
                method,
                context: data.context?.id ?? data.executionContextId,
              });
          });
          const send = debug.sendCommand.bind(debug);
          debug.sendCommand = (method, params, session) => {
            const start = now();
            const call = Error();
            const result = send(method, params, session);
            void result.then(
              (reply) => {
                if (method === "Page.createIsolatedWorld")
                  events.push({ ms: now(), method, context: reply.executionContextId });
              },
              (error) => {
                if (error && typeof error === "object")
                  commands.set(error, {
                    window,
                    method,
                    start,
                    context: params?.contextId,
                    args: Object.values(params ?? {}).map((v) => typeof v),
                    caller: frames(call),
                    events,
                  });
              },
            );
            return result;
          };
        });
      }
      app.on("browser-window-created", (_, win) => {
        const page: (typeof pages)[number] = { open: now() };
        pages.push(page);
        win.webContents.once("destroyed", () => {
          page.close = now();
        });
      });
      app.on("child-process-gone", (_, { type, reason }) =>
        exits.push({ ms: now(), type, reason }),
      );
      const session = profile
        ? new (process.getBuiltinModule("inspector/promises").Session)()
        : null;
      session?.connect();
      await session?.post("Profiler.enable");
      const start = now();
      await session?.post("Profiler.start");
      const started = now();
      const ticks: { ms: number; delay: number; cpuMs: number }[] = [];
      let last = now();
      let cpu = process.threadCpuUsage();
      const timer = setInterval(() => {
        const ms = now();
        const next = process.threadCpuUsage();
        const cpuMs = (next.user + next.system - cpu.user - cpu.system) / 1000;
        ticks.push({ ms, delay: Math.max(0, ms - last - 10), cpuMs });
        last = ms;
        cpu = next;
      }, 10);
      return {
        now,
        read: () => ticks.splice(0),
        async finish() {
          clearInterval(timer);
          const stop = now();
          const result = await session?.post("Profiler.stop");
          const stopped = now();
          session?.disconnect();
          return {
            pages,
            exits,
            failures,
            retries,
            start,
            started,
            stop,
            stopped,
            profile: result?.profile,
          };
        },
      };
    },
    setup,
  );
  const sync = [];
  for (let i = 0; i < 5; i++) {
    const before = performance.now();
    const stamp = await main.evaluate((m) => m.now());
    sync.push({ before, stamp, after: performance.now() });
  }
  const cdp = await context.newCDPSession(page);
  await cdp.send("Runtime.enable");
  await cdp.send("Runtime.addBinding", { name: "browzerAck" });
  const sent: number[] = [];
  const acks: { id: number; ms: number }[] = [];
  cdp.on("Runtime.bindingCalled", ({ name, payload }) => {
    if (name === "browzerAck") acks.push({ id: Number(payload), ms: performance.now() });
  });
  const take = async () => {
    const [ticks, renderer] = await Promise.all([
      main.evaluate((m) => m.read()),
      page.evaluate<Pick<Samples, "frameMs" | "longTaskMs">>("window.take()"),
    ]);
    return { ticks, mainDelayMs: ticks.map((t) => t.delay), ...renderer };
  };
  // Allow the newly attached owner view to settle before sending the first key.
  await Bun.sleep(1000);
  await take();
  async function phase(work: () => Promise<unknown>) {
    const first = sent.length;
    const offset = acks.length;
    const start = performance.now();
    const pending: Promise<unknown>[] = [];
    // A different private-use character identifies each event across all phases.
    const timer = setInterval(() => {
      const key = String.fromCodePoint(0xe000 + sent.length);
      sent.push(performance.now());
      pending.push(cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key }));
    }, 20);
    await work().finally(() => clearInterval(timer));
    const wallMs = performance.now() - start;
    await Promise.all(pending);
    const { ticks, ...metrics } = await take();
    const received = acks.slice(offset);
    const count = sent.length - first;
    const inOrder = delivered(first, count, received);
    const keyMs = received.flatMap(({ id, ms }) => {
      const t = sent[id];
      return t === undefined || id < first ? [] : [ms - t];
    });
    const samples = { ...metrics, keyMs };
    return {
      start,
      wallMs,
      ticks,
      sent: count,
      received: received.length,
      inOrder,
      samples,
      stats: summarizePhase(samples),
    };
  }
  if (grid) {
    // Electron can report the new shell's embedded home page before its chrome.
    const second = () => app.windows().find((p) => p !== shell && p.url() === shell.url());
    await shell.evaluate('window.browzer.send("command", "window")');
    await until(() => !!second());
    const panel = second();
    assert(panel);
    await panel.waitForLoadState();
    const cmd = (name: string) => panel.evaluate(`window.browzer.send("command", "${name}")`);
    const clients = await Promise.all(Array.from({ length: 5 }, (_, i) => grid.dial(`grid-${i}`)));
    const sessions = await Promise.all(
      clients.map((client) => openSession(client, { localOrigins: [grid.origin] })),
    );
    const tabs = await Promise.all(
      Array.from({ length: grid.n }, async (_, i) => {
        const s = sessions[i % sessions.length];
        assert(s);
        const tab = await s.newPage();
        await tab.goto(`${grid.origin}/dashboard?seed=${i}`);
        return tab;
      }),
    );
    const counts = await app.evaluateHandle(({ app, BrowserWindow }, origin) => {
      const samples: { event: string; ms: number }[] = [];
      const smoke = app as Electron.App & { trackFixtureGrid(cb: (event: string) => void): void };
      smoke.trackFixtureGrid((event) =>
        samples.push({ event, ms: performance.timeOrigin - origin + performance.now() }),
      );
      return () => {
        if (BrowserWindow.getAllWindows().some((w) => w.isVisible() || w.isFocused()))
          throw Error("Expected hidden, unfocused windows");
        return samples.splice(0);
      };
    }, performance.timeOrigin);
    let running = true;
    let reads = 0;
    const workers = Promise.all(
      tabs.map(async (tab, i) => {
        await Bun.sleep((1000 * i) / tabs.length);
        while (running) {
          const next = performance.now() + 1000;
          assert.match(await tab.text(), /Stations by activity/);
          reads++;
          await Bun.sleep(Math.max(0, next - performance.now()));
        }
      }),
    );
    // Surface an early worker failure during the current sample, then clean up the app.
    void workers.catch(() => {});
    const phases: Record<string, Awaited<ReturnType<typeof phase>>> = {};
    const runs = [];
    const agents = panel.locator("article.agents");
    let previous = "A";
    try {
      // Each arm occupies each position once. C leaves the grid tab open but inactive.
      for (const arm of "ABCBCACAB") {
        memoryCheck();
        if (arm === "B" || (arm === "C" && previous === "A") || (arm === "A" && previous === "C")) {
          await cmd("agents");
          await agents.waitFor();
          const button = panel.getByRole("button", { name: "Grid", exact: true });
          await button.evaluate((el) => (el as HTMLElement).click());
          await until(async () => (await panel.locator("[data-tile]").count()) === grid.n);
          assert.equal(await panel.evaluate(() => document.hidden), false);
        }
        if (arm !== "B" && previous !== arm) {
          await cmd(arm === "A" ? "close" : "previous");
          await agents.waitFor({ state: "detached" });
        }
        previous = arm;
        await Bun.sleep(1600);
        await take();
        const before = loadavg();
        const initial = reads;
        const sample = await phase(() => Promise.race([Bun.sleep(6000), workers]));
        const after = loadavg();
        const captures = (await counts.evaluate((get) => get())).filter(
          ({ ms }) => ms >= sample.start && ms < sample.start + sample.wallMs,
        );
        const starts = captures.filter((e) => e.event === "start").length;
        const frames = captures.length - starts;
        const id: string = `${arm}${1 + Math.floor(runs.length / 3)}`;
        const image = await panel.evaluate(() => {
          const img = document.querySelector<HTMLImageElement>("[data-tile] img");
          return img && [img.naturalWidth, img.naturalHeight];
        });
        phases[id] = sample;
        runs.push({ id, before, after, starts, frames, image, reads: reads - initial });
        console.log(id, "starts", starts, "frames", frames, "reads", reads - initial);
        assert(reads > initial && (arm !== "B" || (frames > 0 && image?.[0])));
      }
    } finally {
      running = false;
      await workers;
      await Promise.all(sessions.map((s) => s.complete()));
      await Promise.all(clients.map((c) => c.close()));
    }
    return { sync, main: await main.evaluate((m) => m.finish()), phases, runs, sent, acks };
  }
  const warmup = await phase(() => Bun.sleep(2000));
  const baseline = await phase(() => Bun.sleep(5000));
  const loaded = await phase(workload);
  const recovery = await phase(() => Bun.sleep(5000));
  return {
    sync,
    main: await main.evaluate((m) => m.finish()),
    phases: { warmup, baseline, loaded, recovery },
    comparison: compare(baseline.samples, loaded.samples),
    sent,
    acks,
  };
}

async function track(owned: Set<number>) {
  const ps = Bun.spawn(["/bin/ps", "-axo", "pid=,ppid="]);
  const rows = (await new Response(ps.stdout).text())
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number) as [number, number]);
  assert.equal(await ps.exited, 0);
  for (const p of owned) for (const [pid, parent] of rows) if (p === parent) owned.add(pid);
  return rows.filter(([pid]) => owned.has(pid)).length;
}

async function run(
  n: number,
  engine: "headless" | "hosted",
  out: string,
  profile: boolean,
  diagnose: boolean,
  grid: boolean,
) {
  memoryCheck();
  const before = loadavg();
  const dir = mkdtempSync(join(tmpdir(), "bz-owner-"));
  const socketPath = join(dir, "agents/browzer.sock");
  const site = await startFixtureServer();
  const fixture = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    development: false,
    fetch: () => new Response(Bun.file(join(import.meta.dir, "fixtures/owner.html"))),
  });
  const swift = Bun.spawn(["swift", join(import.meta.dir, "desktop.swift")], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = swift.stdout.getReader();
  let data = "";
  const owned = new Set<number>();
  const events: LoadEvent[] = [];
  const openings: { name: string; start: number; end: number }[] = [];
  const errors: { name: string; ms: number; kind: string; error: string }[] = [];
  let app: ElectronApplication | undefined;
  let monitor: ReturnType<typeof setInterval> | undefined;
  let result: Awaited<ReturnType<typeof measure>>;
  try {
    const decoder = new TextDecoder();
    const read = async () => {
      const { value, done } = await reader.read();
      data += decoder.decode(value);
      return !done;
    };
    assert(await read(), "Desktop sampler failed");
    const drain = (async () => {
      while (await read()) {}
    })();
    const desktop = await _electron.launch({
      executablePath: require("electron"),
      args: [
        join(import.meta.dir, "../apps/desktop"),
        `--user-data-dir=${dir}`,
        "--use-mock-keychain",
        "--disable-audio-output",
        "--no-error-dialogs",
        "--no-proxy-server",
      ],
      env: {
        PATH: "/usr/bin:/bin",
        HOME: dir,
        TMPDIR: dir,
        PLAYWRIGHT_BROWSERS_PATH:
          process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), "Library/Caches/ms-playwright"),
        BROWZER_SMOKE_DIR: dir,
        BROWZER_PRESET: "balanced",
        BROWZER_LOAD_ORIGIN: site.url,
      },
      timeout: 15000,
    });
    app = desktop;
    const pid = desktop.process().pid;
    assert(pid);
    console.log({ pid, sampler: swift.pid, dir, before });
    owned.add(pid);
    monitor = setInterval(() => void track(owned), 350);
    await track(owned);
    const owner: Pick<Client, "grant_create"> = {
      grant_create: ({ agentId }) =>
        desktop.evaluate(({ app }, id) => {
          const smoke = app as Electron.App & {
            grantFixtureSubmit(id: string): ReturnType<Client["grant_create"]>;
          };
          return smoke.grantFixtureSubmit(id);
        }, agentId),
    };
    const dial = async (name: string): Promise<Client> => {
      const c = await connect({ name, socketPath });
      return {
        ...c,
        session_create: (p, signal) => c.session_create({ ...p, engine }, signal),
        async tab_create(p, signal) {
          const start = performance.now();
          try {
            return await c.tab_create(p, signal);
          } finally {
            openings.push({ name, start, end: performance.now() });
          }
        },
        async action_run(p, signal) {
          try {
            return await c.action_run(p, signal);
          } catch (error) {
            errors.push({ name, ms: performance.now(), kind: p.action.kind, error: String(error) });
            throw error;
          }
        },
      };
    };
    const record = (e: LoadEvent) => events.push(e);
    const workload = () => {
      // Match the original hosted-10 workload duration for the idle control.
      if (!n) return Bun.sleep(2737);
      const deadline = performance.now() + 100000;
      return Promise.all(
        Array.from({ length: n }, (_, i) => {
          const name = `agent-${i + 1}`;
          return runAgent(name, () => dial(name), site.url, owner, record, deadline);
        }),
      );
    };
    result = await measure(
      desktop,
      fixture.url.href,
      profile,
      diagnose,
      workload,
      grid ? { n, origin: site.url, dial } : undefined,
    );
    await desktop.close();
    app = undefined;
    assert.equal(swift.exitCode, null);
    swift.stdin.end();
    await drain;
    assert.equal(await swift.exited, 0);
  } finally {
    clearInterval(monitor);
    try {
      await app?.close();
    } finally {
      if (swift.exitCode === null) swift.stdin.end();
      await Promise.all([swift.exited, site.close(), fixture.stop(true)]);
      await until(async () => (await track(owned)) === 0);
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const desktop = verdict(
    data
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
    owned,
  );
  const load = grid ? { sessions: 5, tabs: n } : overlap(events);
  const after = loadavg();
  mkdirSync(out, { recursive: true });
  const file = join(out, `${engine}-${n}-${Date.now()}.json`);
  const run = { engine, n, preset: "balanced", before, after, desktop, pids: [...owned], openings };
  writeFileSync(file, JSON.stringify({ ...run, load, events, errors, ...result }), { flag: "wx" });
  console.log({ file, after, desktop, load });
  console.log("phase metric count p50 p95 p99 max (ms)");
  for (const [name, phase] of Object.entries(result.phases)) {
    for (const [metric, stats] of Object.entries(phase.stats))
      console.log(name, metric, ...Object.values(stats).map((x) => x?.toFixed(2) ?? "-"));
    console.log("keys", phase.received, "/", phase.sent, "in order", phase.inOrder);
  }
}

if (import.meta.main) {
  const {
    values: { agents, engine, out, profile, diagnose, grid },
  } = parseArgs({
    options: {
      agents: { type: "string" },
      engine: { type: "string", default: "headless" },
      out: { type: "string" },
      profile: { type: "boolean", default: false },
      diagnose: { type: "boolean", default: false },
      grid: { type: "boolean", default: false },
    },
  });
  const n = Number(agents);
  assert(Number.isInteger(n) && n >= 0 && n <= 100 && out);
  assert(engine === "headless" || engine === "hosted");
  if (grid) assert([5, 10, 20].includes(n));
  await run(n, engine, out, profile, diagnose, grid);
}
