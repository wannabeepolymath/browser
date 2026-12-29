import { expect, test } from "bun:test";
import type { Permission, Review, TaskState } from "@browzer/protocol";
import { Approvals, Control, Grants, policy, Scheduler, Slots, transition } from ".";

const a = { id: "writer" },
  b = { id: "reader" };
test("independent tabs, read-only observers, immediate takeover and fresh handback", () => {
  const tab = new Control(a),
    other = new Control(b);
  tab.check(a, 0, "browse");
  other.check(b, 0, "browse");
  for (const mode of ["read", "browse"] as const) expect(() => tab.check(b, 0, mode)).toThrow();
  const gen = tab.transfer(a, [b]);
  tab.observed(b, gen);
  expect(() => tab.check(b, gen, "browse")).toThrow();
  expect(() => tab.check(a, gen, "browse")).toThrow();
  tab.observed(a, gen);
  tab.check(a, gen, "browse");
  const human = tab.transfer("human");
  expect(() => tab.check(a, gen, "browse")).toThrow();
  expect(() => tab.check(a, human, "read")).toThrow();
  const back = tab.transfer(b);
  expect(() => tab.check(b, back, "browse")).toThrow();
  tab.observed(b, back);
  tab.check(b, back, "browse");
  expect(() => tab.check(a, back, "browse")).toThrow();
});

test("only explicitly classified operations are available", () => {
  const groups: Record<string, Permission[]> = {
    allow: ["browse", "read", "download", "clipboard"],
    deny: ["read_human", "read_other", "history", "camera", "microphone"],
    grant: ["identity", "upload"],
    approve: ["send", "submit", "purchase", "delete"],
    human: ["security_settings", "install_extension", "grant_permission"],
  };
  for (const [decision, ops] of Object.entries(groups))
    for (const op of ops) {
      expect(policy(op, true)).toBe(decision);
      expect(policy(op, false)).toBe(decision === "human" ? "human" : "deny");
    }
});

test("grants bind agent, operation, resources, expiry and reuse", () => {
  const grants = new Grants();
  const grant = {
    agentId: a.id,
    operation: "upload" as const,
    resources: ["invoice.pdf"],
    expiresAt: 100,
    reusable: false,
  };
  const use = () => grants.use(a, "upload", "invoice.pdf", 99);
  expect(use).toThrow();
  grants.add(grant);
  expect(() => grants.use(b, "upload", "invoice.pdf", 99)).toThrow();
  expect(() => grants.use(a, "identity", "invoice.pdf", 99)).toThrow();
  expect(() => grants.use(a, "upload", "diary.txt", 99)).toThrow();
  expect(() => grants.use(a, "upload", "invoice.pdf", 100)).toThrow();
  use();
  expect(use).toThrow();
  grants.add({ ...grant, reusable: true });
  use();
  use();
  grants.add({ ...grant, operation: "camera" });
  expect(() => grants.use(a, "camera", "invoice.pdf", 99)).toThrow();
});

const review: Review = {
  agentId: a.id,
  taskId: "t",
  request: { tabId: "tab", generation: 1, action: { kind: "click", ref: "buy" } },
  operation: "purchase",
  destination: "https://shop.example/pay",
  details: "Ada, $10",
};
test("only an exact, unexpired review can be used, once", () => {
  const approvals = new Approvals();
  for (const changed of [
    { details: "Ada, $11" },
    { details: "Bo, $10" },
    { destination: "https://other.example" },
    { agentId: "b" },
    { taskId: "2" },
    { request: { ...review.request, generation: 2 } },
  ]) {
    expect(() => approvals.require(review, 0)).toThrow();
    expect(() => approvals.approve({ ...review, ...changed }, 10)).toThrow();
    approvals.approve(review, 10);
    expect(() => approvals.require({ ...review, ...changed }, 1)).toThrow();
  }
  expect(() => approvals.require(review, 0)).toThrow();
  approvals.approve(review, 10);
  expect(() => approvals.require(review, 10)).toThrow();
  approvals.approve(review, 11);
  approvals.require(review, 10);
  expect(() => approvals.require(review, 10)).toThrow();
  expect(approvals.pending).toEqual(review);
});

test("only legal transitions, with lost outcomes terminal", () => {
  let state: TaskState = "created";
  for (const next of [
    "queued",
    "running",
    "waiting_website",
    "recovering",
    "paused",
    "running",
    "waiting_auth",
    "human_controlled",
    "running",
    "waiting_approval",
    "running",
    "completed",
  ] as const)
    state = transition(state, next);
  expect(state).toBe("completed");
  expect(() => transition("queued", "completed")).toThrow();
  expect(() => transition("waiting_approval", "completed")).toThrow();
  for (const terminal of ["completed", "failed", "cancelled", "outcome_unknown"] as const) {
    expect(transition("running", terminal)).toBe(terminal);
    expect(() => transition(terminal, "running")).toThrow();
    expect(() => transition(terminal, "recovering")).toThrow();
  }
});

for (const capacity of [-1, 0, 0.5, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
  test(`reject capacity ${capacity} before accepting work`, () => {
    expect(() => new Slots(capacity)).toThrow(RangeError);
  });
}

test("full pools stay independent and a repeated release cannot create capacity", () => {
  const scheduler = new Scheduler({ tasks: 1, pages: 20, screenshots: 2 });
  const fill = (slots: Slots, count: number) => {
    const holders = Array.from({ length: count }, () => slots.tryAcquire());
    expect(holders.every(Boolean)).toBe(true);
    expect(slots.tryAcquire()).toBeUndefined();
    return holders;
  };
  const tasks = fill(scheduler.tasks, 1);
  const pages = fill(scheduler.pages, 20);
  const shots = fill(scheduler.screenshots, 2);
  tasks[0]?.();
  const [replacement] = fill(scheduler.tasks, 1);
  tasks[0]?.();
  for (const pool of [scheduler.tasks, scheduler.pages, scheduler.screenshots])
    expect(pool.tryAcquire()).toBeUndefined();
  for (const release of [replacement, ...pages, ...shots]) release?.();
});

test("resizing keeps holders and drains only as many waiters as fit", async () => {
  const slots = new Slots(3);
  const signal = new AbortController().signal;
  const holders = await Promise.all([
    slots.acquire(signal),
    slots.acquire(signal),
    slots.acquire(signal),
  ]);
  const order: string[] = [];
  const wait = async (name: string, human = false) => {
    const release = await slots.acquire(signal, human);
    order.push(name);
    return release;
  };
  const first = wait("first");
  const second = wait("second");
  const human = wait("owner", true);
  expect(() => slots.resize(0)).toThrow(RangeError);
  slots.resize(1);
  holders[0]?.();
  holders[1]?.();
  await Bun.sleep(0);
  expect(order).toEqual([]);
  expect(slots.tryAcquire()).toBeUndefined();
  slots.resize(3);
  await Bun.sleep(0);
  expect(order).toEqual(["owner", "first"]);
  expect(slots.tryAcquire()).toBeUndefined();
  holders[2]?.();
  for (const release of await Promise.all([first, second, human])) release();
  expect(slots.occupied).toBeFalse();
});

test("humans get priority but after three admissions the oldest ordinary waiter goes next", async () => {
  const slots = new Slots(1);
  const { signal } = new AbortController();
  const release = await slots.acquire(signal);
  const order: string[] = [];
  const wait = async (name: string, human = false) => {
    const done = await slots.acquire(signal, human);
    order.push(name);
    done();
  };
  const pending = [
    wait("a"),
    wait("b"),
    ...Array.from({ length: 7 }, (_, i) => wait(`h${i}`, true)),
  ];
  release();
  await Promise.all(pending);
  expect(order).toEqual(["h0", "h1", "h2", "a", "h3", "h4", "h5", "b", "h6"]);
});

test("cancelling the last ordinary waiter leaves the next human eligible", async () => {
  const slots = new Slots(1);
  const { signal } = new AbortController();
  let release = await slots.acquire(signal);
  const abort = new AbortController();
  const waiting = slots.acquire(abort.signal);
  for (let i = 0; i < 3; i++) {
    const human = slots.acquire(signal, true);
    release();
    release = await human;
  }
  const next = slots.acquire(signal, true);
  abort.abort();
  await expect(waiting).rejects.toThrow();
  release();
  expect(slots.tryAcquire()).toBeUndefined();
  (await next)();
});

test("each resource caps independently, prioritizes humans, cancels waiters and drains FIFO", async () => {
  const scheduler = new Scheduler({ tasks: 1, pages: 1, screenshots: 1 });
  for (const slots of [scheduler.tasks, scheduler.pages, scheduler.screenshots]) {
    const { signal } = new AbortController();
    const release = await slots.acquire(signal);
    expect(slots.tryAcquire()).toBeUndefined();
    const order: string[] = [];
    const wait = async (name: string, human = false) => {
      const done = await slots.acquire(signal, human);
      order.push(name);
      done();
    };
    const first = wait("a");
    const abort = new AbortController();
    const cancelled = slots.acquire(abort.signal);
    abort.abort();
    await expect(cancelled).rejects.toThrow();
    const others = [wait("b"), wait("human", true), wait("c")];
    expect(order).toEqual([]);
    release();
    release();
    await Promise.all([first, ...others]);
    expect(order).toEqual(["human", "a", "b", "c"]);
  }
});
