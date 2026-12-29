import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Review, Tab, Task, TaskEvent } from "@browzer/protocol";
import { type Identity, openStore, type Store, type StoredGrant } from ".";

const dirs: string[] = [];
const stores = new Set<Store>();
function file() {
  const dir = mkdtempSync(join(tmpdir(), "browzer-storage-"));
  dirs.push(dir);
  return join(dir, "agents.sqlite");
}
function open(path = ":memory:") {
  const db = openStore(path);
  stores.add(db);
  return db;
}
function close(db: Store) {
  db.close();
  stores.delete(db);
}
afterEach(() => {
  for (const db of stores) close(db);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const agent = { id: "writer" };
const task: Task = { id: "order", agent, state: "running" };
const identity: Identity = {
  id: "work",
  name: "Office",
  colour: "#335577",
  profileDir: "/profiles/work",
  allowedSites: ["https://shop.example"],
  allowedAgents: [agent.id],
  lastUsed: null,
  provisional: false,
};
const session = { id: "checkout", task };
const tab: Tab = {
  id: "cart",
  sessionId: session.id,
  ownership: { controller: agent, observers: [], generation: 0 },
};
const review: Review = {
  taskId: task.id,
  agentId: agent.id,
  request: { tabId: tab.id, generation: 0, action: { kind: "click", ref: "buy" } },
  operation: "purchase",
  destination: "https://shop.example/cart",
  details: "Tea, $12",
};
const action = { id: "pay", taskId: task.id, request: review.request, consequential: true };
const unknown = { code: "outcome_unknown", message: "Lost payment response" } as const;
function seed(db: Store) {
  db.agents.create(agent);
  db.tasks.create(task);
  db.identities.create(identity);
  db.sessions.create(session, identity.id);
  db.tabs.create(tab);
}

test("agent usage clips running time and counts dispatches, tabs, requests and terminal transitions", () => {
  const db = open();
  const week = new Date(2026, 2, 6).getTime();
  const today = new Date(2026, 2, 12).getTime();
  const now = today + 9000;
  const reader = { id: "reader" };
  for (const a of [agent, reader]) db.agents.create(a, "Assistant");
  expect(db.agents.usage(7, now)).toEqual([]);
  function history(id: string, start: number, owner = agent, human = false) {
    db.tasks.create({ ...task, agent: owner, id }, human);
    function record(
      at: number,
      state: Task["state"],
      operation?: string,
      outcome?: TaskEvent["outcome"],
    ) {
      const event: TaskEvent = { taskId: id, at, type: "state", state, operation, outcome };
      db.events.append(event);
    }
    record(start, "running");
    return record;
  }
  history("old", week - 2)(week - 1, "failed");
  history("instant", week)(week, "completed");
  const first = history("first", week - 100);
  first(week - 1, "running", "tab_create");
  first(week, "running", "tab_create");
  first(week + 100, "failed");
  first(week + 101, "failed", "action_run", "action_failed");
  history("yesterday", today - 11)(today - 1, "completed");
  history("midnight", today - 10)(today, "completed");
  history("sign-in", today, reader, true)(today + 1, "running", "tab_create");
  history("still-running", week - 1, reader);
  const order = history("checkout", today - 500);
  order(today - 1, "running", "action_run");
  order(today, "running", "action_run", "approval_required");
  order(today, "waiting_approval", "approval_request");
  order(today + 500, "waiting_approval", "approval_approved");
  order(today + 500, "running", "action_run");
  order(today + 600, "running", "action_run", "outcome_unknown");
  order(today + 600, "outcome_unknown");
  order(today + 800, "outcome_unknown", "restart");
  const live = history("live", today);
  live(today, "running", "tab_create");
  live(today + 1000, "paused");
  live(today + 3000, "running");
  live(now, "running", "action_run");
  live(now + 1, "failed");
  const a = {
    agentId: agent.id,
    tasks: 2,
    actions: 2,
    pages: 1,
    runningMs: 7100,
    approvals: 1,
    failed: 0,
    unknown: 1,
  };
  const b = {
    agentId: reader.id,
    tasks: 1,
    actions: 0,
    pages: 0,
    runningMs: 9000,
    approvals: 0,
    failed: 0,
    unknown: 0,
  };
  expect(db.agents.usage(1, now)).toEqual([a, b]);
  expect(db.agents.usage(7, now)).toEqual([
    { ...a, tasks: 6, actions: 3, pages: 2, runningMs: 7720, failed: 1 },
    { ...b, runningMs: now - week },
  ]);
  expect(db.agents.usage(1, now + 1)[0]).toMatchObject({ failed: 1, runningMs: 7101 });
});

test("agent usage excludes downtime and repeated recovery records", () => {
  const db = open();
  seed(db);
  const now = new Date(2026, 2, 12, 12).getTime();
  const before = now - 86400000;
  for (const at of [before, now]) {
    const event: TaskEvent = {
      taskId: task.id,
      type: "state",
      at,
      state: "outcome_unknown",
      operation: "restart",
    };
    db.events.append(event);
  }
  db.events.append({ taskId: task.id, type: "state", at: before - 100, state: "running" });
  expect(db.agents.usage(1, now)).toEqual([]);
  expect(db.agents.usage(7, now)[0]).toMatchObject({ tasks: 1, runningMs: 0, unknown: 1 });
});

test("empty file migrates to WAL, enforces foreign keys and reopens with current ownership", () => {
  const path = file();
  writeFileSync(path, "");
  const db = open(path);
  expect(() => db.tasks.create(task)).toThrow(/FOREIGN KEY/);
  seed(db);
  const ownership = { controller: "human", observers: [agent], generation: 1 } as const;
  expect(db.tabs.update(tab.id, ownership)).toBe(true);
  expect(db.tabs.update(tab.id, tab.ownership)).toBe(false);
  expect(db.identities.update({ ...identity, profileDir: "/profiles/other" })).toBe(false);
  expect(db.identities.update({ ...identity, lastUsed: 400 })).toBe(true);
  db.tasks.update(task.id, "human_controlled");
  db.settings.create("retentionDays", "14");
  db.settings.update("retentionDays", "30");
  close(db);
  {
    using inspect = new Database(path);
    expect(inspect.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(inspect.query("PRAGMA user_version").get()).toEqual({ user_version: 5 });
  }
  const next = open(path);
  expect(next.identities.get(identity.id)).toEqual({ ...identity, lastUsed: 400 });
  expect(next.tabs.list()).toEqual([{ ...tab, ownership }]);
  expect(next.sessions.get(session.id)?.task.state).toBe("human_controlled");
  expect(next.settings.get("retentionDays")?.value).toBe("30");
  expect(() => next.tasks.create({ ...task, id: "orphan", agent: { id: "missing" } })).toThrow(
    /FOREIGN KEY/,
  );
});

test("legacy profiles stay saved and old tasks keep their original classification", () => {
  const path = file();
  const db = open(path);
  seed(db);
  close(db);
  {
    using old = new Database(path);
    old.run(
      "ALTER TABLE identities DROP COLUMN provisional; ALTER TABLE tasks DROP COLUMN humanSignIn; ALTER TABLE tasks DROP COLUMN objective; ALTER TABLE tasks DROP COLUMN result; DROP INDEX verification_pending; ALTER TABLE actions DROP COLUMN verification; PRAGMA user_version=1",
    );
  }
  const next = open(path);
  expect(next.identities.get(identity.id)).toEqual(identity);
  expect(next.tasks.get(task.id)).toEqual({ ...task, humanSignIn: false });
});

test("a future database is refused before changing its schema, data or journal mode", () => {
  const path = file();
  {
    using future = new Database(path);
    future.run(
      "PRAGMA journal_mode=DELETE; PRAGMA user_version=99; CREATE TABLE future(x); INSERT INTO future VALUES(42)",
    );
  }
  expect(() => open(path)).toThrow(/version 99 is newer/);
  using check = new Database(path);
  expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: 99 });
  expect(check.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
  expect(check.query("SELECT name FROM sqlite_master").all()).toEqual([{ name: "future" }]);
  expect(check.query("SELECT * FROM future").get()).toEqual({ x: 42 });
});

test("restart cancels interrupted sign-ins without reclassifying ordinary human takeovers", () => {
  const db = open();
  db.agents.create(agent, "Browzer desktop");
  const human = { ...task, state: "human_controlled" as const };
  db.tasks.create(human);
  db.tasks.create({ ...human, id: "signin" }, true);
  db.recoverAfterRestart();
  expect(db.tasks.get("signin")).toMatchObject({ state: "cancelled", humanSignIn: true });
  expect(db.events.list("signin")).toMatchObject([{ state: "cancelled" }]);
  expect(db.tasks.get(task.id)).toMatchObject({ state: "human_controlled", humanSignIn: false });
});

test("only non-consequential dispatches can continue during approval and restart safely", () => {
  const db = open();
  db.agents.create(agent);
  for (const state of [
    "created",
    "queued",
    "running",
    "waiting_website",
    "waiting_approval",
    "waiting_auth",
    "human_controlled",
    "paused",
    "recovering",
    "completed",
    "failed",
    "cancelled",
    "outcome_unknown",
  ] as const) {
    db.tasks.create({ ...task, id: state, state });
    db.actions.create({ ...action, id: state, taskId: state });
    expect(db.actions.dispatch(state)).toBe(state === "running");
    const id = `read-${state}`;
    db.actions.create({
      id,
      taskId: state,
      consequential: false,
      request: { tabId: "receipt", generation: 0, action: { kind: "snapshot" } },
    });
    expect(db.actions.dispatch(id)).toBe(state === "running" || state === "waiting_approval");
  }
  db.recoverAfterRestart();
  expect(db.tasks.get("waiting_approval")?.state).toBe("recovering");
  expect(db.verifications.list()).toEqual([]);
  expect(db.tasks.delete("waiting_approval")).toBe(true);
});

test("restart separates unknown sends from safe recovery and leaves finished work intact", () => {
  const path = file();
  const db = open(path);
  seed(db);
  db.connections.create({ id: "client", agent });
  for (const state of [
    "running",
    "waiting_auth",
    "waiting_website",
    "waiting_approval",
    "paused",
    "queued",
  ] as const)
    db.tasks.create({ ...task, id: state, state });
  db.actions.create(action);
  expect(db.actions.recordOutcome(action.id, "completed")).toBe(false);
  expect(db.actions.dispatch(action.id, 10)).toBe(true);
  expect(db.actions.dispatch(action.id, 11)).toBe(false);
  db.actions.create({ ...action, id: "planned", taskId: "running" });
  db.actions.create({
    ...action,
    id: "read",
    taskId: "running",
    consequential: false,
    request: { ...action.request, action: { kind: "snapshot" } },
  });
  db.actions.dispatch("read", 12);
  db.tasks.create({ ...task, id: "done" });
  db.actions.create({ ...action, id: "paid", taskId: "done" });
  db.actions.dispatch("paid", 13);
  expect(db.actions.recordOutcome("paid", "completed")).toBe(true);
  expect(db.actions.recordOutcome("paid", { code: "closed", message: "Too late" })).toBe(false);
  db.tasks.update("done", "completed");
  close(db);

  const next = open(path);
  expect(next.connections.get("client")?.closed).toBe(false);
  expect(next.sessions.get(session.id)?.held).toBe(true);
  next.recoverAfterRestart();
  next.recoverAfterRestart();
  expect(next.connections.get("client")?.closed).toBe(true);
  expect(next.sessions.get(session.id)?.held).toBe(false);
  next.sessions.create({ id: "new", task }, identity.id);
  for (const id of ["running", "waiting_auth", "waiting_website", "waiting_approval"])
    expect(next.tasks.get(id)?.state).toBe("recovering");
  for (const id of ["paused", "queued"] as const) expect(next.tasks.get(id)?.state).toBe(id);
  expect(next.tasks.get(task.id)?.state).toBe("outcome_unknown");
  expect(next.tasks.update(task.id, "running")).toBe(false);
  expect(next.actions.dispatch("planned")).toBe(false);
  expect(next.actions.get(action.id)).toEqual({ ...action, dispatchedAt: 10, outcome: null });
  expect(next.tasks.get("done")?.state).toBe("completed");
  expect(next.actions.get("paid")?.outcome).toBe("completed");
});

test("restart recovers interrupted dispatches beyond the owner display limit", () => {
  const path = file();
  const db = open(path);
  seed(db);
  for (let i = 0; i <= 100; i++) {
    const id = crypto.randomUUID();
    db.actions.create({ ...action, id });
    db.actions.dispatch(id);
    db.verifications.stage(id, {
      site: `https://shop${i}.test`,
      operation: "purchase",
      description: "Buy tea",
    });
    expect(db.verifications.resolve({ id, resolution: "dismiss" })).toBeUndefined();
  }
  expect(db.verifications.list()).toEqual([]);
  close(db);
  const next = open(path);
  next.recoverAfterRestart();
  expect(next.verifications.list()).toHaveLength(100);
  for (let i = 0; i <= 100; i++)
    expect(next.verifications.blocks(`https://shop${i}.test`, "purchase")).toBeTrue();
  expect(next.verifications.blocks("https://shop0.test", "send")).toBeFalse();
});

test("restart blocks a recorded unknown payment even if another action finished", () => {
  const path = file();
  const db = open(path);
  seed(db);
  db.actions.create(action);
  db.actions.dispatch(action.id);
  expect(db.actions.recordOutcome(action.id, unknown)).toBe(true);
  db.actions.create({ ...action, id: "receipt" });
  db.actions.dispatch("receipt");
  db.actions.recordOutcome("receipt", "completed");
  close(db);

  const next = open(path);
  next.recoverAfterRestart();
  expect(next.tasks.get(task.id)?.state).toBe("outcome_unknown");
  expect(next.tasks.update(task.id, "running")).toBe(false);
});

for (const terminal of ["completed", "failed", "cancelled"] as const) {
  test(`task updates allow pause and resume but cannot restart ${terminal} work`, () => {
    const db = open();
    seed(db);
    expect(db.tasks.update(task.id, "paused")).toBe(true);
    expect(db.tasks.update(task.id, "running")).toBe(true);
    expect(db.tasks.update(task.id, terminal)).toBe(true);
    expect(db.tasks.update(task.id, "running")).toBe(false);
    expect(db.tasks.get(task.id)?.state).toBe(terminal);
  });
}

test("task updates cannot skip the queue or complete a pending approval", () => {
  const db = open();
  seed(db);
  db.tasks.create({ ...task, id: "new", state: "created" });
  expect(db.tasks.update("new", "running")).toBe(false);
  expect(db.tasks.update("new", "queued")).toBe(true);
  expect(db.tasks.update(task.id, "waiting_approval")).toBe(true);
  expect(db.tasks.update(task.id, "completed")).toBe(false);
});

for (const recorded of [false, true]) {
  test(`unresolved payment prevents deletion (unknown recorded: ${recorded})`, () => {
    const db = open();
    seed(db);
    db.actions.create(action);
    db.actions.dispatch(action.id);
    if (recorded) {
      expect(db.actions.recordOutcome(action.id, unknown)).toBe(true);
      expect(db.actions.recordOutcome(action.id, unknown)).toBe(false);
    }
    expect(() => db.tasks.delete(task.id)).toThrow(/unresolved consequential action/i);
    expect(db.actions.get(action.id)?.outcome).toEqual(recorded ? unknown : null);
    expect(db.actions.recordOutcome(action.id, "completed")).toBe(true);
    expect(db.tasks.delete(task.id)).toBe(true);
    expect(db.actions.get(action.id)).toBeNull();
    expect(db.tasks.delete(task.id)).toBe(false);
  });
}

test("an unresolved snapshot and a denied purchase still allow recovery and deletion", () => {
  const db = open();
  seed(db);
  db.actions.create({
    ...action,
    id: "view",
    consequential: false,
    request: { ...action.request, action: { kind: "snapshot" } },
  });
  db.actions.dispatch("view");
  expect(db.actions.recordOutcome("view", unknown)).toBe(true);
  expect(db.actions.recordOutcome("view", "completed")).toBe(false);
  db.actions.create(action);
  db.actions.dispatch(action.id);
  db.actions.recordOutcome(action.id, { code: "denied", message: "Payment declined" });
  expect(db.actions.recordOutcome(action.id, "completed")).toBe(false);
  db.recoverAfterRestart();
  expect(db.tasks.get(task.id)?.state).toBe("recovering");
  expect(db.tasks.delete(task.id)).toBe(true);
});

test("closing one tab preserves its session and sibling", () => {
  const db = open();
  seed(db);
  const other = { ...tab, id: "details" };
  db.tabs.create(other);
  expect(db.tabs.delete(tab.id)).toBe(true);
  expect(db.tabs.delete(tab.id)).toBe(false);
  expect(db.tabs.list()).toEqual([other]);
  expect(db.sessions.get(session.id)?.held).toBe(true);
});

test("a failed unlock rolls back recovery of tasks and connections", () => {
  const path = file();
  const db = open(path);
  seed(db);
  db.connections.create({ id: "client", agent });
  const idle = { id: "idle" };
  db.agents.create(idle);
  db.connections.create({ id: "closed", agent: idle });
  db.connections.close("closed");
  db.grants.create({
    id: "expired",
    agentId: idle.id,
    operation: "identity",
    resources: [identity.id],
    expiresAt: 0,
    reusable: false,
  });
  using inspect = new Database(path);
  inspect.run(`CREATE TRIGGER fail_unlock BEFORE UPDATE ON sessions
    BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
  expect(() => db.recoverAfterRestart()).toThrow(/interrupted/);
  expect(db.tasks.get(task.id)?.state).toBe("running");
  expect(db.connections.get("client")?.closed).toBe(false);
  expect(db.connections.get("closed")?.closed).toBeTrue();
  expect(db.grants.get("expired")?.agentId).toBe(idle.id);
  expect(db.agents.get(idle.id)?.id).toBe(idle.id);
  expect(db.sessions.get(session.id)?.held).toBe(true);
  inspect.run("DROP TRIGGER fail_unlock");
  db.recoverAfterRestart();
  expect(db.tasks.get(task.id)?.state).toBe("recovering");
  expect(db.agents.get(idle.id)).toBeNull();
});

test("error messages survive serialization of Error-based failures", () => {
  const db = open();
  seed(db);
  const error = Object.assign(new Error("Tab transferred"), { code: "stale" as const });
  const failure = { code: error.code, message: error.message };
  db.events.append({ type: "error", taskId: task.id, at: 50, error });
  db.actions.create(action);
  db.actions.dispatch(action.id);
  db.actions.recordOutcome(action.id, error);
  expect(db.events.list(task.id)).toEqual([
    { type: "error", taskId: task.id, at: 50, error: failure },
  ]);
  expect(db.actions.get(action.id)?.outcome).toEqual(failure);
});

test("profile holds exclude other sessions across connections and can be reused", () => {
  const path = file();
  const db = open(path);
  seed(db);
  const other = open(path);
  expect(() =>
    other.identities.create({ ...identity, id: "alias", profileDir: "/profiles/tmp/../work/" }),
  ).toThrow(/UNIQUE/);
  const acquire = () => other.sessions.create({ id: "second", task }, identity.id);
  expect(acquire).toThrow(/UNIQUE/);
  expect(other.sessions.get("second")).toBeNull();
  other.sessions.create({ id: "private", task });
  expect(() => other.sessions.hold("private")).toThrow(/CHECK/);
  db.sessions.release(session.id);
  expect(acquire()).toBe(true);
  expect(() => db.sessions.hold(session.id)).toThrow(/UNIQUE/);
  other.sessions.release("second");
  expect(db.sessions.hold(session.id)).toBe(true);
});

test("grant lookup matches exact agent, operation, resource and strict expiry", () => {
  const db = open();
  db.agents.create(agent);
  const g: StoredGrant = {
    id: "receipt",
    agentId: agent.id,
    operation: "upload",
    resources: ["tax.pdf", "receipt.pdf"],
    reusable: false,
    expiresAt: 100,
  };
  db.grants.create(g);
  db.grants.create({ ...g, id: "expired", expiresAt: 99 });
  expect(db.grants.lookup(agent.id, "upload", "receipt.pdf", 99)).toEqual([g]);
  expect(db.grants.lookup(agent.id, "upload", "receipt.pdf", 100)).toEqual([]);
  expect(db.grants.lookup(agent.id, "identity", "receipt.pdf", 99)).toEqual([]);
  expect(db.grants.lookup("other", "upload", "receipt.pdf", 99)).toEqual([]);
  expect(db.grants.lookup(agent.id, "upload", "receipt", 99)).toEqual([]);
  expect(db.grants.update({ ...g, operation: "identity" })).toBe(false);
  expect(db.grants.update({ ...g, reusable: true })).toBe(true);
  expect(db.grants.get(g.id)?.reusable).toBe(true);
});

test("pending approvals preserve the exact review and exclude decided or expired rows", () => {
  const db = open();
  seed(db);
  const entry = { id: "confirm", review, expiresAt: 100 };
  db.approvals.create(entry);
  expect(db.approvals.pending(99)).toEqual([{ ...entry, status: "pending" }]);
  expect(db.approvals.pending(100)).toEqual([]);
  db.approvals.update(entry.id, "approved");
  expect(db.approvals.pending(99)).toEqual([]);
  expect(db.approvals.get(entry.id)?.review).toEqual(review);
});

test("identity deletes its sessions and tabs, task deletes all task rows", () => {
  const db = open();
  seed(db);
  db.sessions.create({ id: "private", task });
  db.tabs.create({ ...tab, id: "other", sessionId: "private" });
  db.approvals.create({ id: "confirm", review, expiresAt: 100 });
  db.actions.create(action);
  db.events.append({ type: "approval", taskId: task.id, at: 50, review });
  db.artifacts.create({ id: "capture", taskId: task.id, at: 50, path: "/captures/cart.png" });
  const grant = {
    id: "profile",
    agentId: agent.id,
    operation: "identity" as const,
    resources: [identity.id],
    reusable: true,
    expiresAt: 100,
  };
  db.grants.create(grant);
  db.grants.create({ ...grant, id: "multiple", resources: [identity.id, "personal"] });
  db.identities.delete(identity.id);
  expect(db.grants.get(grant.id)).toBeNull();
  expect(db.grants.get("multiple")?.resources).toEqual(["personal"]);
  expect(db.sessions.get(session.id)).toBeNull();
  expect(db.tabs.get(tab.id)).toBeNull();
  expect(db.tabs.get("other")?.ownership).toEqual(tab.ownership);
  expect(db.tasks.get(task.id)).toEqual({ ...task, humanSignIn: false });
  db.tasks.delete(task.id);
  expect(db.sessions.list()).toEqual([]);
  expect(db.tabs.list()).toEqual([]);
  expect(db.approvals.list()).toEqual([]);
  expect(db.actions.list()).toEqual([]);
  expect(db.events.list(task.id)).toEqual([]);
  expect(db.artifacts.list()).toEqual([]);
  expect(db.agents.get(agent.id)?.id).toBe(agent.id);
});

test("restart retains finished tasks at the cutoff or without a known age", () => {
  const db = open();
  seed(db);
  db.tasks.update(task.id, "completed");
  db.tasks.create({ ...task, id: "undated", state: "completed" });
  db.events.append({ type: "state", taskId: task.id, at: 100, state: "completed" });
  const cutoff = 100 + 30 * 86400000;
  db.recoverAfterRestart(cutoff);
  expect(db.tasks.get(task.id)?.state).toBe("completed");
  db.recoverAfterRestart(cutoff + 1);
  expect(db.tasks.get(task.id)).toBeNull();
  expect(db.tasks.get("undated")?.state).toBe("completed");
});

test("retention deletes only older events and paths, and events filter by task and time", () => {
  const db = open();
  seed(db);
  db.tasks.create({ ...task, id: "other" });
  for (const at of [95, 89, 90]) {
    db.events.append({ type: "state", taskId: task.id, state: "running", at });
    db.artifacts.create({ id: String(at), taskId: task.id, at, path: `/captures/${at}.png` });
  }
  db.events.append({ type: "state", taskId: "other", state: "running", at: 92 });
  expect(() =>
    db.artifacts.create({ id: "alias", taskId: task.id, at: 95, path: "/captures/89.png" }),
  ).toThrow(/UNIQUE/);
  expect(db.events.list(task.id, 90, 95).map((e) => e.at)).toEqual([90]);
  expect(() => db.prune(-1, 100)).toThrow(RangeError);
  expect(db.prune(10, 100)).toEqual(["/captures/89.png"]);
  expect(db.prune(10, 100)).toEqual([]);
  expect(db.events.list(task.id).map((e) => e.at)).toEqual([90, 95]);
  expect(
    db.artifacts
      .list()
      .map((a) => a.at)
      .sort(),
  ).toEqual([90, 95]);
});

test("restart sweeps only unreferenced registrations, after task and grant expiry", () => {
  const path = file();
  const db = open(path);
  const now = Date.now();
  const kept = ["task", "controller", "observer", "allowed", "review", "grant", "open"];
  const gone = ["idle", "old", "expired", "revoked", "consumed"];
  for (const id of [...kept, ...gone]) {
    db.agents.create({ id }, "Saved task");
    for (const connection of [id, `${id}-resume`]) {
      db.connections.create({ id: connection, agent: { id } });
      if (connection !== "open") db.connections.close(connection);
    }
  }
  db.tasks.create({ ...task, agent: { id: "task" }, state: "completed" });
  db.events.append({ taskId: task.id, type: "state", state: "completed", at: now });
  db.tasks.create({ ...task, id: "old", agent: { id: "old" }, state: "completed" });
  db.events.append({ taskId: "old", type: "state", state: "completed", at: now - 31 * 86400000 });
  db.sessions.create(session);
  db.tabs.create({
    ...tab,
    ownership: { controller: { id: "controller" }, observers: [{ id: "observer" }], generation: 2 },
  });
  db.tabs.create({ ...tab, id: "human", ownership: { ...tab.ownership, controller: "human" } });
  db.identities.create({ ...identity, allowedAgents: ["allowed"] });
  db.approvals.create({ id: "approval", review: { ...review, agentId: "review" }, expiresAt: now });
  db.approvals.update("approval", "denied");
  for (const [id, expiresAt] of Object.entries({
    grant: now + 1,
    expired: now,
    revoked: 0,
    consumed: 0,
  }))
    db.grants.create({
      id,
      agentId: id,
      operation: "identity",
      resources: [identity.id],
      reusable: id !== "consumed",
      expiresAt,
    });

  db.recoverAfterRestart(now);
  expect(db.grants.list().map((g) => g.id)).toEqual(["grant"]);
  expect(db.tasks.get("old")).toBeNull();
  for (const id of kept) {
    expect(db.agents.get(id)?.id).toBe(id);
    expect(db.connections.get(id)?.closed).toBeTrue();
    expect(db.connections.get(`${id}-resume`)?.closed).toBeTrue();
  }
  for (const id of gone) {
    expect(db.agents.get(id)).toBeNull();
    expect(db.connections.get(id)).toBeNull();
    expect(db.connections.get(`${id}-resume`)).toBeNull();
  }
  expect(db.identities.get(identity.id)?.allowedAgents).toEqual(["allowed"]);
  using inspect = new Database(path);
  expect(inspect.query("PRAGMA foreign_key_check").all()).toEqual([]);
  db.recoverAfterRestart(now + 1);
  expect(db.agents.get("open")).toBeNull();
  expect(db.agents.get("grant")).toBeNull();
  expect(inspect.query("PRAGMA foreign_key_check").all()).toEqual([]);
});
