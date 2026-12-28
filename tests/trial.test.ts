import { expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { Action, Observation } from "../packages/protocol";
import { type Client, connect } from "../packages/sdk";

for (const [flag, value] of [
  ["--sessions", "13"],
  ["--pages", "49"],
] as const) {
  test(`trial refuses ${flag} ${value} before starting`, async () => {
    const child = Bun.spawn([process.execPath, "tests/trial.ts", flag, value], { stderr: "pipe" });
    expect(await child.exited).toBe(1);
    expect(await new Response(child.stderr).text()).toContain(`${flag} must be an integer`);
  });
}

async function* lines(stream: ReadableStream<Uint8Array>) {
  let buffer = "";
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) throw Error("Trial exited before sending its next log line");
    const parts = (buffer + decoder.decode(value, { stream: true })).split("\n");
    buffer = parts.pop() ?? "";
    for (const line of parts) yield JSON.parse(line);
  }
}

test("trial serves isolated workers, approves only its fixtures and shuts down cleanly", async () => {
  const other = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response('<form method="post"><button data-testid="save">Save</button></form>', {
        headers: { "Content-Type": "text/html" },
      }),
  });
  const child = Bun.spawn([process.execPath, "tests/trial.ts"], {
    stdout: "pipe",
    stderr: "inherit",
  });
  const output = lines(child.stdout);
  let worker: Client | undefined;
  let dir = "";
  let browser = 0;
  try {
    const {
      BROWZER_SOCKET: socketPath,
      origin,
      localOrigins,
      cli,
      mcp,
    } = (await output.next()).value;
    dir = dirname(socketPath);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(mcp).toEqual([...cli, "mcp"]);
    expect(localOrigins).toEqual([origin]);
    const status = Bun.spawn([...cli, "--json", "service", "status"]);
    expect(await new Response(status.stdout).json()).toMatchObject({ pid: child.pid });
    expect(await status.exited).toBe(0);
    const ps = Bun.spawnSync(["/bin/ps", "-axo", "pid=,ppid="]);
    browser = Number(
      ps.stdout.toString().match(new RegExp(`^\\s*(\\d+)\\s+${child.pid}$`, "m"))?.[1],
    );
    expect(browser).toBeGreaterThan(1);

    worker = await connect({ name: "trial worker", socketPath });
    const c = worker;
    expect((await c.status()).limits).toEqual({ tasks: 5, pages: 20, screenshots: 2 });
    const { id: sessionId } = await c.session_create({ localOrigins: [origin, other.url.origin] });
    const { id: tabId } = await c.tab_create({ sessionId });
    const run = (action: Action) => c.action_run({ tabId, generation: 0, action });
    await run({ kind: "goto", url: `${origin}/slow` });
    expect(await run({ kind: "text" })).toContain("Delayed response");
    for (const url of [`${origin}/collab`, other.url.href]) {
      await run({ kind: "goto", url });
      const local = new URL(url).origin === origin;
      if (local) await run({ kind: "wait", text: "Loaded", timeoutMs: 2000 });
      const snapshot = (await run({ kind: "snapshot" })) as Observation;
      const ref = snapshot.elements.find((el) => el.testId === "save")?.ref;
      if (!ref) throw Error("Missing submit button");
      await expect(run({ kind: "click", ref })).rejects.toMatchObject({
        code: "approval_required",
      });
      const { approvalId } = await c.approval_request({ sessionId });
      const decision = local ? "approved" : "pending";
      expect((await output.next()).value).toMatchObject({
        id: approvalId,
        decision,
        reason: expect.any(String),
      });
      expect((await c.approval_status({ approvalId })).status).toBe(decision);
      if (local) await run({ kind: "click", ref });
    }
    await c.session_close({ sessionId });
  } finally {
    await worker?.close();
    child.kill("SIGTERM");
    await other.stop(true);
    expect(await child.exited).toBe(0);
  }
  expect(existsSync(dir)).toBeFalse();
  expect(() => process.kill(browser, 0)).toThrow();
}, 20000);
