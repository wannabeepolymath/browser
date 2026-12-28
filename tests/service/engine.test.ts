import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { startService } from "../../apps/service";
import { Runtime } from "../../packages/browser-runtime";
import { connect } from "../../packages/sdk";
import { until } from "../client";

function gone(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

for (const mode of ["healthy", "restart", "timeout"]) {
  test(`engine ${mode}: share one browser, retire lost work and bound replacement attempts`, async () => {
    const dir = mkdtempSync("/tmp/browzer-engine-");
    const options = { socketPath: `${dir}/browzer.sock`, controlToken: crypto.randomUUID() };
    const launch = Runtime.launch.bind(Runtime);
    const engines: Runtime[] = [];
    const gate = Promise.withResolvers<void>();
    const capture = spyOn(Runtime, "launch").mockImplementation(async (...args) => {
      const old = engines.at(-1);
      if (old && !gone(old.pid)) throw Error("old engine still alive");
      if (old && mode === "restart") await gate.promise;
      const engine = await launch(...args);
      engines.push(engine);
      // Hold the answer after a real child launched, even if the launch timeout fires.
      if (old && mode === "timeout") await gate.promise;
      return engine;
    });
    const service = await startService(options);
    const c = await connect({ ...options, name: "recovery" });
    const cancel = new AbortController();
    const events: unknown[] = [];
    const read = (async () => {
      for await (const event of c.events_subscribe({}, cancel.signal))
        if (String(event.type) === "engine") events.push(event);
    })();
    try {
      const { id: sessionId } = await c.session_create();
      const { id: tabId } = await c.tab_create({ sessionId });
      expect(capture).toHaveBeenCalledTimes(1);
      if (mode === "healthy") {
        await c.session_create();
        expect(capture).toHaveBeenCalledTimes(1);
        expect(events).toEqual([]);
        return;
      }
      const pid = engines[0]?.pid;
      if (!pid) throw Error("missing launch PID");
      const parent = Bun.spawnSync(["/bin/ps", "-p", String(pid), "-o", "ppid="]);
      expect(Number(parent.stdout.toString())).toBe(process.pid);
      const held = c
        .control_status({ tabId, afterGeneration: 0, waitMs: 5000 })
        .catch((e) => e.code);
      await c.status();
      process.kill(pid, "SIGKILL");
      await until(async () => gone(pid) && (await c.session_list()).length === 0);
      await expect(Promise.race([held, Bun.sleep(1000)])).resolves.toBe("tab_not_found");
      expect(capture).toHaveBeenCalledTimes(1);
      const stopped = await c.status();
      const pair = Promise.allSettled([c.session_create(), c.session_create()]);
      await Promise.race([until(() => capture.mock.calls.length > 1), pair]);
      const starting = await c.status();
      if (mode === "restart") gate.resolve();
      const results = await pair;
      if (mode === "restart") {
        expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
        expect(capture).toHaveBeenCalledTimes(2);
        expect(await c.session_list()).toHaveLength(2);
      } else {
        for (const result of results)
          expect(result).toMatchObject({
            status: "rejected",
            reason: { code: "engine_unavailable" },
          });
        expect(engines).toHaveLength(3);
        expect(engines.every((e) => gone(e.pid))).toBe(true);
        await expect(c.session_create()).rejects.toMatchObject({ code: "engine_unavailable" });
        expect(capture).toHaveBeenCalledTimes(3);
      }
      const final = mode === "restart" ? "running" : "failed";
      expect(stopped).toMatchObject({ healthy: true, engine: "stopped" });
      expect(starting).toMatchObject({ healthy: true, engine: "starting" });
      expect(await c.status()).toMatchObject({ healthy: true, engine: final });
      expect(events).toEqual(
        ["stopped", "starting", final].map((state) => ({
          type: "engine",
          state,
          at: expect.any(Number),
        })),
      );
      expect((await c.tasks_list()).find((t) => t.id === sessionId)?.state).toBe("failed");
      await expect(c.session_status({ sessionId })).rejects.toMatchObject({
        code: "session_not_found",
      });
    } finally {
      gate.resolve();
      capture.mockRestore();
      cancel.abort();
      await read;
      await c.close();
      await service.close();
      for (const e of engines) if (!gone(e.pid)) await e.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
}

test("replacement cleanup requires this parent and this exact launch argument", async () => {
  const { matchesLaunch } = await import("../../packages/browser-runtime");
  const tag = `--browzer-launch-id=${crypto.randomUUID()}`;
  const child = `${process.pid} /opt/Chromium --headless`;
  expect(matchesLaunch(`${child} ${tag} --mute-audio`, tag)).toBe(true);
  expect(matchesLaunch(`${process.ppid} /opt/Chromium ${tag}`, tag)).toBe(false);
  expect(matchesLaunch(`${child} ${tag}-other`, tag)).toBe(false);
  expect(matchesLaunch(`${child} --browzer-launch-id=other`, tag)).toBe(false);
});
