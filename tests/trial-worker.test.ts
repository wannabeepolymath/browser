import { expect, test } from "bun:test";
import { existsSync, rmSync, statSync } from "node:fs";

test("separate shell calls keep the same trial agent, session and tab", async () => {
  const dir = `/tmp/browzer-worker-${crypto.randomUUID()}`;
  const cmd = [process.execPath, "tests/trial-worker.ts"];
  async function call(operation: string, params = {}, code = 0) {
    const child = Bun.spawn([...cmd, "call", dir, operation, JSON.stringify(params)]);
    const result = await new Response(child.stdout).json();
    expect(await child.exited).toBe(code);
    return result;
  }
  const host = Bun.spawn([process.execPath, "tests/trial.ts"]);
  try {
    const { BROWZER_SOCKET, origin, localOrigins } = JSON.parse(
      new TextDecoder().decode((await host.stdout.getReader().read()).value),
    );
    const env = { ...process.env, BROWZER_SOCKET };
    const serve = [...cmd, "serve", dir, "--name", "reader"];
    async function refused(args: string[], message: string) {
      const child = Bun.spawn(args, { env, stderr: "pipe", timeout: 5000 });
      expect(await child.exited).toBe(1);
      expect((await new Response(child.stderr).text()).trim()).toBe(message);
    }
    const missing = "Worker is not running. Start serve first.";
    await refused([...cmd, "call", dir, "status"], missing);
    const first = Bun.spawn(serve, { env });
    await first.stdout.getReader().read();
    first.kill("SIGKILL");
    await first.exited;
    expect(existsSync(`${dir}/worker.sock`)).toBeTrue();
    await refused([...cmd, "call", dir, "status"], missing);
    const worker = Bun.spawn(serve, { env });
    try {
      const socket = new TextDecoder()
        .decode((await worker.stdout.getReader().read()).value)
        .trim();
      expect(socket).toBe(`${dir}/worker.sock`);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      await refused(serve, "Worker is already running. Use call instead.");
      const { id: sessionId, task } = await call("session_create", { localOrigins });
      const tab = await call("tab_create", { sessionId });
      expect(tab).toMatchObject({ sessionId, ownership: { controller: task.agent } });
      const run = (action: object) =>
        call("action_run", { tabId: tab.id, generation: tab.ownership.generation, action });
      await run({ kind: "goto", url: `${origin}/article` });
      expect(await run({ kind: "text" })).toContain("Where the terns went at low tide");
      const { path } = await run({ kind: "screenshot" });
      expect(path.startsWith(`${dir}/`)).toBeTrue();
      expect(await Bun.file(path).slice(1, 4).text()).toBe("PNG");
      expect(await call("session_status", { sessionId })).toMatchObject({ id: sessionId, task });
      expect(await call("tab_close", { tabId: "unknown" }, 1)).toEqual({
        error: { code: "tab_not_found", message: "tab_not_found" },
      });
      for (const op of ["approval_decide", "service_hold"])
        expect((await call(op, {}, 1)).error.code).toBe("invalid_request");
      expect(await call("task_complete", { taskId: task.id })).toBeNull();
      expect(await call("session_list")).toEqual([]);
    } finally {
      worker.kill("SIGTERM");
      expect(await worker.exited).toBe(0);
    }
    expect(existsSync(`${dir}/worker.sock`)).toBeFalse();
  } finally {
    host.kill("SIGTERM");
    expect(await host.exited).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
