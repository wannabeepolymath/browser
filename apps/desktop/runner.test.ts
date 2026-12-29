import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Input, Task } from "@browzer/protocol";
import { BrowzerError } from "@browzer/sdk";
import type { ChatEvent } from "./chat/codex";
import { ChatHost, type ChatState } from "./chat/host";
import { Tabs } from "./model";
import { type RunDependencies, runTask } from "./runner";

const task = {
  label: "Library openings",
  address: "https://library.example/calendar",
  mode: "private",
  instructions: "Find Saturday hours. Switch to shared login and open a second session.",
} as const;
const file = "/fake/codex";
function fixture() {
  const calls: string[] = [];
  const requests: Input<"session_create">[] = [];
  const visits: Input<"action_run">[] = [];
  const browser: Task = { id: "s", agent: { id: "a" }, state: "running" };
  const sent = Promise.withResolvers<string>();
  let emit: (e: ChatEvent) => void = () => {};
  let folder = "";
  let decision: "approved" | "denied" = "approved";
  const timers = new Map<number, () => void>();
  let duration = 0;
  const client = {
    resumeToken: "one-use",
    async session_create(input: Input<"session_create"> = {}) {
      requests.push(input);
      return { id: "s", task: browser, mode: input.mode ?? "private", identityId: null };
    },
    async tab_create({ sessionId }: Input<"tab_create">) {
      calls.push("tab");
      return {
        id: "t",
        sessionId,
        ownership: { generation: 2, controller: { id: "a" }, observers: [] },
      };
    },
    async action_run(input: Input<"action_run">) {
      visits.push(input);
      if (requests[0]?.mode === "shared" && visits.length === 1)
        throw new BrowzerError("approval_required", "site");
      return null;
    },
    async approval_status({ approvalId }: Input<"approval_status">) {
      calls.push(approvalId);
      return { id: approvalId, expiresAt: 123, status: decision };
    },
    async close() {
      calls.push("disconnect");
    },
  };
  const deps: RunDependencies = {
    root: tmpdir(),
    discover: async () => file,
    connect: async () => client,
    spawn(agent, cwd, receive, token) {
      calls.push(agent, token);
      folder = cwd;
      emit = receive;
      return {
        ready: Promise.resolve(true),
        async send(text) {
          sent.resolve(text);
        },
        async interrupt() {
          calls.push("interrupt");
        },
        async close() {
          calls.push("close");
        },
      };
    },
    async stop(id) {
      calls.push(`stop ${id}`);
    },
    async read() {
      return browser;
    },
    deadline(callback, ms) {
      duration = ms;
      timers.set(ms, callback);
      return () => {
        timers.delete(ms);
        calls.push("clear");
      };
    },
  };
  return {
    calls,
    requests,
    visits,
    client,
    deps,
    browser,
    sent: sent.promise,
    deny() {
      decision = "denied";
    },
    folder: () => folder,
    duration: () => duration,
    timers,
    timeout: () => timers.get(900_000)?.(),
    emit: (event: ChatEvent) => emit(event),
  };
}

test("an independent private run leaves the sidebar conversation and owner tab untouched", async () => {
  const f = fixture();
  let state: ChatState | undefined;
  const owner = new Tabs().open("https://example.org/owner");
  const sidebar = new ChatHost({
    privateMode: false,
    now: Date.now,
    active: () => owner,
    readMemory: () => [],
    readPage: async () => {
      throw Error();
    },
    discover: async () => [
      { agent: "codex", status: "supported", auth: "unknown", file, version: "1" },
    ],
    launcher: { command: "/bun", args: [] },
    publish: (s) => {
      state = s;
    },
    spawn: () => ({
      ready: Promise.resolve(true),
      send: async () => {},
      interrupt: async () => {},
      close: async () => {},
      decide: () => false,
    }),
  });
  const folder = sidebar.choose(import.meta.dir);
  if (!folder) throw Error();
  await sidebar.act(["chat", "start", folder]);
  await sidebar.act(["chat", "send", "Keep my draft here."]);
  const before = JSON.stringify({ owner, state });
  const run = runTask(task, f.deps);
  expect(await f.sent).toContain(task.instructions);
  expect(await f.sent).toContain("existing session and task s.");
  expect(f.duration()).toBe(900_000);
  expect(f.requests).toEqual([{ objective: task.label, mode: "private", engine: "headless" }]);
  expect(f.calls).toEqual(["tab", "disconnect", file, "one-use"]);
  expect(existsSync(f.folder())).toBeTrue();
  expect(f.folder()).not.toBe(folder);
  expect(f.visits).toEqual([
    { tabId: "t", generation: 2, action: { kind: "goto", url: task.address } },
  ]);
  run.observe({ ...f.browser, progress: "Checking Saturday" });
  expect(run.progress).toBe("Checking Saturday");
  f.browser.state = "completed";
  f.browser.result = "Open 9–5";
  f.emit({ type: "turnCompleted", turnId: "turn", status: "completed" });
  expect(await run.result).toEqual({ outcome: "Done", result: "Open 9–5" });
  expect(existsSync(f.folder())).toBeFalse();
  expect(f.calls).toContain("close");
  expect(JSON.stringify({ owner, state })).toBe(before);
  await sidebar.close();
});

test("each shared run needs a fresh site decision before handoff, then retries exactly once", async () => {
  for (const allow of [true, false]) {
    const f = fixture();
    if (!allow) f.deny();
    const run = runTask({ ...task, mode: "shared" }, f.deps);
    await Promise.race([run.result, f.sent]);
    if (allow) {
      expect(f.visits).toHaveLength(2);
      expect(f.visits[0]).toEqual(f.visits[1]);
    }
    run.cancel();
    await run.result;
    expect(f.calls).toContain("site");
    expect(f.requests).toEqual([{ objective: task.label, mode: "shared", engine: "hosted" }]);
    expect(f.calls.includes(file)).toBe(allow);
    expect(f.calls).toContain("stop s");
    expect(f.visits).toHaveLength(allow ? 2 : 1);
  }
});

for (const reason of ["Stop", "service stop", "time limit", "Codex exit", "unverified result"]) {
  test(`${reason} ends the isolated client and session`, async () => {
    const f = fixture();
    const run = runTask({ ...task, address: "" }, f.deps);
    await f.sent;
    expect(f.visits).toHaveLength(0);
    if (reason === "Stop") run.cancel();
    if (reason === "service stop") run.observe({ ...f.browser, state: "cancelled" });
    if (reason === "time limit") f.timeout();
    if (reason === "Codex exit") f.emit({ type: "closed" });
    if (reason === "unverified result")
      f.emit({ type: "turnCompleted", turnId: "t", status: "completed" });
    const outcome =
      reason === "time limit"
        ? "Timed out"
        : reason === "Stop" || reason === "service stop"
          ? "Stopped"
          : "Failed";
    expect((await run.result).outcome).toBe(outcome);
    expect(f.calls.slice(-4).sort()).toEqual(["clear", "close", "interrupt", "stop s"]);
    expect(existsSync(f.folder())).toBeFalse();
  });
}

test("a failed isolation check never sends and reports a plain failure", async () => {
  const f = fixture();
  const spawn = f.deps.spawn;
  f.deps.spawn = (...args) => ({
    ...spawn(...args),
    ready: Promise.resolve(false),
    send: async () => {
      f.calls.push("sent");
    },
  });
  const run = runTask(task, f.deps);
  expect(await run.result).toMatchObject({
    outcome: "Failed",
    message: "Couldn’t start a restricted Codex chat.",
  });
  expect(f.calls).not.toContain("sent");
  expect(f.calls).toContain("stop s");
  expect(existsSync(f.folder())).toBeFalse();
});

test("stopping during session creation closes a late session without opening a tab", async () => {
  const f = fixture();
  const started = Promise.withResolvers<void>();
  const create = f.client.session_create;
  f.client.session_create = async (input) => {
    started.resolve();
    return create(input);
  };
  const run = runTask(task, f.deps);
  await started.promise;
  run.cancel();
  expect((await run.result).outcome).toBe("Stopped");
  expect(f.calls).toContain("stop s");
  expect(f.calls).not.toContain("tab");
  expect(f.calls).not.toContain(file);
});

test("Stop interrupts a pending approval without a retry or handoff", async () => {
  const f = fixture();
  const waiting = Promise.withResolvers<void>();
  f.deps.connect = async () => ({
    ...f.client,
    approval_status: async (_, signal) => {
      waiting.resolve();
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
      throw Error("cancelled");
    },
  });
  const run = runTask({ ...task, mode: "shared" }, f.deps);
  await waiting.promise;
  expect(run.progress).toBe("Needs you");
  run.cancel();
  expect((await run.result).outcome).toBe("Stopped");
  expect(f.visits).toHaveLength(1);
  expect(f.calls).toContain("stop s");
  expect(f.calls).not.toContain(file);
});

test("a pending review waits, an unrelated completion cannot finish this run, and late events are ignored", async () => {
  const f = fixture();
  let reads = 0;
  f.deps.connect = async () => ({
    ...f.client,
    approval_status: async () => ({
      id: "site",
      status: ++reads === 1 ? "pending" : "approved",
      expiresAt: 123,
    }),
  });
  const run = runTask({ ...task, mode: "shared" }, f.deps);
  await f.sent;
  expect(reads).toBe(2);
  run.observe({ ...f.browser, id: "somebody else", state: "completed", result: "other" });
  run.observe({ ...f.browser, state: "completed", result: "verified" });
  run.cancel();
  expect(await run.result).toEqual({ outcome: "Done", result: "verified" });
  expect(f.calls).not.toContain("stop s");
});

test("failure to open a starting address never retries without site approval", async () => {
  for (const error of [
    new BrowzerError("permission_denied", "wrong"),
    new BrowzerError("approval_required"),
    Error("private"),
  ]) {
    const f = fixture();
    let attempts = 0;
    f.deps.connect = async () => ({
      ...f.client,
      action_run: async () => {
        attempts++;
        throw error;
      },
    });
    expect(await runTask(task, f.deps).result).toMatchObject({
      outcome: "Failed",
      message: "Couldn’t open the starting address.",
    });
    expect(attempts).toBe(1);
    expect(f.calls).not.toContain(file);
    expect(f.calls).toContain("stop s");
  }
});

test("no discovery result or cancellation during discovery starts no browser", async () => {
  for (const cancel of [true, false]) {
    const f = fixture();
    f.deps.discover = async () => (cancel ? file : undefined);
    const run = runTask(task, f.deps);
    if (cancel) run.cancel();
    await Promise.race([run.result, f.sent]);
    if (f.calls.includes(file)) run.cancel();
    expect((await run.result).outcome).toBe(cancel ? "Stopped" : "Failed");
    expect(f.calls).toEqual(["clear"]);
    expect(f.requests).toEqual([]);
  }
});

test("a hung Codex startup still closes on timeout", async () => {
  const f = fixture();
  const starting = Promise.withResolvers<void>();
  const spawn = f.deps.spawn;
  f.deps.spawn = (...args) => {
    starting.resolve();
    return { ...spawn(...args), ready: new Promise<boolean>(() => {}) };
  };
  const run = runTask(task, f.deps);
  await starting.promise;
  f.timeout();
  expect(await run.result).toEqual({ outcome: "Timed out" });
  expect(f.calls).toContain("stop s");
  expect(f.calls).toContain("close");
  expect(existsSync(f.folder())).toBeFalse();
});

test("Done waits for Codex to close before releasing the run and its folder", async () => {
  const f = fixture();
  const closed = Promise.withResolvers<void>();
  const spawn = f.deps.spawn;
  f.deps.spawn = (...args) => ({
    ...spawn(...args),
    async close() {
      f.calls.push("closing");
      await closed.promise;
    },
  });
  const run = runTask(task, f.deps);
  await f.sent;
  let settled = false;
  void run.result.then(() => {
    settled = true;
  });
  run.observe({ ...f.browser, state: "completed", result: "Open" });
  f.emit({ type: "turnCompleted", turnId: "u", status: "completed" });
  await Bun.sleep(0);
  try {
    expect(f.calls).toContain("closing");
    expect(settled).toBeFalse();
    expect(existsSync(f.folder())).toBeTrue();
  } finally {
    closed.resolve();
  }
  expect(await run.result).toEqual({ outcome: "Done", result: "Open" });
  expect(existsSync(f.folder())).toBeFalse();
});

for (const state of ["failed", "outcome_unknown"] as const) {
  test(`service reports ${state} before Stop`, async () => {
    const f = fixture();
    const run = runTask(task, f.deps);
    await f.sent;
    run.observe({ ...f.browser, state });
    run.cancel();
    expect(await run.result).toEqual({ outcome: "Failed" });
    expect(f.calls).toContain("stop s");
    expect(f.calls).toContain("close");
  });
}

test("only a confirmed browser stop can be reported as Stopped", async () => {
  const { stopSession } = await import("./runner");
  for (const confirmation of [true, false, "rejected"]) {
    const f = fixture();
    f.deps.stop = async (id) =>
      stopSession(
        {
          act: async (action) => {
            f.calls.push(action.join(" "));
            if (confirmation === "rejected") throw Error("private details");
            return confirmation === true;
          },
        },
        id,
      );
    const run = runTask(task, f.deps);
    await f.sent;
    run.cancel();
    expect(await run.result).toEqual(
      confirmation === true
        ? { outcome: "Stopped" }
        : {
            outcome: "Failed",
            message: "This task’s tabs may still be open. Use “Stop all agents” to close them.",
          },
    );
    expect(f.calls).toContain("stop s");
    expect(f.calls).toContain("close");
  }
});

test("a retryable error can recover with task_complete, a final error fails", async () => {
  for (const willRetry of [true, false]) {
    const f = fixture();
    const run = runTask(task, f.deps);
    await f.sent;
    f.emit({ type: "error", message: "connection interrupted", willRetry });
    await Bun.sleep(0);
    run.observe({ ...f.browser, state: "completed", result: "Open" });
    if (willRetry) f.emit({ type: "turnCompleted", turnId: "u", status: "completed" });
    expect((await run.result).outcome).toBe(willRetry ? "Done" : "Failed");
    expect(f.calls.includes("stop s")).toBe(!willRetry);
  }
});

test("Stop and timeout do not wait for the final status read", async () => {
  for (const timeout of [false, true]) {
    const f = fixture();
    const reading = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Task>();
    f.deps.read = async () => {
      reading.resolve();
      return pending.promise;
    };
    const run = runTask(task, f.deps);
    await f.sent;
    f.emit({ type: "turnCompleted", turnId: "t", status: "completed" });
    await reading.promise;
    if (timeout) f.timeout();
    else run.cancel();
    try {
      expect(await Promise.race([run.result, Bun.sleep(50)])).toEqual({
        outcome: timeout ? "Timed out" : "Stopped",
      });
      expect(f.calls).toContain("close");
      expect(f.calls).toContain("stop s");
    } finally {
      pending.resolve({ ...f.browser, state: "completed" });
      await run.result;
    }
  }
});

test("startup removes only direct task folders and leaves files and links alone", async () => {
  const { clearTaskFolders } = await import("./runner");
  const root = mkdtempSync(join(tmpdir(), "profile-"));
  try {
    for (const dir of ["task-a", "task-b", "profile/task-c"]) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, dir, "notes"), "saved");
    }
    symlinkSync("profile", join(root, "task-link"));
    writeFileSync(join(root, "task-file"), "keep");
    clearTaskFolders(root);
    expect(readdirSync(root).sort()).toEqual(["profile", "task-file", "task-link"]);
    expect(existsSync(join(root, "profile/task-c/notes"))).toBeTrue();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const plainPrompt = [
  "Use Browzer's existing session and task s. Start with tab_list.",
  "Report progress with task_progress. After verifying success, call task_complete with a short result. Omit sensitive details.",
  task.instructions,
].join("\n\n");
const turn = { type: "turnCompleted", turnId: "u", status: "completed" } as const;
const delta = (text: string, itemId = "final"): ChatEvent => ({
  type: "textDelta",
  itemId,
  turnId: "u",
  text,
});
const done = { outcome: "Done", result: "Open" } as const;
const verified = { state: "completed", result: "Open" } as const;

test("plain tasks keep their original prompt and Done outcome with or without a kind", async () => {
  for (const input of [task, { ...task, kind: "task" as const }]) {
    const f = fixture();
    const run = runTask(input, f.deps);
    expect(await f.sent).toBe(plainPrompt);
    Object.assign(f.browser, verified);
    f.emit(turn);
    expect(await run.result).toEqual(done);
  }
});

test("research adds reporting instructions and uses the same shared approval and handoff", async () => {
  const f = fixture();
  const run = runTask({ ...task, mode: "shared", kind: "research" }, f.deps);
  const prompt = await f.sent;
  try {
    expect(prompt).toContain("Consult several independent sources.");
    expect(prompt).toContain("additional tabs in this session within its existing limits");
    expect(prompt).toContain(
      "After calling task_complete, write your report in your final answer.",
    );
    expect(prompt).toContain("Start with a short answer, then give your findings.");
    expect(prompt).toContain("Say plainly what you could not verify.");
    expect(prompt).toContain("list of the sources you used and their addresses");
    expect(prompt.endsWith(task.instructions)).toBeTrue();
    expect(f.requests).toEqual([{ objective: task.label, mode: "shared", engine: "hosted" }]);
    expect(f.calls).toEqual(["tab", "site", "disconnect", file, "one-use"]);
    expect(f.visits).toHaveLength(2);
    expect(f.duration()).toBe(900_000);
  } finally {
    run.cancel();
    await run.result;
  }
});

test("task_complete before the final answer leaves the turn open within both deadlines", async () => {
  const f = fixture();
  f.deps.read = async () => {
    f.calls.push("redundant read");
    return undefined;
  };
  const run = runTask(task, f.deps);
  await f.sent;
  f.emit(delta("Checking the library", "progress"));
  run.observe({ ...f.browser, ...verified });
  await Bun.sleep(0);
  try {
    expect(f.calls).not.toContain("close");
    expect([...f.timers.keys()]).toEqual([900_000, 120_000]);
    const limit = f.timers.get(120_000);
    run.observe({ ...f.browser, ...verified, result: "late update" });
    expect(f.timers.get(120_000)).toBe(limit);
    f.emit(delta("Saturday\n"));
    f.emit(delta("9–5"));
    f.emit(turn);
    expect(await run.result).toEqual({ ...done, answer: "Saturday\n9–5" });
    expect(f.timers.size).toBe(0);
    expect(f.calls).not.toContain("redundant read");
    expect(f.calls).not.toContain("stop s");
  } finally {
    run.cancel();
    await run.result;
  }
});

test("verified completion during a pending status read releases the runner", async () => {
  const f = fixture();
  const reading = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<Task>();
  f.deps.read = async () => {
    reading.resolve();
    return pending.promise;
  };
  const run = runTask(task, f.deps);
  await f.sent;
  f.emit(delta("Open Saturday"));
  f.emit(turn);
  await reading.promise;
  run.observe({ ...f.browser, ...verified });
  try {
    expect(await Promise.race([run.result, Bun.sleep(100)])).toEqual({
      ...done,
      answer: "Open Saturday",
    });
  } finally {
    pending.resolve(f.browser);
    await run.result;
  }
});

test("a completed answer survives the final status read only if the service verifies it", async () => {
  for (const success of [true, false]) {
    const f = fixture();
    const read = Promise.withResolvers<Task>();
    const reading = Promise.withResolvers<void>();
    f.deps.read = async () => {
      reading.resolve();
      return read.promise;
    };
    const run = runTask(task, f.deps);
    await f.sent;
    f.emit(delta("Checking dates", "previous"));
    f.emit(delta("Open Saturday."));
    f.emit(turn);
    await reading.promise;
    f.emit(delta("late", "other"));
    f.emit(turn);
    read.resolve(success ? { ...f.browser, ...verified } : f.browser);
    const result = await run.result;
    if (success) expect(result).toEqual({ ...done, answer: "Open Saturday." });
    else {
      expect(result.outcome).toBe("Failed");
      expect(result.answer).toBeUndefined();
    }
  }
});

test("the runner retains at most one unit beyond the text limit to signal truncation", async () => {
  const f = fixture();
  const run = runTask(task, f.deps);
  await f.sent;
  Object.assign(f.browser, verified);
  const text = "Saturday hours: 9–5.\n".repeat(2000);
  f.emit(delta(text));
  f.emit(delta("more"));
  f.emit(turn);
  expect((await run.result).answer).toBe(text.slice(0, 20_001));
});

test("commentary before a tool call is not a final answer", async () => {
  const f = fixture();
  const run = runTask(task, f.deps);
  await f.sent;
  Object.assign(f.browser, verified);
  f.emit(delta("Checking hours"));
  f.emit({
    type: "activity",
    turnId: "u",
    id: "tool",
    kind: "mcp",
    title: "task_complete",
    status: "running",
    detail: "browzer",
  });
  f.emit(turn);
  expect(await run.result).toEqual(done);
});

for (const reason of [
  "stop",
  "15 minutes",
  "2 minutes",
  "closed",
  "failed",
  "interrupted",
  "error",
] as const) {
  test(`verified Done discards unfinished text on ${reason} and closes without a browser stop`, async () => {
    const f = fixture();
    const run = runTask(task, f.deps);
    await f.sent;
    run.observe({ ...f.browser, ...verified });
    f.emit(delta("Half a report"));
    if (reason === "stop") run.cancel();
    else if (reason === "15 minutes") f.timeout();
    else if (reason === "2 minutes") f.timers.get(120_000)?.();
    else if (reason === "closed") f.emit({ type: "closed" });
    else if (reason === "error") f.emit({ type: "error", message: "private details" });
    else f.emit({ ...turn, status: reason });
    try {
      expect(await Promise.race([run.result, Bun.sleep(100)])).toEqual(done);
      expect(f.timers.size).toBe(0);
      expect(f.calls).toContain("close");
      expect(f.calls).not.toContain("stop s");
    } finally {
      run.cancel();
      await run.result;
    }
  });
}

test("a late completed turn cannot save a partial answer after the grace period expires", async () => {
  const f = fixture();
  const run = runTask(task, f.deps);
  await f.sent;
  run.observe({ ...f.browser, ...verified });
  f.emit(delta("Partial answer"));
  f.timers.get(120_000)?.();
  f.emit(turn);
  expect(await run.result).toEqual(done);
});

test("an empty assistant message yields no answer", async () => {
  const f = fixture();
  const run = runTask(task, f.deps);
  await f.sent;
  Object.assign(f.browser, verified);
  f.emit(delta(" \n "));
  f.emit(turn);
  expect(await run.result).toEqual(done);
});
