import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { Input } from "@browzer/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type Approval, type Card, type Centre, editTasks, taskFacts } from "./agent-model";
import type { ChatState } from "./chat/host";
import { defaults } from "./model";
import { type RunInput, type RunResult, runTask } from "./runner";
import { SavedTasks, savedAction } from "./saved-tasks";

const draft = {
  name: "Library openings",
  instructions: "Check the weekend opening times.",
  address: "https://library.example/hours",
  mode: "private",
} as const;
const context = { privateMode: false, agents: true, available: true };
function setup(
  options?: ConstructorParameters<typeof SavedTasks>[3],
  db = new Map<string, unknown>(),
) {
  const inputs: RunInput[] = [];
  const observations: unknown[] = [];
  const runs: ReturnType<typeof Promise.withResolvers<RunResult>>[] = [];
  const session = { id: "session" as string | undefined };
  let changes = 0;
  const saved = new SavedTasks(
    db,
    (input) => {
      inputs.push(input);
      const done = Promise.withResolvers<RunResult>();
      runs.push(done);
      return {
        result: done.promise,
        cancel: () => done.resolve({ outcome: "Stopped" }),
        progress: "Working",
        get sessionId() {
          return session.id;
        },
        observe: (task) => observations.push(task),
      };
    },
    () => changes++,
    options,
  );
  const act = (...args: unknown[]) => saved.act(args, context);
  function add() {
    expect(act("save", draft)).toBe(true);
    return saved.list()[0]?.id as string;
  }
  return { db, saved, runs, act, add, inputs, observations, session, changes: () => changes };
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
  const reopened = new SavedTasks(
    db,
    () => {
      throw Error();
    },
    () => {},
  );
  expect(reopened.list().map((t) => t.last?.outcome)).toEqual(["Timed out", "Stopped", "Done"]);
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

test("Run passes the saved fields intact and forwards matching service progress", async () => {
  for (const mode of ["shared", "private"] as const) {
    const { act, saved, inputs, observations } = setup();
    expect(act("save", { ...draft, mode })).toBe(true);
    expect(act("run", saved.list()[0]?.id)).toBe(true);
    const { name: label, instructions, address } = draft;
    expect(inputs).toEqual([{ label, instructions, address, mode }]);
    const card = {
      id: "session",
      agent: { id: "a" },
      state: "running" as const,
      humanSignIn: false,
      currentOrigin: null,
      live: true,
      tabs: [],
      start: 1,
      lastAt: 3,
      revision: 1,
      tail: 1,
      handoffs: [],
      recent: [
        { at: 3, text: "Navigated", agent: false },
        { at: 2, text: "Checking Saturday", agent: true },
      ],
    };
    saved.observe("connected", false, [{ ...card, id: "other" }, card]);
    expect(observations).toEqual([{ ...card, progress: "Checking Saturday" }]);
    await saved.stopAll();
  }
});

test("Save as task is available between turns and never competes with Stop or a permission request", async () => {
  Object.assign(globalThis, { window: { browzer: {} } });
  try {
    const { Conversation } = await import("./chat");
    const state: ChatState = {
      status: "ready",
      reading: false,
      memoryCount: 0,
      memoryDeleted: false,
      sent: 1,
      minimum: "1",
      folder: "/work",
      nextFolder: "",
      agents: [{ agent: "codex", status: "supported", auth: "unknown" }],
      models: [],
      items: [{ type: "user", at: 1, text: draft.instructions }],
      permissions: [],
      message: "",
      tools: null,
    };
    const render = (change: Partial<ChatState>) =>
      renderToStaticMarkup(
        createElement(Conversation, {
          chat: { ...state, ...change },
          prefs: defaults,
          close() {},
          review() {},
          waiting: 0,
        }),
      );
    expect(render({})).toContain("Save as task");
    const turns = render({
      items: [
        { type: "user", at: 1, text: "Compare the routes" },
        { type: "user", at: 2, text: "Check again.", page: "Page attached: Map" },
      ],
    });
    expect(turns.match(/aria-label="Save as task"/g)).toHaveLength(2);
    expect(turns.match(/data-earlier="true"/g)).toHaveLength(1);
    expect(turns.match(/>Save as task<\/button>/g)).toHaveLength(1);
    expect(turns).toContain('aria-description="Compare the routes"');
    expect(turns).toContain('aria-description="Check again."');
    for (const status of ["running", "stopping"] as const) {
      const live = render({ status });
      expect(live).toContain("Stop response");
      expect(live).not.toContain("Save as task");
    }
    expect(render({ reading: true })).not.toContain("Save as task");
    const request = render({
      permissions: [
        {
          type: "permission",
          requestId: "one",
          kind: "mcp",
          summary: "List tabs",
          readyAt: 0,
        },
      ],
    });
    expect(request).toContain("Codex requests tool access");
    expect(request).not.toContain("Save as task");
  } finally {
    Reflect.deleteProperty(globalThis, "window");
  }
});

const answer = "Saturday hours\nOpen 9–5.\nhttps://library.example/hours";
const completed = { outcome: "Done", result: "Checked hours", answer } as const;
async function withResult() {
  const data = setup();
  const id = data.add();
  const finish = async (outcome: RunResult, taskId = id) => {
    expect(data.act("run", taskId)).toBe(true);
    const run = data.runs.at(-1);
    run?.resolve(outcome);
    await run?.promise;
  };
  await finish(completed);
  return { ...data, id, finish };
}

test("only known task kinds can be saved, edited and passed to the runner", async () => {
  const { saved, act, inputs, db } = setup();
  expect(act("save", { ...draft, kind: "other" })).not.toBe(true);
  expect(act("save", { ...draft, kind: "research" })).toBe(true);
  const id = saved.list()[0]?.id;
  expect(act("edit", id, { ...draft, kind: "other" })).not.toBe(true);
  expect(
    new SavedTasks(
      db,
      () => {
        throw Error();
      },
      () => {},
    ).list()[0]?.kind,
  ).toBe("research");
  expect(act("run", id)).toBe(true);
  expect(inputs[0]).toMatchObject({ kind: "research", mode: "private" });
  await saved.stopAll();
  expect(act("edit", id, { ...draft, kind: "task" })).toBe(true);
  expect(act("run", id)).toBe(true);
  expect(inputs[1]?.kind).toBe("task");
  await saved.stopAll();
});

test("answers are read individually after restart and never put on rows or sent to a rerun", async () => {
  const { db, saved, id, act, inputs, add } = await withResult();
  const other = add();
  const restored = new SavedTasks(
    db,
    () => {
      throw Error();
    },
    () => {},
  );
  const result = restored.readResult([id], context);
  expect(result).toEqual({ at: expect.any(Number), text: answer });
  expect(restored.readResult([other], context)).toBeNull();
  expect(restored.list()[1]?.resultAt).toBe(result?.at);
  expect(restored.list()[1]?.last?.message).toBeUndefined();
  expect(restored.list()[1]).not.toHaveProperty("result");
  expect(JSON.stringify(restored.list())).not.toContain("Saturday hours");
  expect(JSON.stringify(db.get("savedTasks"))).not.toContain("Checked hours");
  expect(act("edit", id, { ...draft, name: "Weekend hours" })).toBe(true);
  expect(act("run", id)).toBe(true);
  expect(saved.readResult([id], context)).toEqual(result);
  expect(JSON.stringify(inputs)).not.toContain("Saturday hours");
  await saved.stopAll();
});

test("result IPC requires a trusted regular Agents window and exactly one task id", async () => {
  const { saved, id, act } = await withResult();
  expect(saved.readResult([id], undefined)).toBeNull();
  for (const change of [{ privateMode: true }, { agents: false }]) {
    const blocked = { ...context, ...change };
    expect(saved.readResult([id], blocked)).toBeNull();
    expect(saved.act(["deleteResult", id], blocked)).not.toBe(true);
  }
  for (const args of [[], [id, id], [null], ["bad"], [crypto.randomUUID()]])
    expect(saved.readResult(args, context)).toBeNull();
  expect(saved.readResult([id], context)?.text).toBe(answer);
  expect(act("save", { ...draft, result: { at: 1, text: answer } })).not.toBe(true);
  expect(act("edit", id, { ...draft, resultAt: 1 })).not.toBe(true);
});

test("a later Done replaces the previous answer while other outcomes keep its original date", async () => {
  const { saved, id, finish, db } = await withResult();
  const old = saved.readResult([id], context);
  expect(old?.text).toBe(answer);
  for (const outcome of ["Stopped", "Failed", "Timed out"] as const) {
    await finish({ outcome, answer: "partial" });
    expect(saved.list()[0]?.last?.outcome).toBe(outcome);
    expect(saved.readResult([id], context)).toEqual(old);
    expect(saved.list()[0]?.resultAt).toBe(old?.at);
  }
  await finish({ ...completed, answer: "Closed this weekend." });
  expect(saved.readResult([id], context)?.text).toBe("Closed this weekend.");
  expect(JSON.stringify(db.get("savedTasks"))).not.toContain("Saturday hours");
  for (const result of [{ outcome: "Done" } as const, { ...completed, answer: " \n " }]) {
    await finish(completed);
    await finish(result);
    expect(saved.readResult([id], context)).toBeNull();
    expect(saved.list()[0]?.last?.message).toBe("No result was written.");
    expect(saved.list()[0]?.resultAt).toBeUndefined();
  }
});

test("stored answers fit the limit including the cut notice without breaking emoji", async () => {
  const { saved, id, finish, db } = await withResult();
  const notice = "\nResult was cut at 20,000 characters.";
  const exact = answer.padEnd(20_000, "x");
  await finish({ ...completed, answer: exact });
  expect(saved.readResult([id], context)?.text).toBe(exact);
  await finish({ ...completed, answer: `${exact}!` });
  const cut = exact.slice(0, -notice.length) + notice;
  expect(saved.readResult([id], context)?.text).toBe(cut);
  expect(cut.length).toBe(20_000);
  const prefix = exact.slice(0, -notice.length - 1);
  await finish({ ...completed, answer: `${prefix}📚${answer}` });
  const reopened = new SavedTasks(
    db,
    () => {
      throw Error();
    },
    () => {},
  );
  expect(reopened.readResult([id], context)?.text).toBe(prefix + notice);
});

test("deleting one answer, deleting its task and clearing all answers survive restart", async () => {
  const { saved, id, finish, db, add, act } = await withResult();
  const other = add();
  await finish({ ...completed, answer: "Sunday hours" }, other);
  expect(act("deleteResult", id)).toBe(true);
  expect(saved.readResult([id], context)).toBeNull();
  expect(saved.readResult([other], context)?.text).toBe("Sunday hours");
  expect(JSON.stringify(db.get("savedTasks"))).not.toContain("Saturday hours");
  await finish(completed);
  expect(act("delete", other)).toBe(true);
  expect(JSON.stringify(db.get("savedTasks"))).not.toContain("Sunday hours");
  const third = add();
  await finish({ ...completed, answer: "Monday hours" }, third);
  saved.clearResults();
  expect(saved.readResult([id], context)).toBeNull();
  expect(saved.readResult([third], context)).toBeNull();
  const reopened = new SavedTasks(
    db,
    () => {
      throw Error();
    },
    () => {},
  );
  expect(reopened.list().map((row) => row.id)).toEqual([third, id]);
  expect(reopened.list().map((row) => row.last?.outcome)).toEqual(["Done", "Done"]);
  expect(reopened.list().map((row) => row.resultAt)).toEqual([undefined, undefined]);
  expect(JSON.stringify(db.get("savedTasks"))).not.toContain("hours\\nOpen");
});

test("Agents offers New task even when empty and reuses the chat form's kind choice", async () => {
  Object.assign(globalThis, { window: { browzer: {} } });
  try {
    const { Agents } = await import("./agents");
    const { TaskForm } = await import("./chat");
    const { saved, id, act } = await withResult();
    const render = (privateMode: boolean, rows = saved.list()) =>
      renderToStaticMarkup(
        createElement(Agents, {
          privateMode,
          state: {
            status: "starting",
            visible: true,
            running: 0,
            waiting: 0,
            centre: null,
            saved: rows,
          },
        }),
      );
    expect(render(false, [])).toContain("New task");
    expect(render(false)).toContain("View result");
    expect(render(false)).toContain("Result from");
    expect(render(false)).not.toContain("Saturday hours");
    expect(render(true)).not.toContain("New task");
    expect(render(true)).not.toContain("View result");
    expect(render(false)).toContain("Schedule");
    expect(render(false)).not.toMatch(/Save schedule|Weekday|Local time/);
    expect(render(true)).not.toContain("Schedule");
    expect(act("schedule", id, { time: "08:30", day: 2 })).toBe(true);
    const weekly = render(false);
    for (const label of ["Every week", "08:30", "Tuesday", "Next run", "Done", "View result"])
      expect(weekly).toContain(label);
    expect(act("edit", id, { ...draft, mode: "shared" })).toBe(true);
    expect(render(false)).toContain("Sign-ins need your approval");
    expect(render(false)).not.toContain("Every week");
    const form = renderToStaticMarkup(createElement(TaskForm, { instructions: "", close() {} }));
    expect(form).toContain("Kind");
    expect(form).toContain('value="task" selected="">Task');
    expect(form).toContain("Research report");
    const hint = "Chat history and attachments won’t carry over.";
    const fromChat = renderToStaticMarkup(
      createElement(TaskForm, { instructions: "Check again.", close() {} }),
    );
    expect(fromChat).toContain(hint);
    expect(fromChat).toContain("Check again.");
    expect(form).not.toContain(hint);
    const task = saved.list()[0];
    if (!task) throw Error("Expected a saved task");
    const edit = renderToStaticMarkup(
      createElement(TaskForm, { instructions: task.instructions, task, close() {} }),
    );
    expect(edit).not.toContain(hint);
  } finally {
    Reflect.deleteProperty(globalThis, "window");
  }
});

test("only bounded stored results with a valid timestamp can be read", async () => {
  const { db, id } = await withResult();
  const read = (at: number, text: string) => {
    db.set("savedTasks", [{ ...draft, id, result: { at, text } }]);
    const saved = new SavedTasks(
      db,
      () => {
        throw Error();
      },
      () => {},
    );
    return saved.readResult([id], context);
  };
  const exact = answer.padEnd(20_000, "x");
  expect(read(123, exact)?.text).toBe(exact);
  expect(read(123, `${exact}!`)).toBeNull();
  expect(read(-1, answer)).toBeNull();
  expect(read(1.5, answer)).toBeNull();
});

const nine = +new Date(2026, 11, 28, 9);
const minute = 60_000;
function routines(start = nine - minute, db?: Map<string, unknown>) {
  const clock = { now: start, available: true };
  const timers = new Map<() => void, number>();
  const options = {
    now: () => clock.now,
    available: () => clock.available,
    after(fire: () => void, ms: number) {
      timers.set(fire, clock.now + ms);
      return () => timers.delete(fire);
    },
  };
  return {
    ...setup(options, db),
    options,
    timers,
    clock,
    tick(at?: number) {
      expect(timers.size).toBe(1);
      for (const [fire, due] of timers) {
        clock.now = at ?? due;
        timers.delete(fire);
        fire();
        return;
      }
    },
  };
}

test("scheduling is opt-in, bounded and only available in regular Agents", () => {
  const { act, saved, add, timers, db } = routines();
  const id = add();
  expect(saved.list()[0]?.next).toBeUndefined();
  expect(timers.size).toBe(0);
  expect(act("save", { ...draft, schedule: "hourly" })).not.toBe(true);
  expect(act("edit", id, { ...draft, schedule: "hourly" })).not.toBe(true);
  for (const change of [{ privateMode: true }, { agents: false }])
    expect(saved.act(["schedule", id, "hourly"], { ...context, ...change })).not.toBe(true);
  for (const bad of [
    "cron",
    {},
    { time: "24:00" },
    { time: "07:32:23" },
    { time: "07:32", extra: true },
  ])
    expect(act("schedule", id, bad)).not.toBe(true);
  for (const day of [-1, 7, 2.5])
    expect(act("schedule", id, { time: "07:32", day })).not.toBe(true);
  expect(db.get("savedTasks")).toEqual([{ ...draft, id }]);
  expect(timers.size).toBe(0);
  for (const day of [0, 6]) expect(act("schedule", id, { time: "23:59", day })).toBe(true);
  expect(act("schedule", id, { time: "09:00" })).toBe(true);
  expect(timers.size).toBe(1);
  expect(saved.list()[0]?.next).toBe(nine);
  expect(act("schedule", id, null)).toBe(true);
  expect(timers.size).toBe(0);
  db.set("savedTasks", [{ ...draft, id, schedule: { time: "25:00" } }]);
  const restored = routines(nine, db);
  expect(restored.saved.list()[0]?.id).toBe(id);
  expect(restored.timers.size).toBe(0);
});

test("sign-in tasks cannot be scheduled through IPC, editing or stored schedules", () => {
  const { act, add, db, timers, saved } = routines();
  const id = add();
  const shared = { ...draft, mode: "shared" };
  expect(act("schedule", id, "hourly")).toBe(true);
  expect(act("edit", id, { ...draft, name: "Hours" })).toBe(true);
  expect(saved.list()[0]?.next).toBe(nine);
  expect(act("edit", id, shared)).toBe(true);
  expect(saved.list()[0]?.schedule).toBeUndefined();
  expect(act("schedule", id, "hourly")).not.toBe(true);
  expect(saved.act(["run", id], context, true)).not.toBe(true);
  expect(timers.size).toBe(0);
  db.set("savedTasks", [{ ...shared, id, schedule: "hourly" }]);
  const reopened = routines(nine - minute, db);
  expect(reopened.saved.list()[0]?.id).toBe(id);
  expect(reopened.timers.size).toBe(0);
  expect(reopened.act("edit", id, draft)).toBe(true);
  expect(reopened.timers.size).toBe(0);
});

test("deletion removes the earliest timer and clearing browsing data removes all schedules", () => {
  const { act, add, saved, db, timers, tick, runs } = routines();
  const a = add(),
    b = add();
  act("schedule", a, "hourly");
  act("schedule", b, { time: "09:01" });
  expect([...timers.values()]).toEqual([nine]);
  act("delete", a);
  tick();
  expect(runs).toHaveLength(0);
  expect([...timers.values()]).toEqual([nine + minute]);
  saved.clearResults();
  expect(timers.size).toBe(0);
  const restored = routines(nine, db);
  expect(restored.saved.list().map((t) => [t.id, t.schedule])).toEqual([[b, undefined]]);
  restored.act("schedule", b, "hourly");
  restored.act("delete", b);
  expect(restored.timers.size).toBe(0);
});

test("only one simultaneous firing runs, quietly, using the stored result path", async () => {
  const { act, add, saved, runs, inputs, tick } = routines();
  const a = add(),
    b = add();
  act("schedule", b, { time: "09:00", day: 1 });
  act("schedule", a, "hourly");
  tick(nine + 100);
  expect(runs).toHaveLength(1);
  expect(inputs[0]).toMatchObject({ mode: "private", instructions: draft.instructions });
  expect(saved.isScheduled("session")).toBeTrue();
  expect(saved.isScheduled("other")).toBeFalse();
  expect(saved.list().map((t) => t.next)).toEqual([nine + 7 * 86400000, nine + 3600000]);
  runs[0]?.resolve(completed);
  await runs[0]?.promise;
  expect(saved.isScheduled("session")).toBeTrue();
  expect(saved.readResult([b], context)?.text).toBe(answer);
  expect(saved.list()[0]?.last).toMatchObject({ at: nine + 100, outcome: "Done" });
  expect(act("run", a)).toBe(true);
  await saved.stopAll();
});

test("a busy or unavailable runner skips a firing without queuing", async () => {
  const { act, add, saved, runs, clock, tick, changes } = routines();
  const a = add(),
    b = add();
  act("schedule", a, "hourly");
  act("schedule", b, { time: "09:01" });
  expect(act("run", b)).toBe(true);
  expect(saved.isScheduled("session")).toBeFalse();
  tick();
  expect(runs).toHaveLength(1);
  await saved.stopAll();
  clock.available = false;
  const before = changes();
  tick();
  expect(changes()).toBeGreaterThan(before);
  clock.available = true;
  tick();
  expect(runs).toHaveLength(1);
  expect(saved.list()[1]?.last).toBeUndefined();
});

test("a running routine skips the next scheduled firing until cleanup completes", async () => {
  const { act, add, saved, runs, tick } = routines();
  const a = add(),
    b = add();
  act("schedule", a, "hourly");
  act("schedule", b, { time: "09:01" });
  tick();
  expect(act("run", b)).not.toBe(true);
  expect(act("schedule", a, null)).not.toBe(true);
  tick();
  expect(runs).toHaveLength(1);
  await saved.stopAll();
  tick();
  expect(runs).toHaveLength(1);
});

test("restart, wake and clock jumps skip missed times and rearm for the future", () => {
  const { act, add, saved, clock, db, timers } = routines();
  act("schedule", add(), "hourly");
  saved.suspend();
  expect(timers.size).toBe(0);
  act("schedule", add(), "hourly");
  expect(timers.size).toBe(0);
  clock.now = nine;
  saved.resume();
  expect(timers.size).toBe(1);
  expect(saved.list()[0]?.next).toBe(nine + 3600000);
  const reopened = routines(nine + 3600000, db);
  expect(reopened.runs).toHaveLength(0);
  expect(reopened.saved.list()[0]?.next).toBe(nine + 7200000);
  reopened.tick(nine + 7200000);
  expect(reopened.runs).toHaveLength(0);
  reopened.tick(nine - 500);
  expect(reopened.runs).toHaveLength(0);
  expect([...reopened.timers.values()]).toEqual([nine]);
  reopened.tick(nine - 100);
  expect(reopened.runs).toHaveLength(0);
  reopened.tick(nine + 5000);
  expect(reopened.runs).toHaveLength(0);
  reopened.tick(nine + 3600000 - 300);
  reopened.tick();
  expect(reopened.runs).toHaveLength(1);
});

test("a time zone change recomputes the next local slot before firing", () => {
  const before = process.env.TZ;
  try {
    process.env.TZ = "America/New_York";
    const morning = +new Date(2026, 11, 28, 9);
    const { act, add, tick, runs, saved, changes } = routines(morning - minute * 2);
    act("schedule", add(), { time: "09:00" });
    process.env.TZ = "America/Chicago";
    const scheduled = changes();
    tick();
    expect(changes()).toBeGreaterThan(scheduled);
    expect(runs).toHaveLength(0);
    expect(saved.list()[0]?.next).toBe(morning + 3600000);
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});

for (const [frequency, schedule, days] of [
  ["hourly", "hourly", 0],
  ["daily", { time: "09:00" }, 1],
  ["weekly", { time: "09:00", day: 1 }, 7],
] as const) {
  test(`${frequency} skips the same slot after a clock rewind, including after restart`, async () => {
    const { act, add, runs, tick, saved, clock, db } = routines();
    act("schedule", add(), schedule);
    tick();
    runs[0]?.resolve(completed);
    await runs[0]?.promise;
    const next = nine + (days ? days * 24 : 1) * 3600000;
    clock.now = nine - minute;
    saved.resume();
    tick();
    expect(runs).toHaveLength(1);
    const restored = routines(nine - minute, db);
    expect(restored.saved.list()[0]?.next).toBe(next);
    restored.tick();
    expect(restored.runs).toHaveLength(0);
    const later = routines(next - minute, db);
    later.tick();
    expect(later.runs).toHaveLength(1);
    await later.saved.stopAll();
  });
}

test("a manual start at or after the slot prevents a delayed scheduled start", async () => {
  for (const offset of [-1, 0, 100]) {
    const { act, add, runs, tick, saved, clock } = routines();
    const id = add();
    act("schedule", id, "hourly");
    clock.now = nine + offset;
    expect(act("run", id)).toBe(true);
    await saved.stopAll();
    tick(nine + 300);
    expect(runs).toHaveLength(offset < 0 ? 2 : 1);
    await saved.stopAll();
  }
});

test("a thrown availability check skips only this slot", async () => {
  const { act, add, runs, options, tick, saved } = routines();
  act("schedule", add(), "hourly");
  act("schedule", add(), { time: "09:01" });
  options.available = () => {
    throw Error("disconnected");
  };
  tick();
  expect(runs).toHaveLength(0);
  options.available = () => true;
  tick();
  expect(runs).toHaveLength(1);
  await saved.stopAll();
});

test("scheduled session ids arrive after dispatch and stay quiet across all outcomes", async () => {
  for (const outcome of ["Done", "Failed", "Stopped", "Timed out"] as const) {
    const { session, saved, act, add, tick, runs } = routines();
    const id = add(),
      other = add();
    session.id = undefined;
    act("schedule", id, "hourly");
    tick(nine + 4999);
    expect(runs).toHaveLength(1);
    session.id = "delayed";
    expect(saved.isScheduled("delayed")).toBeTrue();
    expect(act("run", other)).not.toBe(true);
    runs[0]?.resolve({ outcome });
    await runs[0]?.promise;
    expect(saved.isScheduled("delayed")).toBeTrue();
    expect(act("run", other)).toBe(true);
    await saved.stopAll();
  }
});

test("the last 100 completed scheduled sessions stay quiet, oldest out", async () => {
  const { session, act, add, tick, runs, saved, clock } = routines();
  act("schedule", add(), "hourly");
  for (let i = 0; i <= 100; i++) {
    clock.now = nine + i * 3600000 - minute;
    saved.resume();
    session.id = String(i);
    tick();
    runs[i]?.resolve(completed);
    await runs[i]?.promise;
    if (i === 99) expect(saved.isScheduled("0")).toBeTrue();
  }
  expect(runs).toHaveLength(101);
  expect(saved.isScheduled("0")).toBeFalse();
  expect(saved.isScheduled("1")).toBeTrue();
  expect(saved.isScheduled("100")).toBeTrue();
});

test("editing keeps the same task form during a run and lets the owner retry saving", async () => {
  Object.assign(globalThis, { window: { browzer: {} } });
  try {
    const { SavedList } = await import("./agents");
    const { act, add, saved, tick } = routines();
    const id = add();
    act("schedule", id, "hourly");
    const render = (editing = id) =>
      renderToStaticMarkup(createElement(SavedList, { tasks: saved.list(), editing, edit() {} }));
    const form = render().match(/<form.*?<\/form>/s)?.[0] ?? "";
    expect(form).toContain(draft.instructions);
    tick();
    expect(render()).toContain(form);
    expect(render()).toContain("Stop");
    expect(render("")).not.toContain("Save changes");
    const next = { ...draft, name: "Updated hours" };
    expect(act("edit", id, next)).toBe("This task is already running.");
    await saved.stopAll();
    expect(render()).toContain(form);
    expect(act("edit", id, next)).toBe(true);
    expect(render("")).toContain(next.name);
  } finally {
    Reflect.deleteProperty(globalThis, "window");
  }
});

test("a manual run on a rewound clock keeps its real time without reopening a completed slot", async () => {
  const { act, add, tick, saved, clock, db } = routines();
  const id = add();
  act("schedule", id, "hourly");
  tick();
  await saved.stopAll();
  clock.now = nine - minute;
  expect(act("run", id)).toBe(true);
  await saved.stopAll();
  expect(saved.list()[0]?.last?.at).toBe(clock.now);
  const restarted = routines(clock.now, db);
  restarted.tick();
  expect(restarted.runs).toHaveLength(0);
  expect(restarted.saved.list()[0]?.next).toBe(nine + 3600000);
});

test("scheduled cards archive once on either side of run cleanup, manual and owner work stay visible", async () => {
  const { saved, add, act, tick, runs, session } = routines();
  const id = add();
  const card: Card = {
    id: "session",
    agent: { id: "scheduled" },
    state: "completed",
    humanSignIn: false,
    currentOrigin: null,
    live: false,
    tabs: [],
    handoffs: [],
    start: nine,
    lastAt: nine,
    recent: [],
    revision: 1,
    tail: 0,
  };
  const data: Centre = {
    cards: [card],
    emergencyStopped: false,
    identities: [],
    signIn: null,
    grants: [],
    changes: [],
    agents: [],
    approvals: [],
    held: {},
    verifications: [],
    display: {},
    stale: false,
  };
  const archives: string[] = [];
  function check() {
    saved.archiveFinished(data, (taskId) => {
      archives.push(taskId);
      data.display = editTasks(data, ["display", "archive", taskId]) ?? {};
    });
  }
  act("schedule", id, "hourly");
  tick();
  card.live = true;
  check();
  card.live = false;
  data.stale = true;
  check();
  data.stale = false;
  data.approvals = [{ review: { taskId: card.id } } as Approval];
  check();
  data.approvals = [];
  expect(archives).toEqual([]);
  check();
  expect(data.display).toEqual({ session: "archived" });
  runs[0]?.resolve(completed);
  await runs[0]?.promise;
  expect(saved.readResult([id], context)?.text).toBe(answer);
  data.display = {};
  check();
  expect(archives).toEqual(["session"]);

  for (const state of [
    "cancelled",
    "failed",
    "waiting_approval",
    "outcome_unknown",
    "completed",
  ] as const) {
    session.id = card.id = state;
    card.state = state;
    card.facts = { ...taskFacts([]), decisions: ["Confirmed"] };
    expect(saved.act(["run", id], context, state !== "completed")).toBe(true);
    runs.at(-1)?.resolve({ outcome: "Failed" });
    await runs.at(-1)?.promise;
    check();
  }
  expect(archives).toEqual(["session", "cancelled", "failed"]);

  // Reusing the oldest synthetic ID proves its archive marker left with the quiet history.
  for (let i = 0; i <= 100; i++) {
    session.id = card.id = i === 100 ? "session" : String(i);
    expect(saved.act(["run", id], context, true)).toBe(true);
    runs.at(-1)?.resolve(completed);
    await runs.at(-1)?.promise;
    check();
  }
  expect(archives.at(-1)).toBe("session");
});
