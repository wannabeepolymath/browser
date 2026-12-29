import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { isOperation } from "../packages/protocol";
import { type Client, connect } from "../packages/sdk";
import { until } from "./client";
import { compare, markdown, type Report, repetitions, summarize } from "./efficiency-report";
import { tasks } from "./efficiency-tasks";
import { startFixtureServer } from "./fixtures/server";

export type Sample = {
  calls: number;
  actionCalls: number;
  responseBytes: number;
  resultBytes: number;
  estimatedTokens: number;
  wallMs: number;
};

// One dedicated connection per task. Count attempts at dispatch (even rejections),
// frames at receipt, and compact SDK results only on successful resolution.
export async function recordedAgent(socketPath: string, signal?: AbortSignal) {
  let start: number | undefined;
  let end: number | undefined;
  let calls = 0;
  let actionCalls = 0;
  let responseBytes = 0;
  let resultBytes = 0;
  let estimatedTokens = 0;
  const connection = await connect({
    name: "efficiency",
    socketPath,
    onResponseBytes(bytes) {
      if (start !== undefined && end === undefined) responseBytes += bytes;
    },
  });

  const client = new Proxy(connection, {
    get(target, key) {
      if (!isOperation(key)) return Reflect.get(target, key);
      // Tasks use unary RPCs only. Never silently bypass accounting via a stream.
      if (key === "events_subscribe") throw Error("Streaming is outside this benchmark");
      return async (params: never, abort?: AbortSignal) => {
        if (key === "session_create") start ??= performance.now();
        assert(start !== undefined && end === undefined, "Operation outside task");
        calls++;
        if (key === "action_run") actionCalls++;
        const result = await target[key](params, abort ?? signal);
        if (key === "task_complete") end = performance.now();
        const bytes = Buffer.byteLength(JSON.stringify(result));
        resultBytes += bytes;
        estimatedTokens += Math.ceil(bytes / 4);
        return result;
      };
    },
  }) satisfies Client;

  return {
    client,
    sample(): Sample {
      assert(start !== undefined && end !== undefined, "Task did not complete");
      return {
        calls,
        actionCalls,
        responseBytes,
        resultBytes,
        estimatedTokens,
        wallMs: end - start,
      };
    },
  };
}

// Track only this runner's descendants, including children reparented during exit.
function children(pids: Set<number>) {
  const ps = Bun.spawnSync(["/bin/ps", "-axo", "pid=,ppid="]);
  assert.equal(ps.exitCode, 0);
  const rows = ps.stdout
    .toString()
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number) as [number, number]);
  for (let size = -1; size !== pids.size; ) {
    size = pids.size;
    for (const [pid, parent] of rows)
      if (pid !== ps.pid && (parent === process.pid || pids.has(parent))) pids.add(pid);
  }
  return rows.filter(([pid]) => pids.has(pid));
}

async function run(out: string) {
  const before = loadavg();
  const { startService } = await import("../apps/service");
  const git = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: import.meta.dir });
  assert.equal(git.exitCode, 0);
  // Runtime.launch uses Playwright's bundled headless shell, without a channel override.
  const manifest = await Bun.file(
    new URL("browsers.json", import.meta.resolve("playwright-core/package.json")),
  ).json();
  const shell = manifest.browsers.find(
    (b: { name: string }) => b.name === "chromium-headless-shell",
  );
  assert(shell?.browserVersion);
  mkdirSync(out, { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), "bz-eff-"));
  const socketPath = join(dir, "service.sock");
  const controlToken = crypto.randomUUID();
  const preset = "balanced";
  const results: Report["results"] = [];
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  let site: Awaited<ReturnType<typeof startFixtureServer>> | undefined;
  let owner: Client | undefined;
  const pids = new Set<number>();
  const stop = new AbortController();
  let stage = "startup";
  const cancel = (reason: string) => {
    stop.abort(Error(`${reason} during ${stage}`));
    void service?.close();
  };
  // Reserve the last five seconds of the three-minute budget for cleanup.
  const timeout = setTimeout(() => cancel("Suite deadline (5s reserved for cleanup)"), 175000);
  const deadline = setTimeout(() => {
    console.error("Three-minute deadline exceeded", { stage, dir, remaining: children(pids) });
    process.exit(1);
  }, 180000);
  try {
    site = await startFixtureServer();
    const origin = site.url;
    service = await startService({ socketPath, controlToken, downloads: dir, preset });
    for (const sig of ["SIGINT", "SIGTERM"] as const)
      process.removeAllListeners(sig).on(sig, () => cancel(sig));
    const direct = children(pids).filter(([, parent]) => parent === process.pid);
    assert.equal(direct.length, 1, "Expected one headless browser");
    console.error("Headless runner", { pid: process.pid, dir, children: [...pids] });
    owner = await connect({ name: "efficiency-owner", socketPath, controlToken });
    assert.equal((await owner.status()).preset, preset);
    const strategies = Object.entries(tasks).flatMap(([name, task]) =>
      [false, true].map((delta) => ({ name, task, delta })),
    );
    for (const { name, task, delta } of strategies) {
      const label = delta ? `${name} (observe + since)` : name;
      const samples: Sample[] = [];
      for (let i = 0; i <= repetitions; i++) {
        stage = `${label} ${i === 0 ? "warm-up" : `repetition ${i}`}`;
        stop.signal.throwIfAborted();
        const { client, sample } = await recordedAgent(socketPath, stop.signal);
        try {
          if (name === "registration")
            await owner.grant_create(
              {
                agentId: client.agentId,
                operation: "submit",
                resources: [origin],
                expiresAt: Date.now() + 60000,
                reusable: false,
              },
              stop.signal,
            );
          await task(client, origin, delta);
          if (i) samples.push(sample());
        } finally {
          await client.close();
        }
      }
      results.push(summarize(label, samples));
    }
  } catch (error) {
    console.error("Benchmark failed", { stage, before });
    throw stop.signal.reason ?? error;
  } finally {
    children(pids);
    await Promise.all([owner?.close(), service?.close(), site?.close()]);
    await until(() => children(pids).length === 0);
    rmSync(dir, { recursive: true, force: true });
    console.error("Headless cleanup", { pids: [...pids], remaining: [], after: loadavg() });
    clearTimeout(timeout);
    clearTimeout(deadline);
  }
  stop.signal.throwIfAborted();
  const report: Report = {
    commit: git.stdout.toString().trim(),
    bun: Bun.version,
    browser: `Chromium headless shell ${shell.browserVersion}`,
    preset,
    loadBefore: before,
    loadAfter: loadavg(),
    results,
    noisy: results.some((r) => r.noisy),
  };
  const table = markdown(report);
  writeFileSync(join(out, "efficiency.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(out, "efficiency.md"), table);
  console.log(table);
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: "string" }, compare: { type: "boolean" } },
  });
  const [a, b] = positionals;
  if (values.compare && !values.out && a && b && positionals.length === 2) {
    console.log(compare(await Bun.file(a).json(), await Bun.file(b).json()));
  } else if (values.out && !values.compare && !positionals.length) {
    await run(values.out);
    process.exit(0);
  } else throw Error("Expected --out DIR or --compare BASELINE.json CANDIDATE.json");
}
