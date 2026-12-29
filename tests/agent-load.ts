import assert from "node:assert/strict";
import * as fs from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { startService } from "../apps/service";
import {
  BrowzerError,
  type Client,
  connect,
  openSession,
  type Page,
  type Session,
} from "../packages/sdk";
import { until } from "./client";
import { startFixtureServer } from "./fixtures/server";

type Event =
  | { event: "connect" | "session_requested" | "busy" | "session_started" | "closed" }
  | { event: "action_started"; kind: string }
  | { event: "action_finished"; kind: string; outcome: "ok" | "error" }
  | { event: "failed"; code: string };
export type LoadEvent = Event & { agent: string; ms: number };

async function register(page: Page, origin: string, name: string) {
  await page.goto(`${origin}/`);
  assert.match(await page.text(), /Browser test sites/);
  await page.goto(`${origin}/slow/api/delay?ms=100`);
  await page.goto(`${origin}/form`);
  const ref = (role: string, name: string) => page.find({ role, name });
  await page.snapshot();
  await page.fill(ref("textbox", "Full name"), name);
  await page.fill(ref("textbox", "Email"), `${name}@example.org`);
  await page.click(ref("button", "Next"));
  await page.snapshot();
  await page.select(page.find({ role: "combobox" }), "birds");
  await page.click(ref("button", "Review"));
  await page.snapshot();
  assert.match(await page.text(), /Bird count/);
  await page.submit(ref("button", "Submit registration"));
  assert.deepEqual(await page.wait({ text: "Registration confirmed" }), { met: true });
  assert.match(await page.text(), /Registration confirmed/);
}

export async function runAgent(
  agent: string,
  dial: () => Promise<Client>,
  origin: string,
  owner: Pick<Client, "grant_create">,
  record: (event: LoadEvent) => void,
  deadline: number,
) {
  const emit = (event: Event) => record({ agent, ms: performance.now(), ...event });
  const signal = AbortSignal.timeout(Math.max(0, Math.ceil(deadline - performance.now())));
  let client: Client | undefined;
  let taskId: string | undefined;
  emit({ event: "connect" });
  try {
    const connection = await dial();
    client = connection;
    // Measure only action_run round trips. Never retry a dispatched action.
    const measured: Client = {
      ...connection,
      async action_run(request) {
        signal.throwIfAborted();
        const { kind } = request.action;
        emit({ event: "action_started", kind });
        let outcome: "ok" | "error" = "error";
        try {
          const result = await connection.action_run(request, signal);
          outcome = "ok";
          return result;
        } finally {
          emit({ event: "action_finished", kind, outcome });
        }
      },
      session_create: (params) => connection.session_create(params, signal),
      tab_create: (params) => connection.tab_create(params, signal),
      task_complete: (params) => connection.task_complete(params, signal),
    };
    emit({ event: "session_requested" });
    let backoff = 50;
    let session: Session | undefined;
    while (!session) {
      signal.throwIfAborted();
      try {
        session = await openSession(measured, { localOrigins: [origin] });
      } catch (error) {
        if (!(error instanceof BrowzerError && error.code === "busy")) throw error;
        emit({ event: "busy" });
        const delay = backoff * (0.5 + Math.random() / 2);
        await Bun.sleep(Math.max(0, Math.min(delay, Math.ceil(deadline - performance.now()))));
        if (performance.now() >= deadline || signal.aborted) {
          emit({ event: "failed", code: "busy_deadline" });
          return true;
        }
        backoff = Math.min(1000, backoff * 2);
      }
    }
    taskId = session.taskId;
    emit({ event: "session_started" });
    await owner.grant_create(
      {
        agentId: connection.agentId,
        operation: "submit",
        resources: [origin],
        expiresAt: Date.now() + 120000,
        reusable: false,
      },
      signal,
    );
    await register(await session.newPage(), origin, agent);
    await session.complete();
    taskId = undefined;
    signal.throwIfAborted();
    emit({ event: "closed" });
    return true;
  } catch (error) {
    if (taskId) await client?.stop_task({ taskId }).catch(() => {});
    if (!(error instanceof BrowzerError) && !signal.aborted) console.error(agent, error);
    const code = error instanceof BrowzerError ? error.code : "workload_error";
    emit({ event: "failed", code: signal.aborted ? "deadline" : code });
    return false;
  } finally {
    await client?.close();
  }
}

// As in trial.ts, retain descendants even if their parent exits first.
function sample(pids: Set<number>) {
  const ps = Bun.spawnSync(["/bin/ps", "-axo", "pid=,ppid="]);
  assert.equal(ps.exitCode, 0);
  const rows = ps.stdout
    .toString()
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number) as [number, number]);
  const tree = new Set([process.pid]);
  for (let size = 0; size !== tree.size; ) {
    size = tree.size;
    for (const [pid, parent] of rows) if (pid !== ps.pid && tree.has(parent)) tree.add(pid);
  }
  tree.delete(process.pid);
  for (const pid of tree) pids.add(pid);
  return rows.filter(([pid]) => pids.has(pid));
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      agents: { type: "string" },
      engine: { type: "string", default: "headless" },
      out: { type: "string" },
      seconds: { type: "string", default: "120" },
    },
  });
  const n = Number(values.agents);
  const ms = Number(values.seconds) * 1000;
  assert(Number.isSafeInteger(n) && n > 0 && n <= 100, "Expected --agents 1..100");
  assert(Number.isSafeInteger(ms) && ms >= 15000 && ms <= 2147483647, "Expected --seconds >= 15");
  assert(values.engine === "headless" && values.out, "Expected --engine headless --out DIR");
  fs.mkdirSync(values.out, { recursive: true });
  const file = join(values.out, `agents-${n}.jsonl`);
  const fd = fs.openSync(file, "wx");
  const record = (e: LoadEvent) => fs.writeSync(fd, `${JSON.stringify(e)}\n`);
  const dir = fs.mkdtempSync(join(tmpdir(), "bz-load-"));
  const socketPath = join(dir, "service.sock");
  const controlToken = crypto.randomUUID();
  const pids = new Set<number>();
  const before = loadavg();
  let site: Awaited<ReturnType<typeof startFixtureServer>> | undefined;
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  let owner: Client | undefined;
  let browser: number | undefined;
  const deadline = performance.now() + ms;
  const stop = () => {
    process.exitCode = 1;
    void service?.close();
  };
  const shutdown = setTimeout(stop, ms - 4000);
  // Allow orderly service shutdown first. Only the recorded, still-owned browser can be killed.
  const fallback = setTimeout(() => {
    if (browser && sample(pids).some(([pid, parent]) => pid === browser && parent === process.pid))
      process.kill(browser, "SIGKILL");
  }, ms - 1000);
  const hardStop = setTimeout(() => {
    console.error("Run deadline exceeded", { dir, remaining: sample(pids) });
    process.exit(1);
  }, ms);
  try {
    assert(!fs.existsSync(socketPath), "Refusing to replace a service socket");
    site = await startFixtureServer();
    const origin = site.url;
    service = await startService({ socketPath, controlToken, downloads: dir, preset: "balanced" });
    process.removeAllListeners("SIGINT").on("SIGINT", stop);
    process.on("SIGTERM", stop);
    const children = sample(pids).filter(([, parent]) => parent === process.pid);
    assert.equal(children.length, 1, "Expected one headless browser");
    browser = children[0]?.[0];
    const control = await connect({ name: "load", socketPath, controlToken });
    owner = control;
    console.log(
      JSON.stringify({
        file,
        clients: "in-process SDK",
        agents: n,
        limits: (await control.status()).limits,
      }),
    );
    const ok = await Promise.all(
      Array.from({ length: n }, (_, i) => {
        const name = `agent-${i + 1}`;
        return runAgent(
          name,
          () => connect({ name, socketPath }),
          origin,
          control,
          record,
          deadline - 6000,
        );
      }),
    );
    if (!ok.every(Boolean)) process.exitCode = 1;
  } finally {
    try {
      sample(pids);
    } finally {
      await Promise.all([owner?.close(), service?.close(), site?.close()]);
    }
    fs.closeSync(fd);
    await until(() => sample(pids).length === 0);
    assert(!fs.existsSync(socketPath), "Service socket still present");
    fs.rmSync(dir, { recursive: true, force: true });
    clearTimeout(shutdown);
    clearTimeout(fallback);
    clearTimeout(hardStop);
    console.log(
      JSON.stringify({ agents: n, before, after: loadavg(), pids: [...pids], remaining: [] }),
    );
  }
  // The CLI owns the process. A lost Playwright close event can leave a timer behind.
  process.exit(process.exitCode ?? 0);
}
