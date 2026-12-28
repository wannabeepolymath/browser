import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { startService } from "../apps/service";
import { type Client, connect } from "../packages/sdk";
import { until } from "./client";
import { startFixtureServer } from "./fixtures/server";

const log = (value: object) => console.log(JSON.stringify(value));
const { values } = parseArgs({
  options: { sessions: { type: "string" }, pages: { type: "string" } },
});
function limit(name: "sessions" | "pages", max: number) {
  const n = Number(values[name]);
  assert(Number.isInteger(n) && n > 0 && n <= max, `--${name} must be an integer from 1 to ${max}`);
  return n;
}
const limits = {
  ...(values.sessions !== undefined && { tasks: limit("sessions", 12) }),
  ...(values.pages !== undefined && { pages: limit("pages", 48) }),
};

// Keep track of children even if Chromium exits first and they get reparented.
const children = new Set<number>();
function sample() {
  const ps = Bun.spawnSync(["/bin/ps", "-axo", "pid=,ppid=,rss="]);
  assert.equal(ps.exitCode, 0);
  const rows = ps.stdout
    .toString()
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number) as [number, number, number]);
  const tree = new Set([process.pid]);
  for (let size = 0; size !== tree.size; ) {
    size = tree.size;
    for (const [id, parent] of rows) if (id !== ps.pid && tree.has(parent)) tree.add(id);
  }
  let rssKiB = 0;
  for (const [id, , rss] of rows) {
    if (!tree.has(id)) continue;
    rssKiB += rss;
    if (id !== process.pid) children.add(id);
  }
  return { rssKiB, remaining: rows.filter(([id]) => children.has(id)).length };
}

let stopping = false;
const stop = () => {
  stopping = true;
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
const dir = mkdtempSync("/tmp/browzer-trial-");
const socketPath = join(dir, "service.sock");
const controlToken = crypto.randomUUID();
let sites: Awaited<ReturnType<typeof startFixtureServer>> | undefined;
let service: Awaited<ReturnType<typeof startService>> | undefined;
let owner: Client | undefined;
try {
  sites = await startFixtureServer();
  const origin = sites.url;
  service = await startService({ socketPath, controlToken, limits, downloads: dir });
  // This standalone host owns shutdown. Playwright's SIGINT listener exits 130
  // as soon as the browser closes, before we can remove the socket and store.
  process.removeAllListeners("SIGINT").on("SIGINT", stop);
  owner = await connect({ name: "trial", controlToken, socketPath });
  const cli = [
    "/usr/bin/env",
    `BROWZER_SOCKET=${socketPath}`,
    join(import.meta.dir, "../node_modules/.bin/bun"),
    join(import.meta.dir, "../apps/cli/index.ts"),
  ];
  log({
    BROWZER_SOCKET: socketPath,
    origin,
    localOrigins: [origin],
    cli,
    mcp: [...cli, "mcp"],
    limits: (await owner.status()).limits,
  });
  let next = performance.now() + 10000;
  let seen = new Set<string>();
  while (!stopping) {
    const pending = await owner.approvals_list();
    for (const { id, review } of pending) {
      if (seen.has(id)) continue;
      // grantableOrigin requires an unambiguous same-origin frame and destination.
      if (review.grantableOrigin !== origin) {
        log({
          id,
          decision: "pending",
          reason: "Origin differs from the fixture or is unverified",
        });
        continue;
      }
      try {
        await owner.approval_decide({ approvalId: id, decision: "approve_once" });
        log({ id, decision: "approved", reason: "Exact fixture origin" });
      } catch {
        log({ id, decision: "pending", reason: "Service refused approval" });
      }
    }
    seen = new Set(pending.map((a) => a.id));
    if (performance.now() >= next) {
      const {
        counts: { sessions, tabs },
      } = await owner.status();
      const queued = (await owner.tasks_list()).filter((task) => task.state === "queued").length;
      log({ sessions, tabs, queued, rssKiB: sample().rssKiB });
      next += 10000;
    }
    await Bun.sleep(200);
  }
} finally {
  try {
    sample();
  } finally {
    await owner?.close();
    await service?.close();
    await sites?.close();
  }
  assert(!existsSync(socketPath), "Trial socket still exists");
  await until(() => sample().remaining === 0);
  rmSync(dir, { recursive: true, force: true });
}
