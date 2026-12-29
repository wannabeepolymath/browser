import { expect, test } from "bun:test";
import type { Approval, Card, Centre } from "./agent-model";
import { action } from "./contract";
import { createInbox, type Mode, type Notice, notifications } from "./notify";

const task = {
  id: "a",
  agent: { id: "helper" },
  objective: "Book seats",
  state: "running",
  tabs: ["tab"],
  handoffs: [] as Card["handoffs"],
  currentOrigin: "https://example.com/account?private=yes",
  live: true,
} as Card;
const approval: Approval = {
  id: "request",
  tabId: "tab",
  generation: 0,
  status: "pending",
  expiresAt: 60000,
  review: {
    taskId: task.id,
    agentId: "helper",
    operation: "submit",
    grantableOrigin: null,
    destination: "https://example.com/checkout?token=secret",
    actionLabel: "Confirm private booking",
    details: '["Name: Ada Lovelace","private page text"]',
  },
};
const failed = { ...task, state: "failed", live: false } as const;
const done = { ...failed, state: "completed", result: "private page text" } as const;
function setup() {
  const shown: Notice[] = [];
  const timers: (() => void)[] = [];
  const prefs = { mode: "needed" as Mode, visible: "", now: 0 };
  const update = notifications({
    mode: () => prefs.mode,
    watching: (id) => id === prefs.visible,
    show: (n) => shown.push(n),
    now: () => prefs.now,
    schedule: (flush, ms) => {
      expect(ms).toBe(5000);
      timers.push(flush);
    },
  });
  function read(cards: Card[], approvals: Approval[] = []) {
    return update({ cards, approvals, agents: [{ id: "helper", name: "Scout" }] } as Centre);
  }
  function check(body?: string, title = "Book seats") {
    for (const run of timers.splice(0)) run();
    expect(shown.splice(0)).toEqual(body ? [{ title, body, taskId: task.id }] : []);
  }
  return { read, prefs, timers, check, shown };
}

test("pending approval uses only host and operation, once per request", () => {
  const { read, check, prefs } = setup();
  read([task], [approval]);
  check("Needs your approval to submit on example.com");
  read([task], [{ ...approval }]);
  check();
  const review = { ...approval.review, destination: "invalid" };
  read([task], [{ ...approval, id: "next", review }]);
  check("Needs your approval to submit");
  read([task], [approval]);
  read([task]);
  check();
  read([task], [approval]);
  read([done]);
  check();
  read([task], [approval]);
  prefs.now = approval.expiresAt;
  check();
});

test("sign-in, routine activity, cancellation, old history, failures and opt-in success", () => {
  const { read, prefs, check } = setup();
  const ask = (reason: string) => ({
    ...task,
    handoffs: [{ at: 3, agent: false, text: "", request: { tabId: "tab", reason } }],
  });
  const stopped: Card = { ...task, state: "cancelled" };
  for (const card of [failed, task, ask("Check booking"), stopped, done]) {
    read([card]);
    check();
  }
  read([ask("Please sign in with my private account")]);
  check("Needs you to sign in to example.com");
  read([{ ...task, state: "waiting_auth", objective: "" }]);
  check("Needs you to sign in to example.com", "Scout");
  read([{ ...ask("Log in"), tabs: ["tab", "other"] }]);
  check("Needs you to sign in");
  read([failed]);
  check("Task failed");
  read([{ ...failed, state: "outcome_unknown" }]);
  check("Stopped: the outcome is unknown. Check before retrying.");
  prefs.mode = "everything";
  read([done]);
  check("Finished");
});

test("off and visible tasks stay quiet at arrival and delivery without replay", () => {
  for (const change of [{ mode: "off" }, { visible: task.id }]) {
    const { read, prefs, check } = setup();
    Object.assign(prefs, change);
    read([task], [approval]);
    Object.assign(prefs, { mode: "needed", visible: "" });
    check();
    read([task], [approval]);
    check();
    read([failed]);
    Object.assign(prefs, change);
    check();
  }
});

test("one five-second batch opens Agents, the next single alert opens its task", () => {
  const { read, prefs, timers, shown, check } = setup();
  prefs.visible = "other";
  read([]);
  expect(timers).toHaveLength(0);
  read([failed]);
  read([failed, { ...failed, id: "b", agent: { id: "second" } }]);
  expect(timers).toHaveLength(1);
  expect(shown).toEqual([]);
  timers.shift()?.();
  expect(shown.pop()).toEqual({
    title: "2 agents need you",
    body: "Open Agents to review",
    taskId: null,
  });
  prefs.mode = "everything";
  read([done, { ...done, id: "b", agent: { id: "second" } }]);
  timers.shift()?.();
  expect(shown.pop()?.title).toBe("2 agent updates");
  read([failed, { ...failed, id: "b" }]);
  timers.shift()?.();
  expect(shown.pop()?.title).toBe("2 agent updates");
  read([task], [approval]);
  check("Needs your approval to submit on example.com");
});

test("inbox records individual, deduplicated updates even when off or watching", () => {
  const { read, prefs, check } = setup();
  prefs.mode = "off";
  expect(read([done])).toEqual([]);
  const first = read([task], [approval]);
  expect(first).toEqual([
    {
      id: expect.any(String),
      taskId: task.id,
      title: "Book seats",
      at: 0,
      read: false,
      site: "example.com",
      kind: "approval",
      body: "Needs your approval to submit on example.com",
    },
  ]);
  expect(read([task], [approval])).toEqual([]);
  prefs.visible = task.id;
  prefs.mode = "everything";
  prefs.now = 42;
  expect(read([{ ...task, state: "waiting_auth" }])[0]).toMatchObject({
    kind: "sign_in",
    body: "Needs you to sign in to example.com",
    at: 42,
  });
  const ambiguous = { ...task, tabs: ["one", "two"] };
  expect(read([{ ...ambiguous, state: "waiting_auth" }])).toEqual([]);
  read([task]);
  expect(read([{ ...ambiguous, state: "waiting_auth" }])[0]?.site).toBeNull();
  read([task]);
  const ended = { ...failed, tabs: [], currentOrigin: null };
  expect(read([ended])[0]).toMatchObject({ kind: "failed", site: "example.com" });
  read([ambiguous]);
  expect(read([{ ...ended, state: "outcome_unknown" }])[0]).toMatchObject({
    kind: "outcome_unknown",
    site: null,
  });
  expect(read([done])[0]).toMatchObject({ kind: "completed", body: "Finished" });
  check();
});

test("inbox keeps the newest 200, persists read state and removes only dismissed entries", () => {
  const values = new Map<string, string>();
  const store = {
    get: (key: string) => JSON.parse(values.get(key) ?? "null"),
    set: (key: string, value: unknown) => values.set(key, JSON.stringify(value)),
  };
  const inbox = createInbox(store);
  const { read } = setup();
  inbox.record(read([]));
  expect(values.size).toBe(0);
  const tasks = Array.from({ length: 200 }, (_, i) => ({ ...done, id: String(i), lastAt: i }));
  inbox.record(read(tasks));
  expect(inbox.entries.at(-1)?.taskId).toBe("0");
  inbox.record(read([{ ...failed, lastAt: 201 }]));
  expect(inbox.unread).toBe(200);
  expect(inbox.entries.at(-1)?.taskId).toBe("1");
  const newest = inbox.entries[0];
  if (!newest) throw Error("Missing entry");
  expect(newest.taskId).toBe(task.id);
  inbox.edit(["inbox", "read", newest.id]);
  const restored = createInbox(store);
  expect(restored.unread).toBe(199);
  expect(restored.entries[0]).toEqual({ ...newest, read: true });
  restored.edit(["inbox", "dismiss", newest.id]);
  expect(restored.entries).toEqual(inbox.entries.slice(1));
  restored.edit(["inbox", "readAll"]);
  expect(restored.unread).toBe(0);
  expect(restored.entries).toHaveLength(199);
  restored.edit(["inbox", "clear"]);
  expect(createInbox(store).entries).toEqual([]);
});

test("inbox commands require an entry ID only for individual actions", () => {
  for (const command of ["read", "dismiss"]) {
    expect(action.safeParse(["inbox", command, crypto.randomUUID()]).success).toBeTrue();
    expect(action.safeParse(["inbox", command]).success).toBeFalse();
    expect(action.safeParse(["inbox", command, "bad"]).success).toBeFalse();
  }
  for (const command of ["readAll", "clear"]) {
    expect(action.safeParse(["inbox", command]).success).toBeTrue();
    expect(action.safeParse(["inbox", command, crypto.randomUUID()]).success).toBeFalse();
  }
});
