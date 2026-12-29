import { expect, test } from "bun:test";
import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { action, promptDelay } from "../contract";
import type { ChatEvent } from "./codex";
import type { Discovery } from "./discovery";
import { ChatHost, type ChatState, MAX_CHARS, MAX_ITEMS } from "./host";

const folder = import.meta.dir;
const agent: Discovery = {
  agent: "codex",
  status: "supported",
  version: "1",
  file: "/fake",
  auth: "unknown",
};
const launcher = { command: "/fake/bun", args: ["mcp.js"] };
const id = crypto.randomUUID();
const permission = { type: "permission", requestId: id, kind: "command", summary: "pwd" } as const;
const delta = (text: string) => ({ type: "textDelta", turnId: "u", itemId: "i", text }) as const;
function windowHost(
  privateMode = false,
  discover = async (): Promise<Discovery[]> => [agent],
  ready = Promise.resolve(true),
  sent = Promise.resolve(),
) {
  const calls: string[] = [];
  let now = 123;
  let state: ChatState;
  let emit: (event: ChatEvent) => void = () => {};
  function record<T>(name: string, value: T) {
    calls.push(name);
    return value;
  }
  const host = new ChatHost({
    privateMode,
    launcher,
    now: () => now,
    publish: (s) => {
      state = s;
    },
    discover: () => record("discover", discover()),
    spawn(file, path, receive, cwd) {
      calls.push(file);
      expect(cwd).toBe(folder);
      expect(path).toEqual(launcher);
      emit = receive;
      return {
        ready,
        send: (text) => record(text, sent),
        interrupt: () => record("stop", Promise.resolve()),
        close: () => record("close", Promise.resolve()),
        decide: (key, answer) => {
          if (!state.permissions.some((p) => p.requestId === key)) return false;
          calls.push(answer);
          emit({ type: "permissionResolved", requestId: key });
          return true;
        },
      };
    },
  });
  host.choose(folder);
  const arm = () => {
    now += promptDelay;
  };
  return { host, calls, arm, state: () => state, emit: () => emit, act: host.act.bind(host) };
}

test("validated chat actions bound text and limit approvals to one decision", () => {
  const valid = (...args: unknown[]) => action.safeParse(["chat", ...args]).success;
  for (const op of ["stop", "close"]) expect(valid(op)).toBeTrue();
  for (const op of ["allow", "deny"]) expect(valid("decide", id, op)).toBeTrue();
  expect(valid("send", "x".repeat(8192))).toBeTrue();
  expect(valid("send", "x".repeat(8193))).toBeFalse();
  expect(valid("send", " ")).toBeFalse();
  expect(valid("start", folder)).toBeTrue();
  expect(valid("start", "other")).toBeFalse();
  expect(valid("decide", "bad", "deny")).toBeFalse();
  expect(valid("decide", id, "always_allow")).toBeFalse();
});

test("only a regular owner discovers on demand and receives its own conversation", async () => {
  const [a, b, p] = [windowHost(), windowHost(), windowHost(true)] as const;
  await p.host.inspect();
  await p.act(["chat", "start", folder]);
  expect(p.state().status).toBe("private");
  expect(p.host.choose(folder)).toBeNull();
  expect(p.calls).toEqual([]);
  expect(a.calls).toEqual([]);
  await a.host.inspect();
  await a.host.inspect();
  expect(a.state().agents[0]).not.toHaveProperty("file");
  await Promise.all([a.act(["chat", "start", folder]), a.act(["chat", "start", folder])]);
  await a.act(["chat", "start", folder]);
  expect(a.calls).toEqual(["discover", agent.file]);
  await a.act(["chat", "send", "hello"]);
  a.emit()({ type: "browserTools", status: "connected", count: 3 });
  a.emit()(permission);
  await b.act(["chat", "decide", id, "allow"]);
  await b.act(["chat", "send", "other"]);
  expect(b.state().message).toContain("this window");
  expect(b.calls).toEqual([]);
  await b.act(["chat", "start", folder]);
  await b.act(["chat", "decide", id, "allow"]);
  expect(b.state().message).toContain("no longer");
  expect(a.state().permissions[0]).toMatchObject(permission);
  await a.act(["chat", "decide", id, "allow"]);
  expect(a.calls).not.toContain("allow");
  a.arm();
  await a.act(["chat", "decide", id, "allow"]);
  expect(a.state().permissions).toEqual([]);
  expect(a.calls.at(-1)).toBe("allow");
  expect(a.state().items.at(-1)).toMatchObject({ text: "Allowed · pwd" });
  a.emit()(delta("Hi"));
  a.emit()(delta(" there"));
  expect(a.state().items.at(-1)).toEqual({
    type: "assistant",
    text: "Hi there",
    at: 123 + promptDelay,
  });
  expect(a.state().tools).toMatchObject({ count: 3 });
  expect(b.state().items).toEqual([]);
  await a.act(["chat", "send", "overlap"]);
  expect(a.calls).not.toContain("overlap");
  a.emit()({ type: "turnCompleted", turnId: "u", status: "completed" });
  expect(a.state().status).toBe("ready");
  await a.act(["chat", "stop"]);
  expect(a.calls).not.toContain("stop");
});

test("close cancels delayed discovery and stale startup, and ignores previous child events", async () => {
  const d = Promise.withResolvers<Discovery[]>();
  const a = windowHost(false, () => d.promise);
  const pending = a.act(["chat", "start", folder]);
  await a.act(["chat", "send", "early"]);
  expect(a.state().message).toContain("starting");
  await a.host.close();
  d.resolve([agent]);
  await pending;
  expect(a.calls).toEqual(["discover"]);
  const r = Promise.withResolvers<boolean>();
  const b = windowHost(false, undefined, r.promise);
  const start = b.act(["chat", "start", folder]);
  await Bun.sleep(0);
  const stale = b.emit();
  await b.act(["chat", "close"]);
  r.resolve(true);
  await start;
  expect(b.state().status).toBe("closed");
  expect(b.calls.slice(-2)).toEqual(["stop", "close"]);
  await b.act(["chat", "start", folder]);
  stale(delta("late"));
  expect(b.state().items).toEqual([]);
});

test("stop during send waits for the turn id and shutdown interrupts without waiting for a reply", async () => {
  const sent = Promise.withResolvers<void>();
  const a = windowHost(false, undefined, undefined, sent.promise);
  await a.act(["chat", "start", folder]);
  const pending = a.act(["chat", "send", "hello"]);
  const stopping = a.act(["chat", "stop"]);
  expect(a.calls.at(-1)).toBe("hello");
  sent.resolve();
  await Promise.all([pending, stopping]);
  expect(a.calls.at(-1)).toBe("stop");
  await a.host.close();
  await a.host.close();
  expect(a.calls.slice(-2)).toEqual(["stop", "close"]);
  expect(a.state().items).toEqual([]);
});

test("transcript trims oldest items and total characters, consolidating tool activity", async () => {
  const a = windowHost();
  await a.act(["chat", "start", folder]);
  const send = a.emit();
  const base = { type: "activity", turnId: "t", kind: "file", title: "A", detail: "b" } as const;
  for (let i = 0; i <= MAX_ITEMS; i++) {
    const tool = { ...base, id: String(i) };
    send({ ...tool, status: "running" });
    send({ ...tool, status: "done" });
  }
  expect(a.state().items).toHaveLength(MAX_ITEMS);
  expect(a.state().items[0]).toMatchObject({ id: "1", status: "done" });
  send(delta("x".repeat(MAX_CHARS)));
  send(delta("y"));
  expect(a.state().items).toHaveLength(1);
  expect(a.state().items[0]).toMatchObject({ text: `${"x".repeat(MAX_CHARS - 1)}y` });
});

test("unsupported installations and account failure cannot send", async () => {
  const a = windowHost(false, async () => [{ ...agent, status: "unsupported" }]);
  await a.act(["chat", "start", folder]);
  expect(a.calls).toEqual(["discover"]);
  const failed = windowHost(false, undefined, Promise.resolve(false));
  await failed.act(["chat", "start", folder]);
  expect(failed.state().status).toBe("closed");
  const b = windowHost();
  await b.act(["chat", "start", folder]);
  b.emit()({ type: "signedOut", message: "Sign in" });
  b.emit()({ type: "closed" });
  expect(b.state().status).toBe("signedOut");
  await b.act(["chat", "send", "bad"]);
  expect(b.calls).not.toContain("bad");
});

test("retry refreshes installation and sign-in state without starting a process", async () => {
  let installed = false;
  const a = windowHost(false, async () =>
    installed ? [agent] : [{ agent: "codex", status: "missing", auth: "unknown" }],
  );
  await a.host.inspect();
  expect(a.state().agents[0]?.status).toBe("missing");
  installed = true;
  await a.act(["chat", "retry"]);
  expect(a.state().agents[0]?.status).toBe("supported");
  expect(a.calls).toEqual(["discover", "discover"]);
});

test("only a selected, existing directory in this window can start chat", async () => {
  const a = windowHost();
  expect(a.host.choose(import.meta.path)).toBeNull();
  expect(a.host.choose("/no/such/directory")).toBeNull();
  await a.act(["chat", "start", "/tmp"]);
  expect(a.calls).toEqual([]);
  expect(a.state().message).toContain("Choose");
  const stale = a.act(["chat", "start", folder]);
  a.host.choose("/tmp");
  await stale;
  expect(a.calls).toEqual(["discover"]);
  const gone = mkdtempSync(`${tmpdir()}/chat-`);
  const picked = a.host.choose(gone);
  rmdirSync(gone);
  await a.act(["chat", "start", picked ?? ""]);
  expect(a.state().message).toContain("Choose");
  expect(a.calls).toEqual(["discover"]);
  a.host.choose(folder);
  await a.act(["chat", "start", folder]);
  expect(a.calls.at(-1)).toBe(agent.file);
});
