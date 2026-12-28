import { expect, test } from "bun:test";
import type { Approval, Card, Centre } from "./agent-model";
import { type Mode, type Notice, notifications } from "./notify";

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
    update({ cards, approvals, agents: [{ id: "helper", name: "Scout" }] } as Centre);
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
