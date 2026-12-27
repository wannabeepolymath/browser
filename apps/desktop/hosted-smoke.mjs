// Run with bun apps/desktop/hosted-smoke.mjs on macOS.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import executablePath from "electron";
import { startFixtureServer } from "../../tests/fixtures/server.ts";
import { gone, tree } from "./agent-smoke.mjs";

delete process.env.ELECTRON_RUN_AS_NODE;
const fixture = await startFixtureServer();
const dir = mkdtempSync(join(tmpdir(), "pool-hosted-"));
const probe = spawn("swift", [join(import.meta.dir, "../../tests/desktop.swift")], {
  stdio: ["pipe", "pipe", "inherit"],
});
const closed = once(probe, "close");
const samples = [];
const lines = createInterface({ input: probe.stdout })[Symbol.asyncIterator]();
const pids = new Set([probe.pid]);
console.log("Bun, Swift, profile", process.pid, probe.pid, dir);
try {
  assert(!(await lines.next()).done, "Desktop probe failed");
  const child = Bun.spawn(
    [
      executablePath,
      join(import.meta.dir, "hosted-check.ts"),
      ...(process.argv.includes("--empty") ? ["--empty"] : []),
      "--use-fake-device-for-media-stream",
      "--disable-audio-output",
      "--no-error-dialogs",
      `--user-data-dir=${dir}`,
    ],
    {
      env: { ...process.env, POOL_SMOKE_DIR: dir, POOL_FIXTURE: fixture.url },
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  console.log(Date.now(), "Electron", child.pid);
  pids.add(child.pid);
  const timeout = setTimeout(() => {
    console.error(Date.now(), "Watchdog fired", child.pid);
    child.kill("SIGKILL");
  }, 60000);
  const monitor = setInterval(() => {
    for (const pid of tree(child.pid)) pids.add(pid);
  }, 1000);
  const status = await child.exited;
  clearInterval(monitor);
  clearTimeout(timeout);
  console.log(Date.now(), "Electron exit", status, "tracked PIDs", [...pids]);
  assert.equal(probe.exitCode, null, "Desktop probe stopped early");
  probe.stdin.end("stop");
  for await (const line of lines) samples.push(JSON.parse(line));
  assert.equal((await closed)[0], 0);
  assert(samples.length > 2, "Insufficient desktop samples");
  for (const { front, windows } of samples) {
    assert.notEqual(front, child.pid, "Electron became frontmost");
    assert(!windows.includes(child.pid), "Electron owned an on-screen window");
  }
  console.log("PASS desktop safety", samples.length, "samples");
  assert.equal(status, 0);
} finally {
  probe.stdin.end();
  await fixture.close();
  await gone([...pids]);
  rmSync(dir, { recursive: true, force: true });
}
