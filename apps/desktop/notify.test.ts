import { expect, test } from "bun:test";
import type { Approval, Card, Centre } from "./agent-model";
import { type Mode, type Notice, notifications } from "./notify";

const task = {
  id: "a", agent: { id: "helper" }, objective: "Book seats", state: "running",
  tabs: ["tab"], handoffs: [], currentOrigin: "https://example.com/account?private=yes",
  live: true, humanSignIn: false, recent: [], start: 1, lastAt: 2, revision: 1, tail: 1,
} satisfies Card;
const approval: Approval = {
  id: "request", status: "pending", expiresAt: 60000,
  review: {
    taskId: task.id, agentId: "helper", operation: "submit", grantableOrigin: null,
    destination: "https://example.com/checkout?token=secret",
    actionLabel: "Confirm private booking", details: '["Name: Ada Lovelace","private page text"]',
  },
};
const approved = "Needs your approval to submit on example.com";
const signIn = "Needs you to sign in to example.com";
const failed = { ...task, state: "failed", live: false } as const;
const done = { ...failed, state: "completed", result: "private page text" } as const;

function setup(initial: Card[] = []) {
  const shown: Notice[] = [];
  const timers: (() => void)[] = [];
  const prefs = { mode: "needed" as Mode, visible: "", now: 0 };
  const update = notifications({
    mode: () => prefs.mode, watching: (id) => id === prefs.visible,
    show: (n) => shown.push(n), now: () => prefs.now,
    schedule: (flush, ms) => { expect(ms).toBe(5000); timers.push(flush); },
  });
  function read(cards: Card[], approvals: Approval[] = []) {
    update({ cards, approvals, agents: [{ id: "helper", name: "Scout" }] } as Centre);
  }
  read(initial);
  const flush = () => { for (const run of timers.splice(0)) run(); return shown.splice(0); };
  return { read, prefs, timers, flush, shown };
}
const single = (body: string, title = task.objective) => [{ title, body, taskId: task.id }];

test("one pending review, safe host and operation only, until a new request", () => {
  const { read, flush } = setup();
  read([task], [approval]);
  expect(flush()).toEqual(single(approved));
  read([task], [{ ...approval }]);
  expect(flush()).toEqual([]);
  read([task], [{ ...approval, id: "next", review: { ...approval.review, destination: "invalid" } }]);
  expect(flush()).toEqual(single("Needs your approval to submit"));
});

test("routine activity, generic handoffs and cancellation stay quiet, sign-in uses only the site", () => {
  const { read, flush } = setup();
  const ask = (reason: string) => ({ ...task, handoffs: [{ at: 3, agent: false, text: "", request: { tabId: "tab", reason } }] });
  for (const card of [task, ask("Review the booking"), { ...task, state: "cancelled" } as const]) {
    read([card]);
    expect(flush()).toEqual([]);
  }
  read([ask("Please sign in with my private account")]);
  expect(flush()).toEqual(single(signIn));
  read([{ ...task, state: "waiting_auth", objective: "" }]);
  expect(flush()).toEqual(single(signIn, "Scout"));
  read([{ ...ask("Log in"), tabs: ["tab", "other"] }]);
  expect(flush()).toEqual(single("Needs you to sign in"));
});

test("old history stays quiet, failures and uncertain outcomes alert by default, success is opt-in", () => {
  const { read, prefs, flush } = setup([failed]);
  expect(flush()).toEqual([]);
  read([task]);
  read([failed]);
  expect(flush()).toEqual(single("Task failed"));
  read([{ ...failed, state: "outcome_unknown" }]);
  expect(flush()).toEqual(single("Stopped: the outcome is unknown. Check before retrying."));
  read([done]);
  expect(flush()).toEqual([]);
  prefs.mode = "everything";
  read([task]);
  read([done]);
  expect(flush()).toEqual(single("Finished"));
});

test("off and visible tasks are suppressed at arrival and delivery, resolved requests drop out", () => {
  for (const when of ["before", "during"]) {
    for (const change of [{ mode: "off" }, { visible: task.id }]) {
      const { read, prefs, flush } = setup();
      if (when === "before") Object.assign(prefs, change);
      read([task], [approval]);
      Object.assign(prefs, when === "during" ? change : { mode: "needed", visible: "" });
      expect(flush()).toEqual([]);
      read([task], [approval]);
      expect(flush()).toEqual([]);
    }
  }
  const { read, prefs, flush } = setup();
  read([task], [approval]);
  read([task]);
  expect(flush()).toEqual([]);
  read([task], [approval]);
  prefs.now = approval.expiresAt;
  expect(flush()).toEqual([]);
});

test("a fixed five-second batch opens Agents, a single alert opens its task", () => {
  const { read, prefs, timers, shown, flush } = setup();
  prefs.visible = "other";
  read([failed]);
  read([failed, { ...failed, id: "b", agent: { id: "second" } }]);
  expect(timers).toHaveLength(1);
  expect(shown).toEqual([]);
  expect(flush()).toEqual([{ title: "2 agents need you", body: "Open Agents to review", taskId: null }]);
  read([task], [approval]);
  expect(flush()).toEqual(single(approved));
});
