import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { connect } from "../packages/sdk";
import { app } from "./package-mac";
import { run } from "./sign";

const dir = mkdtempSync("/tmp/browzer-release-");
const socketPath = `${dir}/agents/browzer.sock`;
const stderr = Bun.file(`${dir}/stderr`);
const service = `${app}/Contents/Resources/service`;
const binary = `${app}/Contents/MacOS/Browzer`;
const args = ["--use-mock-keychain", "--password-store=basic", "--no-first-run"];
const home = {
  HOME: dir,
  CFFIXED_USER_HOME: dir,
  TMPDIR: dir,
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
};
const env = { ...home, BROWZER_SMOKE_DIR: dir, BROWZER_SOCKET: socketPath };

async function check() {
  const deadline = Date.now() + 120000;
  const cmd = [binary, ...args, `--user-data-dir=${dir}`];
  const child = Bun.spawn(cmd, { cwd: dir, env, stderr, stdout: "ignore" });
  const owned = new Map([[child.pid, binary]]);
  function processes() {
    const table = run("ps", "-axww", "-o", "pid=,ppid=,comm=");
    const rows = Array.from(
      table.matchAll(/^ *(\d+) +(\d+) +(.+)$/gm),
      ([, id, parent, path = ""]) => ({ pid: Number(id), parent: Number(parent), path }),
    ).filter((p) => p.path.startsWith(`${app}/Contents/`));
    // Remember descendants across reparenting, but never adopt a second app instance.
    for (const parent of owned.keys())
      for (const row of rows) if (row.parent === parent) owned.set(row.pid, row.path);
    return rows.filter((p) => owned.get(p.pid) === p.path);
  }
  async function ready() {
    while (!existsSync(socketPath)) {
      if (child.exitCode !== null || child.signalCode) return false;
      processes();
      await delay(750);
    }
    const client = await connect({ socketPath, name: "Release check" });
    const { engine, pid } = await client.status().finally(() => client.close());
    const live = processes();
    const bun = live.find((p) => p.pid === pid && p.parent === child.pid);
    const shell = live.find((p) => p.parent === pid && p.path.endsWith("/chrome-headless-shell"));
    return (
      engine === "running" &&
      bun?.path === `${service}/bun` &&
      shell?.path.startsWith(`${service}/browsers/`)
    );
  }
  try {
    const timeout = delay(deadline - Date.now() - 5000, false, { ref: false });
    const running = await Promise.race([ready(), timeout]);
    if (!running) throw Error("Bundled service or Chromium not running");
  } finally {
    child.kill("SIGTERM");
    const until = Math.min(deadline, Date.now() + 5000);
    while (Date.now() < until && processes().length) await delay(200);
    const left = processes().map((p) => p.pid);
    if (left.length) {
      console.error("Processes did not exit", left);
      process.exitCode = 1;
      for (const pid of left)
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
    }
  }
}

try {
  await check();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (process.exitCode) {
    console.error("Check desktop.plist (Electron), jit-memory.plist (Bun), jit.plist (Chromium).");
    if (await stderr.exists()) console.error(await stderr.slice(-4096).text());
  }
  rmSync(dir, { recursive: true, force: true });
}
