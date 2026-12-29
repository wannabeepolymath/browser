import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { Input } from "@browzer/protocol";
import { type RunResult, runTask } from "./runner";
import { SavedTasks, savedAction } from "./saved-tasks";

const draft = {
  name: "Library openings",
  instructions: "Check the weekend opening times.",
  address: "https://library.example/hours",
  mode: "private",
} as const;
const context = { privateMode: false, agents: true, available: true };
function setup() {
  const db = new Map<string, unknown>();
  const runs: ReturnType<typeof Promise.withResolvers<RunResult>>[] = [];
  const saved = new SavedTasks(
    db,
    () => {
      const done = Promise.withResolvers<RunResult>();
      runs.push(done);
      return {
        result: done.promise,
        cancel: () => done.resolve({ outcome: "Stopped" }),
        progress: "Working",
        sessionId: "session",
        observe: () => {},
      };
    },
    () => {},
  );
  const act = (...args: unknown[]) => saved.act(args, context);
  function add() {
    expect(act("save", draft)).toBe(true);
    return saved.list()[0]?.id as string;
  }
  return { db, saved, runs, act, add };
}

test("only explicit, bounded regular-profile saves can be run and edited in Agents", () => {
  const { db, saved, act, add } = setup();
  expect(db.size).toBe(0);
  for (const change of [
    { name: "  " },
    { name: "\u200b" },
    { instructions: " " },
    { name: "x".repeat(61) },
    { instructions: "x".repeat(2001) },
    { address: "file:///Users/owner" },
    { address: "https://name:pass@example.org/" },
    { address: "javascript:alert(1)" },
    { address: `https://example.org/${"a".repeat(8192)}` },
    { mode: "profile" },
    { mode: "shared", address: "http://example.org" },
    { grant: true },
    { id: crypto.randomUUID() },
    { last: { at: 1, outcome: "Done" } },
  ])
    expect(act("save", { ...draft, ...change })).not.toBe(true);
  for (const change of [
    { address: "" },
    { mode: "shared" },
    { name: "x".repeat(60), instructions: "x".repeat(2000) },
  ])
    expect(savedAction.safeParse(["save", { ...draft, ...change }]).success).toBeTrue();
  expect(saved.act(["save", draft], { ...context, privateMode: true })).not.toBe(true);
  expect(db.size).toBe(0);
  const id = add();
  expect(db.get("savedTasks")).toEqual([{ ...draft, id }]);
  for (const change of [{ privateMode: true }, { agents: false }, { available: false }])
    expect(saved.act(["run", id], { ...context, ...change })).not.toBe(true);
  expect(act("edit", id, { ...draft, instructions: "" })).not.toBe(true);
  expect(act("edit", id, { ...draft, name: "Saturday hours", mode: "shared" })).toBe(true);
  expect(saved.list()[0]).toMatchObject({ id, name: "Saturday hours", mode: "shared" });
  expect(act("delete", id)).toBe(true);
  expect(act("run", id)).not.toBe(true);
  expect(db.get("savedTasks")).toEqual([]);
  for (let i = 0; i < 50; i++) add();
  expect(act("save", draft)).not.toBe(true);
  expect(saved.list()).toHaveLength(50);
});

test("reserve slots synchronously across windows and release them after cleanup", async () => {
  const { db, saved, runs, act, add } = setup();
  const a = add(),
    b = add(),
    c = add();
  expect(act("run", a)).toBe(true);
  expect(act("run", a)).toContain("already running");
  expect(act("delete", a)).not.toBe(true);
  expect(act("edit", a, draft)).not.toBe(true);
  expect(act("run", b)).toBe(true);
  expect(act("run", c)).toContain("two");
  expect(runs.length).toBe(2);
  expect(saved.list().find((t) => t.id === a)?.progress).toBe("Working");
  const restored = new SavedTasks(
    db,
    () => {
      throw Error();
    },
    () => {},
  );
  expect(restored.list().find((t) => t.id === a)?.last?.outcome).toBe("Stopped");
  runs[0]?.resolve({ outcome: "Done", result: "9 to 5" });
  await runs[0]?.promise;
  expect(saved.list().find((t) => t.id === a)?.last).toMatchObject({
    at: expect.any(Number),
    outcome: "Done",
  });
  expect(act("run", c)).toBe(true);
  expect(act("stop", b)).toBe(true);
  runs[2]?.resolve({ outcome: "Timed out" });
  await runs[2]?.promise;
  expect(saved.list().map((t) => t.last?.outcome)).toEqual(["Timed out", "Stopped", "Done"]);
  expect(JSON.stringify(db.get("savedTasks"))).not.toContain("9 to 5");
});

for (const source of ["app quit", "emergency stop", "service loss"]) {
  test(`${source} waits for both the conversation and the session to close`, async () => {
    const started = Promise.withResolvers<void>();
    const calls: string[] = [];
    const saved = new SavedTasks(
      new Map(),
      (input) =>
        runTask(input, {
          root: tmpdir(),
          discover: async () => "/fake/codex",
          connect: async () => ({
            resumeToken: "fake",
            close: async () => {},
            session_create: async () => ({
              id: "s",
              task: { id: "s", agent: { id: "a" }, state: "running" },
              mode: "private",
              identityId: null,
            }),
            tab_create: async ({ sessionId }: Input<"tab_create">) => ({
              id: "tab",
              sessionId,
              ownership: { generation: 0, controller: { id: "a" }, observers: [] },
            }),
            action_run: async () => null,
            approval_status: async () => {
              throw Error();
            },
          }),
          spawn: () => ({
            ready: Promise.resolve(true),
            send: async () => started.resolve(),
            interrupt: async () => {
              calls.push("interrupt");
            },
            close: async () => {
              calls.push("close");
            },
          }),
          stop: async (id) => {
            calls.push(id);
          },
          read: async () => undefined,
        }),
      () => {},
    );
    saved.act(["save", draft], context);
    saved.act(["run", saved.list()[0]?.id], context);
    await started.promise;
    if (source === "app quit") await saved.stopAll();
    else
      await saved.observe(
        source === "service loss" ? "disconnected" : "connected",
        source === "emergency stop",
        [],
      );
    expect(calls.sort()).toEqual(["close", "interrupt", "s"]);
    expect(saved.list()[0]?.last?.outcome).toBe("Stopped");
  });
}
