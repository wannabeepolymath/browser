import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { ServiceEvent, Task } from "@pool/protocol";
import { type Client, connect, defaultSocketPath } from "@pool/sdk";
import {
  type AgentState,
  type Card,
  type Centre,
  group,
  pending,
  type Status,
} from "./agent-model";
import type { AgentAction } from "./contract";

const name = "Pool desktop";
const empty = (): Centre => ({ agents: [], grants: [], approvals: [], cards: [] });

function summary(task: Task, events: ServiceEvent[], live: boolean): Card {
  const tabs = new Set<string>();
  for (const e of events) {
    if (e.operation === "tab_create" && e.tabId) tabs.add(e.tabId);
    if (e.operation === "tab_close" && e.tabId) tabs.delete(e.tabId);
  }
  return {
    ...task,
    live,
    tabs: live ? tabs.size : 0,
    start: events[0]?.at ?? 0,
    last: events.at(-1) ?? null,
    revision: events.length,
  };
}

export class Control {
  private client?: Client | undefined;
  private child?: ChildProcess | undefined;
  private status: Status = "starting";
  private data = empty();
  private seen = false;
  private closed = false;
  private timer?: NodeJS.Timeout;
  private expiry?: NodeJS.Timeout;
  private dirty = new Set<string>();
  private reading = false;
  private again = false;

  constructor(
    private root: string,
    private changed: () => void,
    private socketPath = defaultSocketPath(),
  ) {}

  state(detail: boolean): AgentState {
    const { cards, approvals } = this.data;
    const waiting = new Set(approvals.map((a) => a.review.taskId));
    for (const t of cards) if (group(t.state) === "Waiting on you") waiting.add(t.id);
    return {
      status: this.status,
      visible: this.seen || this.status === "external",
      running: cards.filter((t) => group(t.state) === "Running").length,
      waiting: waiting.size,
      centre: detail ? this.data : null,
    };
  }

  private async release() {
    const { client, child } = this;
    this.client = this.child = undefined;
    clearTimeout(this.timer);
    clearTimeout(this.expiry);
    this.data = empty();
    this.dirty.clear();
    void client?.close();
    if (child?.pid && child.exitCode === null && !child.signalCode) {
      const exited = once(child, "exit");
      child.stdin?.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      await exited.finally(() => clearTimeout(timer));
    }
  }

  async close() {
    this.closed = true;
    await this.release();
  }

  async start() {
    if (this.closed) return;
    this.status = "starting";
    this.changed();
    const controlToken = randomUUID();
    const socketPath = this.socketPath;
    // A competing service holds the exclusive store lock. Only the child that
    // successfully bound this socket signals readiness on our private pipe.
    const child = spawn("bun", [join(this.root, "service-child.ts")], {
      env: { ...process.env, POOL_SOCKET: socketPath, POOL_CONTROL_TOKEN: controlToken },
      stdio: ["pipe", "pipe", "ignore"],
    });
    this.child = child;
    const ready = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => finish(false), 15000);
      function finish(ok: boolean) {
        clearTimeout(timer);
        resolve(ok);
      }
      child.once("error", () => finish(false));
      child.once("exit", () => finish(false));
      child.stdout.once("data", (data) => finish(data.toString().trim() === "ready"));
    });
    if (this.closed) return;
    try {
      if (!ready) await this.release();
      if (this.closed) return;
      const client = await connect({
        name,
        socketPath,
        controlToken: ready ? controlToken : undefined,
      });
      if (this.closed) return void client.close();
      this.client = client;
      const { pid } = await client.status();
      if (!ready) {
        this.status = "external";
        this.changed();
        return;
      }
      if (pid !== child.pid) throw Error();
      void this.listen(client);
      this.refresh();
    } catch {
      await this.lost();
    }
  }

  private async lost() {
    await this.release();
    this.status = "disconnected";
    this.changed();
  }

  private async listen(client: Client) {
    try {
      for await (const e of client.events_subscribe()) {
        if (this.client !== client) return;
        this.dirty.add(e.taskId);
        if (!this.again) {
          this.again = true;
          this.timer = setTimeout(() => this.refresh(), 40);
        }
      }
    } catch {
      if (this.client === client) await this.lost();
    }
  }

  refresh() {
    this.again = true;
    if (!this.reading) void this.read();
  }

  private async read() {
    const c = this.client;
    this.again = false;
    if (!c || this.status === "external") return;
    this.reading = true;
    const dirty = this.dirty;
    this.dirty = new Set();
    try {
      const [approvals, grants, agents, sessions, tasks] = await Promise.all([
        c.approvals_list(),
        c.grants_list(),
        c.agents_list(),
        c.session_list(),
        c.tasks_list(),
      ]);
      const previous = new Map(this.data.cards.map((t) => [t.id, t]));
      const cards: Card[] = [];
      for (const task of tasks) {
        const old = previous.get(task.id);
        const live = sessions.some((s) => s.id === task.id);
        cards.push(
          old && old.live === live && old.state === task.state && !dirty.has(task.id)
            ? old
            : summary(task, await c.events_list({ taskId: task.id }), live),
        );
      }
      if (this.client !== c) return;
      const people = agents.filter(
        (a) => a.name !== name || cards.some((t) => t.agent.id === a.id),
      );
      this.data = {
        agents: people,
        cards: cards.reverse(),
        grants,
        approvals: approvals.filter((a) => pending(a, Date.now())),
      };
      this.seen ||= !!people.length || !!cards.length;
      this.status = "connected";
      clearTimeout(this.expiry);
      const next = [...approvals, ...grants].reduce((at, a) => Math.min(at, a.expiresAt), Infinity);
      if (next < Infinity)
        this.expiry = setTimeout(
          () => this.refresh(),
          Math.min(2147483647, Math.max(1, next - Date.now())),
        );
      this.changed();
    } catch {
      if (this.client === c) await this.lost();
    } finally {
      this.reading = false;
      if (this.again) this.refresh();
    }
  }

  async timeline(taskId: string) {
    if (this.status !== "connected") return [];
    return this.client?.events_list({ taskId }).catch(() => []) ?? [];
  }

  async stopAll() {
    if (this.status === "connected") await this.client?.stop_all();
  }

  private async replace(c: Client) {
    // As in "pool service stop", but verify the PID actually owns our listening
    // socket before signalling it. Never accept a PID from chrome.
    const { pid } = await c.status();
    if (pid <= 1 || pid === process.pid) return false;
    const { stdout } = await promisify(execFile)("lsof", ["-anP", "-p", String(pid), "-U", "-Fn"]);
    if (!stdout.split("\n").includes(`n${this.socketPath}`)) return false;
    await c.stop_all();
    if (this.closed || (await c.status()).pid !== pid) return false;
    process.kill(pid, "SIGTERM");
    await this.release();
    for (let i = 0; i < 100 && existsSync(this.socketPath); i++) await delay(50);
    await this.start();
    return true;
  }

  async act(a: AgentAction) {
    const c = this.client;
    try {
      if (a[0] === "restart" && this.status === "disconnected") {
        await this.start();
        return true;
      }
      if (!c) return false;
      if (a[0] === "replace" && this.status === "external") {
        this.status = "starting";
        this.changed();
        try {
          return await this.replace(c);
        } finally {
          if (this.client === c) {
            this.status = "external";
            this.changed();
          }
        }
      }
      if (this.status !== "connected") return false;
      switch (a[0]) {
        case "refresh":
          break;
        case "pause":
          await c.session_pause({ sessionId: a[1] });
          break;
        case "resume":
          await c.session_resume({ sessionId: a[1] });
          break;
        case "stop":
          await c.stop_task({ taskId: a[1] });
          break;
        case "approve_once":
        case "reject": {
          const request = this.data.approvals.find((item) => item.id === a[1]);
          if (!request || !pending(request, Date.now())) return false;
          await c.approval_decide({ approvalId: a[1], decision: a[0] });
          break;
        }
        case "grant":
          await c.grant_create({
            agentId: a[1],
            operation: a[2],
            resources: [a[3]],
            reusable: a[4],
            expiresAt: Date.now() + 3600000,
          });
          break;
        case "revoke":
          await c.grant_revoke({ grantId: a[1] });
          break;
        default:
          return false;
      }
      return true;
    } catch {
      return false;
    } finally {
      if (this.status === "connected") this.refresh();
    }
  }
}
