import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { startService } from "../../apps/service";
import { Runtime } from "../../packages/browser-runtime";
import { type Client, connect } from "../../packages/sdk";
import { until } from "../client";

const dir = mkdtempSync("/tmp/browzer-restart-");
const socketPath = `${dir}/service.sock`;
const controlToken = crypto.randomUUID();
const owner = () => connect({ name: "desktop", socketPath, controlToken });
const busy = {
  code: "busy",
  message: "Browzer is restarting for an update. Try again in a minute.",
};
let service: Awaited<ReturnType<typeof startService>>;
let agent: Client;

beforeAll(async () => {
  service = await startService({ socketPath, controlToken });
  agent = await connect({ name: "worker", socketPath });
});
afterAll(async () => {
  await agent?.close();
  await service?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(command: string, input: object) {
  const child = Bun.spawn(
    [process.execPath, "apps/cli/index.ts", "--json", "call", command, JSON.stringify(input)],
    {
      env: { ...process.env, BROWZER_SOCKET: socketPath, BROWZER_CONTROL_TOKEN: controlToken },
      stderr: "pipe",
    },
  );
  expect(await child.exited).toBe(1);
  return JSON.parse(await new Response(child.stderr).text()).error;
}

test("SDK and CLI explain rejected parameters without echoing received values", async () => {
  const marker = "private-sample".repeat(10);
  const limit = "a".repeat(120);
  const { id: taskId } = await agent.session_create({ objective: limit });
  const { id: tabId } = await agent.tab_create({ sessionId: taskId });
  const action = (action: object) => ({ tabId, generation: 0, action });
  for (const [op, params, message] of [
    ["session_create", { objective: marker }, "objective: at most 120 characters"],
    ["task_complete", { taskId, result: marker }, "result: at most 120 characters"],
    [
      "action_run",
      action({ kind: "scroll", direction: "down", amount: 30 }),
      'action.x: expected number. action.y: expected number. action: unknown field "direction"',
    ],
    [
      "action_run",
      action({ kind: "wait", timeoutMs: 100 }),
      "action: use ms for a delay or text with optional timeoutMs and absent",
    ],
    ["tab_close", { tabId, generation: 0 }, 'params: unknown field "generation"'],
    [
      "action_run",
      action({ kind: "fill", ref: "r", value: [marker] }),
      "action.value: expected string",
    ],
  ] as const) {
    const error = { code: "invalid_request", message };
    await expect(agent[op](params as never)).rejects.toMatchObject(error);
    expect(await call(op, params)).toEqual(error);
  }
  await expect(agent.approval_request({ sessionId: taskId })).rejects.toMatchObject({
    code: "invalid_request",
    message: "invalid_request",
  });
  await agent.tab_close({ tabId });
  await agent.task_complete({ taskId, result: limit });
}, 15000);

test("only the owner can hold admission, never generic CLI call", async () => {
  await expect(agent.service_hold({ hold: true })).rejects.toMatchObject({ code: "unauthorized" });
  expect(await call("service_hold", { hold: true })).toEqual({ code: "invalid_request" });
});

test("hold blocks new sessions and tabs while an existing task acts and completes", async () => {
  const c = await owner();
  try {
    const { id: sessionId } = await agent.session_create();
    const { id: tabId } = await agent.tab_create({ sessionId });
    expect(await c.service_hold({ hold: true })).toEqual({ sessions: 1 });
    await expect(agent.session_create()).rejects.toMatchObject(busy);
    await expect(agent.tab_create({ sessionId })).rejects.toMatchObject(busy);
    expect(await call("session_create", {})).toEqual(busy);
    await agent.action_run({ tabId, generation: 0, action: { kind: "text" } });
    await agent.task_complete({ taskId: sessionId, result: "Read the tab" });
    expect(await c.service_hold({ hold: true })).toEqual({ sessions: 0 });
    await expect(agent.session_create()).rejects.toMatchObject(busy);
    await c.service_hold({ hold: false });
    const next = await agent.session_create();
    await agent.tab_create({ sessionId: next.id });
    await agent.session_close({ sessionId: next.id });
  } finally {
    await c.close();
  }
});

test("only the holding connection can release its hold, including on disconnect", async () => {
  const c = await owner();
  const other = await owner();
  try {
    await c.service_hold({ hold: true });
    await other.service_hold({ hold: false });
    await other.close();
    await expect(agent.session_create()).rejects.toMatchObject(busy);
  } finally {
    await c.close();
    await other.close();
  }
  await until(async () => (await agent.status()).counts.connections === 1);
  const { id: sessionId } = await agent.session_create();
  await agent.session_close({ sessionId });
});

test("hold counts a session before the runtime finishes opening it", async () => {
  const c = await owner();
  const gate = Promise.withResolvers<void>();
  const open = Runtime.prototype.session;
  const capture = spyOn(Runtime.prototype, "session").mockImplementation(async function (
    this: Runtime,
    ...args
  ) {
    await gate.promise;
    return open.apply(this, args);
  });
  try {
    const opening = agent.session_create();
    await until(() => capture.mock.calls.length === 1);
    expect(await c.service_hold({ hold: true })).toEqual({ sessions: 1 });
    gate.resolve();
    const { id: sessionId } = await opening;
    expect(await c.service_hold({ hold: true })).toEqual({ sessions: 1 });
    await agent.session_close({ sessionId });
    expect(await c.service_hold({ hold: true })).toEqual({ sessions: 0 });
  } finally {
    gate.resolve();
    capture.mockRestore();
    await c.close();
  }
});
