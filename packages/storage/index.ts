import { Database, type SQLQueryBindings } from "bun:sqlite";
import { dirname, resolve } from "node:path";
import type {
  ActionRequest,
  Agent,
  Approval,
  Connection,
  Event,
  Failure,
  Grant,
  Input,
  Output,
  Permission,
  Session,
  Tab,
  Task,
  TaskEvent,
  Verification,
} from "@browzer/protocol";
import { Refusal, transition } from "../core";
import { migrate } from "./schema";

const finishedTaskRetentionMs = 30 * 24 * 60 * 60 * 1000;

// NFC preserves distinct compatibility characters while equating composed and decomposed accents.
const profileKey = (name: string) => name.trim().normalize("NFC").toLowerCase();

export type Identity = {
  id: string;
  name: string;
  colour: string;
  profileDir: string;
  allowedSites: readonly string[];
  allowedAgents: readonly string[];
  lastUsed: number | null;
  provisional: boolean;
};
export type StoredSession = Session & { identityId: string | null; held: boolean };
export type StoredGrant = Grant & { id: string };
export type StoredApproval = Approval & {
  id: string;
  status: "pending" | "approved" | "denied" | "consumed";
};
export type RequestedAction = {
  id: string;
  taskId: string;
  request: ActionRequest;
  consequential: boolean;
};
export type StoredAction = RequestedAction & {
  dispatchedAt: number | null;
  outcome: "completed" | Failure | null;
};
export type Artifact = { id: string; taskId: string; at: number; path: string };

type TaskRow = { id: string; agentId: string; state: Task["state"] };
type GrantRow = Omit<StoredGrant, "resources" | "reusable"> & {
  resources: string;
  reusable: number;
};
type ApprovalRow = Omit<StoredApproval, "review"> & { review: string; taskId: string };

// Error.message on core Refusal instances is non-enumerable.
function failure({ code, message }: Failure): Failure {
  return { code, message };
}

function grant({ resources, reusable, ...row }: GrantRow): StoredGrant {
  return { ...row, resources: JSON.parse(resources), reusable: Boolean(reusable) };
}
function approval({ taskId: _, review, ...row }: ApprovalRow): StoredApproval {
  // Startup only needs status and ID. Defer decoding the review and identity allowlist.
  return {
    ...row,
    get review() {
      return JSON.parse(review);
    },
  };
}

export function openStore(path: string, previousDirectory?: string) {
  const db = new Database(path, { create: true, strict: true });
  try {
    migrate(db);
    // Saved agent identities point to absolute paths, even after the service directory moves.
    if (previousDirectory)
      db.run(
        "UPDATE identities SET profileDir=? || '/profiles/' || id WHERE profileDir=? || '/profiles/' || id",
        [dirname(path), previousDirectory],
      );
    return store(db);
  } catch (error) {
    db.close();
    throw error;
  }
}

export type Store = ReturnType<typeof openStore>;

function store(db: Database) {
  function write<Args extends SQLQueryBindings[] = SQLQueryBindings[]>(sql: string) {
    const stmt = db.query(sql);
    return (...values: Args) => stmt.run(...values).changes === 1;
  }
  function read<Row, T>(source: string, decode: (row: Row) => T, key = "id") {
    const one = db.query<Row, string>(`SELECT * FROM ${source} WHERE ${key} = ?`);
    const all = db.query<Row, []>(`SELECT * FROM ${source}`);
    return {
      get(id: string) {
        const row = one.get(id);
        return row && decode(row);
      },
      list: () => all.all().map(decode),
    };
  }

  const addAgent = write("INSERT INTO agents(id, name) VALUES (?, ?)");
  const connect = write("INSERT INTO connections(id, agentId) VALUES (?, ?)");
  const addIdentity = write("INSERT INTO identities VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const editIdentity = write(`UPDATE identities SET name=?2, colour=?3, allowedSites=?5,
    allowedAgents=?6, lastUsed=?7 WHERE id=?1 AND profileDir=?4`);
  const identityValues = (i: Identity) =>
    [
      i.id,
      i.name,
      i.colour,
      resolve(i.profileDir),
      JSON.stringify(i.allowedSites),
      JSON.stringify(i.allowedAgents),
      i.lastUsed,
    ] as const;
  const insertTask = write(
    "INSERT INTO tasks(id,agentId,state,humanSignIn,objective) VALUES (?, ?, ?, ?, ?)",
  );
  const addTask = (t: Task, humanSignIn = false) =>
    insertTask(t.id, t.agent.id, t.state, humanSignIn, t.objective ?? null);
  const tasks = read(
    "tasks",
    ({
      id,
      agentId,
      state,
      humanSignIn,
      objective,
      result,
    }: TaskRow & { humanSignIn: number; objective: string | null; result: string | null }) => ({
      ...(objective && { objective }),
      ...(result && { result }),
      id,
      agent: { id: agentId },
      state,
      humanSignIn: Boolean(humanSignIn),
    }),
  );
  const updateTask = write("UPDATE tasks SET state=?, result=? WHERE id=? AND state=?");
  const deleteTask = db.query<{ id: string }, string>("DELETE FROM tasks WHERE id=? RETURNING id");
  const addSession = write("INSERT INTO sessions VALUES (?, ?, ?, ?)");
  const addTab = write("INSERT INTO tabs VALUES (?, ?, ?, ?, ?)");
  const transfer = write(
    "UPDATE tabs SET controller=?, observers=?, generation=? WHERE id=? AND generation < ?",
  );
  const owner = ({ controller, observers, generation }: Tab["ownership"]) =>
    [controller === "human" ? null : controller.id, JSON.stringify(observers), generation] as const;
  const addGrant = write("INSERT INTO grants VALUES (?, ?, ?, ?, ?, ?)");
  const editGrant = write(`UPDATE grants SET resources=?4, expiresAt=?5, reusable=?6
    WHERE id=?1 AND agentId=?2 AND operation=?3`);
  const grantValues = (g: StoredGrant) =>
    [g.id, g.agentId, g.operation, JSON.stringify(g.resources), g.expiresAt, g.reusable] as const;
  const matching = db.query<GrantRow, [string, Permission, number, string]>(`
    SELECT * FROM grants WHERE agentId=? AND operation=? AND expiresAt>?
      AND ? IN (SELECT value FROM json_each(grants.resources))`);
  const addApproval = write(
    "INSERT INTO approvals(id, taskId, review, expiresAt) VALUES (?, ?, ?, ?)",
  );
  const pending = db.query<ApprovalRow, number>(
    "SELECT * FROM approvals WHERE status='pending' AND expiresAt>?",
  );
  const addAction = write(
    "INSERT INTO actions(id, taskId, request, consequential) VALUES (?, ?, ?, ?)",
  );
  const dispatch = write(`UPDATE actions SET dispatchedAt=? WHERE id=? AND dispatchedAt IS NULL
    AND EXISTS (SELECT 1 FROM tasks WHERE id=actions.taskId
      AND (state='running' OR (state='waiting_approval' AND NOT actions.consequential)))`);
  const recordedUnknown = "json_extract(outcome, '$.code')='outcome_unknown'";
  const unresolved = `consequential AND dispatchedAt IS NOT NULL AND (outcome IS NULL OR ${recordedUnknown})`;
  const blocked = db.query<{ id: string }, string>(
    `SELECT id FROM actions WHERE taskId=? AND ${unresolved} LIMIT 1`,
  );
  // Reconciliation can replace uncertainty, never a known result.
  const finish = write(`UPDATE actions SET outcome=?1,
    verification=CASE WHEN json_extract(?1, '$.code')='outcome_unknown' THEN verification END
    WHERE id=?2 AND dispatchedAt IS NOT NULL
    AND (outcome IS NULL OR (consequential AND ${recordedUnknown}
      AND json_extract(?1, '$.code') IS NOT 'outcome_unknown'))`);
  // Stage only at the driver's dispatch boundary. Recovery already marks interrupted
  // tasks unknown. A known outcome or an owner decision removes the staged details.
  const stage = write("UPDATE actions SET verification=?, dispatchedAt=? WHERE id=?");
  const pendingVerification = `FROM actions a JOIN tasks t ON t.id=a.taskId
    WHERE a.verification IS NOT NULL AND t.state='outcome_unknown'`;
  const verifications = db.query<Verification, []>(`SELECT a.id, a.taskId, t.agentId,
    a.dispatchedAt AS at, json_extract(verification, '$.site') AS site,
    json_extract(verification, '$.operation') AS operation,
    json_extract(verification, '$.description') AS description
    ${pendingVerification} ORDER BY a.dispatchedAt, a.id LIMIT 100`);
  const blockedSite = db.query<{ id: string }, [string, string]>(`SELECT a.id ${pendingVerification}
    AND json_extract(verification, '$.site')=? AND json_extract(verification, '$.operation')=? LIMIT 1`);
  const resolveVerification = db.query<
    { taskId: string },
    string
  >(`UPDATE actions SET verification=NULL
    WHERE id IN (SELECT a.id ${pendingVerification} AND a.id=?) RETURNING taskId`);
  const append = write("INSERT INTO events(taskId, at, event) VALUES (?, ?, ?)");
  const events = db.query<{ event: string }, [string, number, number]>(
    "SELECT event FROM events WHERE taskId=? AND at>=? AND at<? ORDER BY at, id",
  );
  // Include the last state before midnight for tasks spanning the cutoff.
  const history = db.query<{ event: string }, [string, number, number]>(`
    SELECT event, at, id FROM events WHERE id=(
      SELECT id FROM events WHERE taskId=?1 AND at<?2 ORDER BY at DESC, id DESC LIMIT 1
    ) UNION ALL
    SELECT event, at, id FROM events WHERE taskId=?1 AND at BETWEEN ?2 AND ?3 ORDER BY at, id`);
  const addArtifact = write("INSERT INTO artifacts VALUES (?, ?, ?, ?)");
  const purgeEvents = write("DELETE FROM events WHERE at<?");
  const purgeArtifacts = db.query<{ path: string }, number>(
    "DELETE FROM artifacts WHERE at<? RETURNING path",
  );
  const unknown = write(`UPDATE tasks SET state='outcome_unknown' WHERE id IN (
    SELECT taskId FROM actions WHERE ${unresolved})`);
  const pruneFinished = write(`DELETE FROM tasks
    WHERE state IN ('completed','failed','cancelled')
    AND id IN (SELECT taskId FROM events GROUP BY taskId HAVING MAX(at) < ?)`);
  const pruneGrants = write("DELETE FROM grants WHERE expiresAt<=?");
  // Closed connections don't affect this set, so it stays the same across both deletes.
  const unused = `SELECT id FROM agents
    EXCEPT SELECT agentId FROM connections WHERE NOT closed
    EXCEPT SELECT agentId FROM tasks
    EXCEPT SELECT controller FROM tabs
    EXCEPT SELECT agentId FROM grants
    EXCEPT SELECT json_extract(o.value, '$.id') FROM tabs, json_each(tabs.observers) o
    EXCEPT SELECT a.value FROM identities, json_each(identities.allowedAgents) a
    EXCEPT SELECT json_extract(review, '$.agentId') FROM approvals`;
  const pruneConnections = write(`DELETE FROM connections WHERE agentId IN (${unused})`);
  const pruneAgents = write(`DELETE FROM agents WHERE id IN (${unused})`);
  const unreadable = db.query(`SELECT 1 FROM tabs
    WHERE NOT json_valid(observers) OR json_type(observers) != 'array' OR EXISTS (
      SELECT 1 FROM json_each(observers) WHERE type != 'object' OR json_type(value,'$.id') IS NOT 'text')
    UNION ALL SELECT 1 FROM identities
    WHERE NOT json_valid(allowedAgents) OR json_type(allowedAgents) != 'array' OR EXISTS (
      SELECT 1 FROM json_each(allowedAgents) WHERE type != 'text')
    UNION ALL SELECT 1 FROM approvals
    WHERE NOT json_valid(review) OR json_type(review,'$.agentId') IS NOT 'text' LIMIT 1`);
  // ponytail: ~1.5s at 10k agents and 5k retained tasks. Index referencing columns if this grows.
  const sweep = db.transaction((now: number) => {
    pruneGrants(now);
    if (unreadable.get()) return;
    pruneConnections();
    pruneAgents();
  });
  const recover = write(`UPDATE tasks SET state='recovering'
    WHERE state IN ('running','waiting_website','waiting_approval','waiting_auth')`);
  const abandonSignIns = db.query<{ id: string }, []>(`UPDATE tasks SET state='cancelled'
    WHERE humanSignIn AND state NOT IN ('cancelled','completed','failed','outcome_unknown') RETURNING id`);
  const disconnect = write("UPDATE connections SET closed=1 WHERE NOT closed");
  const unlock = write("UPDATE sessions SET held=0 WHERE held");

  return {
    close: () => db.close(),
    agents: {
      ...read("agents", (row: Agent & { name: string | null }) => row),
      usage(days: 1 | 7, now = Date.now()) {
        const start = new Date(now);
        start.setDate(start.getDate() - days + 1);
        const from = start.setHours(0, 0, 0, 0);
        const totals = new Map<string, Output<"agent_usage">[number]>();
        // ponytail: one indexed query per retained task. At tens of thousands of
        // events per week this belongs on demand, outside the live snapshot.
        for (const { id, agent, humanSignIn } of tasks.list()) {
          if (humanSignIn) continue;
          const row = totals.get(agent.id) ?? {
            agentId: agent.id,
            tasks: 0,
            actions: 0,
            pages: 0,
            runningMs: 0,
            approvals: 0,
            failed: 0,
            unknown: 0,
          };
          const events: TaskEvent[] = history
            .all(id, from, now)
            .map(({ event }) => JSON.parse(event));
          let active = false;
          for (const [i, e] of events.entries()) {
            const next = events[i + 1];
            // A restart leaves the previous run's end time unknown.
            if (e.state === "running" && next?.operation !== "restart") {
              const ms = (next?.at ?? now) - Math.max(e.at, from);
              row.runningMs += ms;
              if (ms > 0) active = true;
            }
            if (e.at < from) continue;
            if (e.operation === "action_run" && !e.outcome) row.actions++;
            else if (e.operation === "tab_create") row.pages++;
            else if (e.operation === "approval_request") row.approvals++;
            else if (events[i - 1]?.state === e.state) continue;
            else if (e.state === "failed") row.failed++;
            else if (e.state === "outcome_unknown") row.unknown++;
            else if (e.state !== "running") continue;
            active = true;
          }
          if (active) {
            row.tasks++;
            totals.set(agent.id, row);
          }
        }
        return [...totals.values()].sort((a, b) => b.tasks - a.tasks);
      },
      create: (agent: Agent, name?: string) => addAgent(agent.id, name ?? null),
      update: write<[id: string, name: string]>("UPDATE agents SET name=?2 WHERE id=?1"),
    },
    connections: {
      ...read(
        "connections",
        ({ id, agentId, closed }: { id: string; agentId: string; closed: number }) => ({
          id,
          agent: { id: agentId },
          closed: Boolean(closed),
        }),
      ),
      create: (c: Connection) => connect(c.id, c.agent.id),
      close: write<[id: string]>("UPDATE connections SET closed=1 WHERE id=?"),
    },
    identities: {
      ...read(
        "identities",
        ({
          allowedSites,
          allowedAgents,
          provisional,
          ...row
        }: Omit<Identity, "allowedSites" | "allowedAgents" | "provisional"> & {
          provisional: number;
          allowedSites: string;
          allowedAgents: string;
        }): Identity => ({
          ...row,
          provisional: Boolean(provisional),
          allowedSites: JSON.parse(allowedSites),
          get allowedAgents() {
            return JSON.parse(allowedAgents);
          },
        }),
      ),
      named(name: string) {
        const key = profileKey(name);
        return this.list().filter((i) => profileKey(i.name) === key);
      },
      create: (i: Identity) => addIdentity(...identityValues(i), i.provisional),
      save: write<[id: string]>("UPDATE identities SET provisional=0 WHERE id=?"),
      touch: write<[at: number, id: string]>("UPDATE identities SET lastUsed=? WHERE id=?"),
      update(i: Identity) {
        // Metadata changes must still work on legacy rows with duplicate names.
        if (
          this.get(i.id)?.name !== i.name &&
          this.named(i.name).some((other) => other.id !== i.id)
        )
          return false;
        return editIdentity(...identityValues(i));
      },
      delete: write<[id: string]>("DELETE FROM identities WHERE id=?"),
    },
    tasks: {
      ...tasks,
      create: addTask,
      createWithSession: db.transaction(
        (t: Task, humanSignIn: boolean, identityId: string | null) => {
          addTask(t, humanSignIn);
          addSession(t.id, t.id, identityId, identityId !== null);
        },
      ),
      update(id: string, state: Task["state"], result?: string) {
        const task = tasks.get(id);
        if (!task) return false;
        try {
          return updateTask(transition(task.state, state), result ?? null, id, task.state);
        } catch (error) {
          if (error instanceof Refusal) return false;
          throw error;
        }
      },
      delete: db.transaction((id: string) => {
        const action = blocked.get(id);
        if (action)
          throw new Error(`Cannot delete task with unresolved consequential action ${action.id}`);
        return deleteTask.get(id) !== null;
      }).immediate,
    },
    sessions: {
      ...read(
        "(SELECT sessions.*, agentId, state FROM sessions JOIN tasks ON tasks.id=sessions.taskId)",
        ({
          id,
          taskId,
          agentId,
          state,
          identityId,
          held,
        }: TaskRow & {
          taskId: string;
          identityId: string | null;
          held: number;
        }): StoredSession => ({
          id,
          task: { id: taskId, agent: { id: agentId }, state },
          identityId,
          held: Boolean(held),
        }),
      ),
      create: (s: Session, identityId: string | null = null) =>
        addSession(s.id, s.task.id, identityId, identityId !== null),
      release: write<[id: string]>("UPDATE sessions SET held=0 WHERE id=?"),
      hold: write<[id: string]>("UPDATE sessions SET held=1 WHERE id=?"),
    },
    tabs: {
      ...read(
        "tabs",
        ({
          id,
          sessionId,
          controller,
          observers,
          generation,
        }: Omit<Tab, "ownership"> & {
          controller: string | null;
          observers: string;
          generation: number;
        }): Tab => ({
          id,
          sessionId,
          ownership: {
            controller: controller === null ? "human" : { id: controller },
            observers: JSON.parse(observers),
            generation,
          },
        }),
      ),
      create: (t: Tab) => addTab(t.id, t.sessionId, ...owner(t.ownership)),
      delete: write<[id: string]>("DELETE FROM tabs WHERE id=?"),
      update: (id: string, ownership: Tab["ownership"]) =>
        transfer(...owner(ownership), id, ownership.generation),
    },
    grants: {
      ...read("grants", grant),
      create: (g: StoredGrant) => addGrant(...grantValues(g)),
      update: (g: StoredGrant) => editGrant(...grantValues(g)),
      lookup: (agentId: string, operation: Permission, resource: string, now = Date.now()) =>
        matching.all(agentId, operation, now, resource).map(grant),
    },
    approvals: {
      ...read("approvals", approval),
      create: (a: Approval & { id: string }) =>
        addApproval(a.id, a.review.taskId, JSON.stringify(a.review), a.expiresAt),
      update: write<[id: string, status: StoredApproval["status"]]>(
        "UPDATE approvals SET status=?2 WHERE id=?1",
      ),
      pending: (now = Date.now()) => pending.all(now).map(approval),
    },
    verifications: {
      stage(id: string, details: Pick<Verification, "site" | "operation" | "description">) {
        if (!stage(JSON.stringify(details), Date.now(), id))
          throw Error("Missing dispatched action");
      },
      list: () => verifications.all(),
      blocks: (site: string, operation: Verification["operation"]) =>
        !!blockedSite.get(site, operation),
      resolve: db.transaction(({ id, resolution }: Input<"verification_resolve">) => {
        const row = resolveVerification.get(id);
        if (!row) return;
        const event: TaskEvent = {
          taskId: row.taskId,
          actionId: id,
          at: Date.now(),
          type: "state",
          state: "outcome_unknown",
          operation: "verification_resolve",
          message: {
            happened: "The owner confirmed it went through.",
            did_not_happen: "The owner confirmed it did not go through.",
            dismiss: "The owner dismissed verification.",
          }[resolution],
        };
        append(row.taskId, event.at, JSON.stringify(event));
        return event;
      }),
    },
    actions: {
      ...read(
        "(SELECT id, taskId, request, consequential, dispatchedAt, outcome FROM actions)",
        ({
          request,
          consequential,
          outcome,
          ...row
        }: {
          id: string;
          taskId: string;
          request: string;
          consequential: number;
          dispatchedAt: number | null;
          outcome: string | null;
        }): StoredAction => ({
          ...row,
          request: JSON.parse(request),
          consequential: Boolean(consequential),
          outcome: outcome === null ? null : JSON.parse(outcome),
        }),
      ),
      create: (a: RequestedAction) =>
        addAction(a.id, a.taskId, JSON.stringify(a.request), a.consequential),
      dispatch: (id: string, at = Date.now()) => dispatch(at, id),
      recordOutcome: (id: string, outcome: NonNullable<StoredAction["outcome"]>) =>
        finish(JSON.stringify(outcome === "completed" ? outcome : failure(outcome)), id),
    },
    events: {
      append(event: Event) {
        const data = event.type === "error" ? { ...event, error: failure(event.error) } : event;
        return append(event.taskId, event.at, JSON.stringify(data));
      },
      list: (
        taskId: string,
        from = Number.MIN_SAFE_INTEGER,
        until = Number.MAX_SAFE_INTEGER,
      ): Event[] => events.all(taskId, from, until).map(({ event }) => JSON.parse(event)),
    },
    artifacts: {
      ...read("artifacts", (row: Artifact) => row),
      create: (a: Artifact) => addArtifact(a.id, a.taskId, a.at, a.path),
      update: write<[id: string, path: string]>("UPDATE artifacts SET path=?2 WHERE id=?1"),
    },
    settings: {
      ...read("settings", (row: { key: string; value: string }) => row, "key"),
      create: write<[key: string, value: string]>("INSERT INTO settings VALUES (?,?)"),
      update: write<[key: string, value: string]>("UPDATE settings SET value=?2 WHERE key=?1"),
    },
    recoverAfterRestart: db.transaction((now = Date.now()) => {
      // Resolve interrupted dispatches before considering terminal records for removal.
      unknown();
      pruneFinished(now - finishedTaskRetentionMs);
      try {
        sweep(now);
      } catch {
        // The nested transaction rolls back cleanup without blocking recovery.
      }
      for (const { id: taskId } of abandonSignIns.all()) {
        const at = Date.now();
        append(
          taskId,
          at,
          JSON.stringify({ taskId, at, type: "state", state: "cancelled", operation: "restart" }),
        );
      }
      recover();
      disconnect();
      unlock();
    }),
    prune: db.transaction((ageMs: number, now = Date.now()) => {
      if (!Number.isFinite(ageMs) || ageMs < 0) throw new RangeError("Invalid retention age");
      purgeEvents(now - ageMs);
      return purgeArtifacts.all(now - ageMs).map(({ path }) => path);
    }),
  };
}
