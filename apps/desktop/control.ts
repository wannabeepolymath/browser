import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { PreviewFrame, PreviewPointer } from "@browzer/protocol";
import { BrowzerError, type Client, connect, defaultSocketPath } from "@browzer/sdk";
import {
  type Card,
  type Centre,
  cardGroup,
  editTasks,
  engineUnavailable,
  gridTabs,
  type ListedTask,
  type LiveEvent,
  pending,
  recordActivity,
  type Status,
  siteAccess,
  siteDuration,
  siteGranted,
  taskFacts,
} from "./agent-model";
import {
  type AgentAction,
  type Bridge,
  type Chooser,
  type PreviewUpdate,
  promptDelay,
  type Remote,
  type State,
} from "./contract";
import { fromService, pipeReader } from "./driver-pipe";
import { driverEndpoint } from "./hosted/endpoint";
import { type Preferences, taskDisplay } from "./model";
import { canRunTask } from "./routines";
import { servicePaths } from "./service-paths";
import type { Store } from "./store";

const handingBack = Symbol();
const name = "Browzer desktop";
const empty = (): Centre => ({
  emergencyStopped: false,
  verifications: [],
  stale: false,
  held: {},
  agents: [],
  identities: [],
  signIn: null,
  changes: [],
  grants: [],
  approvals: [],
  cards: [],
});

// "from" is inclusive. Skip only the records already counted in the last
// millisecond, since several state changes can have the same timestamp.
async function summary(c: Client, task: ListedTask, live: boolean, old?: Card): Promise<Card> {
  const events = await c.events_list({ taskId: task.id, from: old?.lastAt ?? 0 });
  const lastAt = events.at(-1)?.at ?? old?.lastAt ?? 0;
  const recent = [...(old?.recent ?? [])];
  const hosts = new Set(old?.visitedHosts);
  let handoffs = live ? (old?.handoffs ?? []) : [];
  const tabs = new Set(old?.tabs);
  let tail = 0;
  const added = events.slice(old?.tail ?? 0);
  for (const e of added) {
    const row = recordActivity(recent, e);
    if (row && e.kind === "goto" && e.outcome === "completed" && e.host) hosts.add(e.host);
    if (
      live &&
      e.tabId &&
      (row?.request ||
        e.operation === "takeover" ||
        e.operation === "tab_close" ||
        (e.operation === "action_run" && !e.outcome))
    ) {
      handoffs = handoffs.filter((h) => h.request?.tabId !== e.tabId);
      if (row?.request) handoffs.unshift(row);
    }
    if (e.operation === "tab_create" && e.tabId) tabs.add(e.tabId);
    if (e.operation === "tab_close" && e.tabId) tabs.delete(e.tabId);
  }
  for (let i = events.length - 1; i >= 0 && events[i]?.at === lastAt; i--) tail++;
  return {
    ...task,
    live,
    tabs: live ? [...tabs] : [],
    start: old?.start || events[0]?.at || 0,
    lastAt,
    handoffs,
    visitedHosts: [...hosts],
    facts: taskFacts(added, old?.facts),
    recent,
    tail,
    revision: (old?.revision ?? 0) + events.length - (old?.tail ?? 0),
  };
}

type Deliver = (update: PreviewUpdate) => void;
type Stream = Pick<Client, "onPreview" | "preview_subscribe" | "preview_unsubscribe">;

// One stream across all windows. Invalidate delivery synchronously, even when
// the old subscription has not returned its ID yet. Never put frames in Centre.
class Watch {
  protected idle = Promise.resolve();
  current:
    | {
        owner: object;
        tabId: string;
        generation: number | null;
        checking?: symbol | undefined;
        file?: Chooser;
        picking?: boolean;
        pressed: Map<string, () => Promise<unknown>>;
        send: Deliver;
        close: () => void;
      }
    | undefined;

  revoke(tabId: string) {
    const view = this.current;
    if (view?.tabId === tabId && view.generation !== null) {
      view.generation = null;
      view.pressed.clear();
      delete view.file;
      view.send("released");
    }
  }

  async release(owner: object) {
    const view = this.current;
    if (!view || view.owner !== owner) return;
    const pending = Array.from(view.pressed.values(), (up) => up());
    view.pressed.clear();
    await Promise.allSettled(pending);
  }

  clear(owner?: object) {
    const view = this.current;
    if (view && (!owner || view.owner === owner)) {
      void this.release(view.owner);
      this.current = undefined;
      view.close();
    }
    return this.idle;
  }

  closedTab(tabId: string) {
    if (this.current?.tabId === tabId) void this.clear();
  }

  open(c: Stream, owner: object, tabId: string, send: Deliver, still = false) {
    void this.clear();
    const done = Promise.withResolvers<void>();
    const view = {
      owner,
      tabId,
      send,
      generation: null,
      pressed: new Map(),
      close: () => {
        done.resolve();
        send("paused");
      },
    };
    this.current = view;
    this.idle = this.idle.then(async () => {
      if (this.current !== view) return;
      const start = c.preview_subscribe({
        tabId,
        ...(still ? { width: 480, height: 300, quality: 60, priority: -1 } : { pointer: true }),
      });
      const receive = async (frame: PreviewFrame | PreviewPointer) => {
        // A static page may produce its only frame before the RPC returns.
        if (
          frame.tabId === tabId &&
          frame.subscriptionId === (await start).subscriptionId &&
          this.current === view
        )
          send(frame);
      };
      const off = c.onPreview(receive, still ? undefined : receive);
      try {
        const subscription = await start;
        await done.promise;
        await c.preview_unsubscribe(subscription);
      } catch {
        if (this.current === view) {
          this.current = undefined;
          send("unavailable");
        }
      } finally {
        off();
      }
    });
    return this.idle;
  }
}

type Receive = (frame: PreviewFrame) => void;

// All visible grids share the second preview slot. Keep only timing and callbacks here.
export class Preview extends Watch {
  private still = new Watch();
  private grids = new Map<object, Receive>();
  private last = new Map<string, number>();
  private next = 0;
  private capturing: string | undefined;

  leave(owner: object) {
    this.grids.delete(owner);
    if (!this.grids.size) void this.still.clear();
  }

  stop(owner?: object) {
    if (owner) this.leave(owner);
    else {
      this.grids.clear();
      void this.still.clear();
    }
    return this.clear(owner);
  }

  closedTab(tabId: string) {
    this.last.delete(tabId);
    this.still.closedTab(tabId);
    super.closedTab(tabId);
  }

  open(c: Stream, owner: object, tabId: string, send: Deliver) {
    if (this.capturing === tabId) {
      const stopped = this.still.clear();
      this.idle = this.idle.then(() => stopped);
    }
    return super.open(c, owner, tabId, send);
  }

  async tick(c: Stream, owner: object, send: Receive, data: Centre, now: number) {
    this.grids.set(owner, send);
    // ponytail: four starts/sec across windows, at most one per tile per 2s.
    // For larger grids, prioritise visible tiles using IntersectionObserver.
    if (this.capturing || now < this.next || data.stale) return;
    const tabs = gridTabs(data.cards);
    const at = (id: string) => this.last.get(id) ?? -Infinity;
    const tab = tabs
      .filter(({ id }) => id !== this.current?.tabId && data.held[id] === undefined)
      .sort((a, b) => at(a.id) - at(b.id))[0];
    if (!tab || now - at(tab.id) < 2000) return;
    this.last.set(tab.id, now);
    this.next = now + 250;
    this.capturing = tab.id;
    const timer = setTimeout(() => this.still.clear(), 1500);
    try {
      await this.still.open(
        c,
        owner,
        tab.id,
        (frame) => {
          if (typeof frame === "string" || !("base64" in frame)) return;
          void this.still.clear();
          for (const receive of this.grids.values()) receive(frame);
        },
        true,
      );
    } finally {
      clearTimeout(timer);
      this.capturing = undefined;
    }
  }
}

export class Control {
  readonly preview = new Preview();
  private cleanupMs = 5000;
  private client: Client | undefined;
  private monitor: Socket | undefined;
  private child: ChildProcess | undefined;
  private endpoint: ReturnType<typeof driverEndpoint> | undefined;
  private status: Status = "starting";
  private data = empty();
  private signing = false;
  private signIn: Centre["signIn"] = null;
  private seen = false;
  private approveAfter = 0;
  private closed = false;
  private timer?: NodeJS.Timeout;
  private retry?: NodeJS.Timeout | undefined;
  private expiry?: NodeJS.Timeout;
  private dirty = new Set<string>();
  private reading = false;
  private again = false;
  private presetFailed = false;

  constructor(
    private root: string,
    private changed: () => void,
    private socketPath = defaultSocketPath(),
    private downloads?: string,
    private resources?: string,
    private regularSession?: () => Electron.Session,
    private preset: () => Preferences["agentPreset"] = () => "balanced",
    private store?: () => Pick<Store, "get" | "set">,
  ) {}

  async setPreset(preset: Preferences["agentPreset"]) {
    const client = this.client;
    if (!client || this.status !== "connected") return false;
    const applied = await client.service_preset({ preset }).then(
      () => true,
      () => false,
    );
    if (client !== this.client) return false;
    this.presetFailed = !applied;
    return applied;
  }

  canRunTask(quitting: boolean) {
    return canRunTask(quitting, !!this.client, this.status, this.data);
  }

  state(detail: boolean): State["agents"] {
    const { cards, approvals } = this.data;
    const waiting = new Set(approvals.map((a) => a.review.taskId));
    for (const t of cards) if (cardGroup(t) === "Waiting on you") waiting.add(t.id);
    return {
      status: this.status,
      ...(this.presetFailed && { presetFailed: true }),
      visible: this.seen || this.status === "external",
      running: cards.filter((t) => cardGroup(t) === "Running").length,
      waiting: waiting.size + this.data.verifications.length,
      centre: detail ? this.data : null,
    };
  }

  private async release() {
    void this.preview.stop();
    const { client, child } = this;
    const closing = this.endpoint?.close();
    this.endpoint = undefined;
    this.client = this.child = undefined;
    this.monitor?.destroy();
    this.monitor = undefined;
    clearTimeout(this.timer);
    clearTimeout(this.retry);
    this.retry = undefined;
    clearTimeout(this.expiry);
    this.data = empty();
    this.signIn = null;
    this.dirty.clear();
    void client?.close();
    let childExit: Promise<unknown> | undefined;
    if (child?.pid && child.exitCode === null && !child.signalCode) {
      const exited = once(child, "exit");
      if (this.closed) child.kill("SIGTERM");
      else child.stdin?.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), this.cleanupMs);
      childExit = exited.finally(() => clearTimeout(timer));
    }
    const cleanup =
      closing && this.closed
        ? Promise.race([closing, delay(this.cleanupMs, undefined, { ref: false })])
        : closing;
    for (const result of await Promise.allSettled([childExit, cleanup]))
      if (result.status === "rejected") throw result.reason;
  }

  async close() {
    this.closed = true;
    await this.release();
  }

  async start() {
    const { hostedDriver } = await import("./hosted/driver");
    if (this.closed) return;
    this.status = "starting";
    this.presetFailed = false;
    this.changed();
    const controlToken = randomUUID();
    const socketPath = this.socketPath;
    // A competing service holds the exclusive store lock. Only the child that
    // successfully bound this socket signals readiness on our private pipe.
    const { bun, entry, env } = servicePaths(this.root, this.resources);
    const child = spawn(bun, [entry], {
      env: {
        ...process.env,
        ...env,
        BROWZER_SOCKET: socketPath,
        BROWZER_PRESET: this.preset(),
        BROWZER_DOWNLOADS: this.downloads,
      },
      stdio: ["pipe", "pipe", "inherit"],
    });
    this.child = child;
    const ready = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => finish(false), 15000);
      function finish(ok: boolean) {
        clearTimeout(timer);
        resolve(ok);
      }
      const probe = process as typeof process & {
        browzerDriverFailure?: Parameters<typeof driverEndpoint>[4];
      };
      const endpoint = driverEndpoint(
        child.stdin,
        invalid,
        hostedDriver,
        this.regularSession?.(),
        process.env.BROWZER_SMOKE_DIR && process.env.BROWZER_LOAD_ORIGIN
          ? (...args) => probe.browzerDriverFailure?.(...args)
          : undefined,
      );
      this.endpoint = endpoint;
      child.stdin.once("error", invalid);
      child.stdin.write(`${controlToken}\n`);
      child.once("error", () => finish(false));
      child.once("exit", invalid);
      function invalid() {
        finish(false);
        void endpoint.close().catch(() => {});
        child.stdin.end();
      }
      child.stdout.on(
        "data",
        pipeReader(
          fromService,
          (line) => (line === "ready" ? finish(true) : invalid()),
          endpoint.receive,
          invalid,
        ),
      );
      child.stdout.once("error", invalid);
      child.stdout.once("end", invalid);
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
        // Uncontrolled clients cannot subscribe. A passive socket observes
        // shutdown without polling or registering another agent.
        this.monitor = createConnection(socketPath);
        this.monitor
          .on("error", () => {})
          .once("close", () => {
            if (this.client === client && this.status === "external") void this.lost();
          });
        this.status = "external";
        this.seen = true;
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
      const events: AsyncIterable<LiveEvent> = client.events_subscribe();
      for await (const e of events) {
        if (this.client !== client) return;
        if (e.type === "state") {
          this.dirty.add(e.taskId);
          if (e.operation === "tab_close" && e.tabId) this.preview.closedTab(e.tabId);
          const view = this.preview.current;
          if (
            e.operation === "file_chooser" &&
            e.requestId &&
            view &&
            view.tabId === e.tabId &&
            view.generation !== null
          ) {
            view.file = {
              tabId: e.tabId,
              generation: view.generation,
              requestId: e.requestId,
              multiple: !!e.multiple,
              extensions: e.extensions ?? [],
              suggestedFile: e.suggestedFile,
              fileOrigin: e.fileOrigin,
            };
            view.send(view.file);
          }
          if (
            view &&
            view.tabId === e.tabId &&
            (e.operation === "handback" || e.operation === "takeover")
          )
            view.checking = Symbol();
        }
        // Agent changes have no task and are only available on the live stream.
        else if (e.type === "connection" || e.type === "grant")
          this.data.changes = [e, ...this.data.changes.slice(0, 49)];
        else if (e.type === "engine") {
          this.data.engine = e.state;
          this.changed();
        } else continue;
        if (!this.again) {
          this.again = true;
          this.timer = setTimeout(() => this.refresh(), 40);
        }
      }
    } catch {
      if (this.client !== client) return;
      // The SDK also ends an overflowing event stream on an otherwise live socket.
      try {
        await client.status();
      } catch (error) {
        if (this.client !== client) return;
        if (error instanceof BrowzerError && error.code === "cancelled") return this.lost();
      }
      await delay(500);
      if (this.client === client) {
        for (const card of this.data.cards) this.dirty.add(card.id);
        delete this.data.engine;
        void this.listen(client);
        this.refresh();
      }
    }
  }

  private refresh() {
    this.again = true;
    if (!this.reading && !this.retry) void this.read();
  }

  private async read() {
    const c = this.client;
    this.again = false;
    if (!c || this.status === "external") return;
    this.reading = true;
    const dirty = this.dirty;
    this.dirty = new Set();
    try {
      const signIn = this.signIn;
      const [status, approvals, grants, agents, sessions, tasks, identities] = await Promise.all([
        c.status(),
        c.approvals_list(),
        c.grants_list(),
        c.agents_list(),
        c.session_list(),
        c.tasks_list(),
        c.identity_list(),
      ]);
      const previous = new Map(this.data.cards.map((t) => [t.id, t]));
      const cards: Card[] = [];
      for (const task of tasks) {
        if (task.humanSignIn) continue;
        const old = previous.get(task.id);
        const session = sessions.find((s) => s.id === task.id);
        const live = !!session;
        const card =
          old && old.live === live && old.state === task.state && !dirty.has(task.id)
            ? { ...old, currentOrigin: task.currentOrigin }
            : await summary(c, task, live, old);
        if (session) card.engine = session.engine;
        card.sharedSites = session?.mode === "shared" ? (session.allowedOrigins ?? []) : undefined;
        cards.push(card);
      }
      const held: Centre["held"] = {};
      const reviews = new Map(approvals.map(({ review }) => [review.taskId, review.request.tabId]));
      for (const card of cards) {
        delete card.reviewTab;
        if (!card.live) continue;
        const reviewed = reviews.get(card.id);
        if (!reviewed && card.state !== "human_controlled" && card.state !== "paused") continue;
        const tabs = await c.tab_list({ sessionId: card.id });
        if (reviewed) {
          // Use one live snapshot for both the tab numbering and ownership check.
          card.tabs = tabs.map((tab) => tab.id);
          const tab = tabs.find((tab) => tab.id === reviewed);
          if (tab) card.reviewTab = { id: tab.id, generation: tab.ownership.generation };
        }
        for (const tab of tabs)
          if (tab.ownership.controller === "human") held[tab.id] = tab.ownership.generation;
      }
      const view = this.preview.current;
      if (view && view.generation !== null) {
        const { tabId, generation, checking } = view;
        const sessionId =
          signIn?.tabId === tabId
            ? signIn.sessionId
            : cards.find((t) => t.tabs.includes(tabId))?.id;
        const tabs = sessionId
          ? await c.tab_list({ sessionId }).catch((error) => {
              if (
                signIn?.sessionId !== sessionId ||
                !(error instanceof BrowzerError) ||
                error.code !== "session_not_found"
              )
                throw error;
              // A lost tab_close during resubscription must not stall every future refresh.
              if (this.signIn === signIn) {
                this.signIn = null;
                this.preview.closedTab(tabId);
              }
              return [];
            })
          : [];
        const owner = tabs?.find((t) => t.id === tabId)?.ownership;
        if (this.preview.current === view && view.generation === generation) {
          if (owner?.controller !== "human" || owner.generation !== generation)
            this.preview.revoke(tabId);
          else if (view.checking === checking && checking !== handingBack)
            view.checking = undefined;
        }
      }
      if (this.client !== c) return;
      if (signIn && signIn === this.signIn && !sessions.some((s) => s.id === signIn.sessionId))
        this.signIn = null;
      const people = agents.filter(
        (a) => a.name !== name || cards.some((t) => t.agent.id === a.id),
      );
      const display =
        this.data.display ?? taskDisplay.safeParse(this.store?.().get("taskDisplay")).data ?? {};
      this.data = {
        display,
        stale: false,
        held,
        agents: people,
        signIn: this.signIn,
        identities: identities.map((i) => ({
          ...i,
          taskId: sessions.find((s) => s.identityId === i.id)?.id,
        })),
        // A live engine event takes precedence over the snapshot.
        engine: this.data.engine ?? status.engine ?? "running",
        emergencyStopped: status.emergencyStopped,
        verifications: status.verifications ?? [],
        changes: this.data.changes,
        cards: cards.reverse(),
        grants,
        approvals: approvals
          .filter((a) => pending(a, Date.now()))
          .map(({ review, ...a }) => {
            const {
              agentId,
              taskId,
              destination,
              operation,
              details,
              actionLabel,
              grantableOrigin,
            } = review;
            const folder =
              operation === "download_export" && this.downloads && join(this.downloads, "Browzer");
            const home = homedir();
            return {
              ...a,
              tabId: review.request.tabId,
              generation: review.request.generation,
              ...(folder && {
                folder: folder.startsWith(home + sep) ? `~${folder.slice(home.length)}` : folder,
              }),
              review: {
                agentId,
                taskId,
                destination,
                operation,
                details,
                actionLabel,
                grantableOrigin,
              },
            };
          }),
      };
      const pruned = editTasks(this.data);
      if (pruned && Object.keys(pruned).length !== Object.keys(display).length) {
        this.store?.().set("taskDisplay", pruned);
        this.data.display = pruned;
      }
      this.seen ||= status.emergencyStopped || !!people.length || !!cards.length;
      this.status = "connected";
      clearTimeout(this.expiry);
      const resume = people.reduce((at, a) => Math.min(at, a.resumeUntil ?? Infinity), Infinity);
      const next = [...approvals, ...grants].reduce((at, a) => Math.min(at, a.expiresAt), resume);
      if (next < Infinity)
        this.expiry = setTimeout(
          () => this.refresh(),
          Math.min(2147483647, Math.max(1, next - Date.now())),
        );
      this.changed();
    } catch {
      if (this.client !== c) return;
      for (const id of dirty) this.dirty.add(id);
      this.data.stale = true;
      this.changed();
      this.retry = setTimeout(() => {
        this.retry = undefined;
        this.refresh();
      }, 500);
    } finally {
      this.reading = false;
      if (this.again) this.refresh();
    }
  }

  gridVisible(
    w: {
      profile: { privateMode: boolean };
      tabs: { active: { url: string } };
      win: Pick<Electron.BrowserWindow, "isVisible" | "isMinimized">;
    },
    smoke = false,
  ) {
    return (
      w.tabs.active.url === "browzer://agents/" &&
      !w.profile.privateMode &&
      (smoke || (w.win.isVisible() && !w.win.isMinimized()))
    );
  }

  thumbnails(owner: object, receive: Receive) {
    if (!this.client || this.status !== "connected") return this.preview.leave(owner);
    void this.preview.tick(this.client, owner, receive, this.data, performance.now());
  }

  watch(owner: object, tabId: string, send: Deliver) {
    if (
      !this.client ||
      this.status !== "connected" ||
      (this.signIn?.tabId !== tabId && !this.data.cards.some((card) => card.tabs.includes(tabId)))
    )
      return send("unavailable");
    this.preview.open(this.client, owner, tabId, send);
    if (this.signIn?.tabId === tabId && this.preview.current)
      this.preview.current.generation = this.signIn.generation;
  }

  async remote(
    owner: object,
    [method, data]: Remote,
    pick?: (
      request: Chooser,
      suggested: boolean,
    ) => Promise<string[] | { paths: string[]; fileId: string } | null>,
  ): ReturnType<Bridge["remote"]> {
    const c = this.client;
    const view = this.preview.current;
    if (!c || this.status !== "connected") return false;
    if (method === "handback" && (!view || view.tabId !== data.tabId || view.generation === null)) {
      if (this.data.held[data.tabId] !== data.generation) return false;
      try {
        await c.handback(data);
        if (this.data.held[data.tabId] === data.generation) delete this.data.held[data.tabId];
        return true;
      } catch (error) {
        this.engineFailed(c, error);
        this.refresh();
        return false;
      }
    }
    if (!view || view.owner !== owner || view.tabId !== data.tabId) return false;
    try {
      if (this.signIn?.tabId === data.tabId && (method === "takeover" || method === "handback"))
        return false;
      if (method === "takeover") {
        const result = await c.takeover(data);
        if (this.preview.current !== view || !result.settled || result.controller !== "human")
          return false;
        view.checking = undefined;
        view.generation = result.generation;
        return result.generation;
      }
      if (data.generation !== view.generation) return false;
      if (method === "release") {
        await this.preview.release(owner);
        return true;
      }
      if (view.checking) return false;
      if (method === "files_answer" || method === "files_choose" || method === "files_suggested") {
        if (view.picking) return false;
        view.picking = true;
        try {
          const file = view.file;
          let answer: { paths: string[] | null; fileId?: string } = { paths: null };
          if (method !== "files_answer") {
            if (!pick || file?.requestId !== data.requestId || file.generation !== data.generation)
              return false;
            const suggested = method === "files_suggested";
            if (suggested && (!file.suggestedFile || !file.fileOrigin)) return false;
            const result = await pick(file, suggested);
            if (suggested && Array.isArray(result)) return false;
            answer = result && !Array.isArray(result) ? result : { paths: result };
            if (
              this.preview.current !== view ||
              view.file !== file ||
              view.generation !== data.generation ||
              view.checking
            )
              return false;
          }
          await c.files_answer({ ...data, ...answer });
          if (view.file?.requestId === data.requestId) delete view.file;
          return true;
        } finally {
          view.picking = false;
        }
      }
      if (method === "handback") {
        view.checking = handingBack;
        await this.preview.release(owner);
        await c.handback(data);
        if (this.data.held[data.tabId] === data.generation) delete this.data.held[data.tabId];
        view.generation = null;
        return true;
      }
      // Store only releases, never text or paste. Each one keeps its original generation.
      const { input, tabId, generation } = data;
      if (input.kind === "keyDown") {
        const key = input.key;
        view.pressed.set(`key:${key}`, () =>
          c.human_input({ tabId, generation, input: { kind: "keyUp", key } }),
        );
      } else if (input.kind === "keyUp") view.pressed.delete(`key:${input.key}`);
      else if (input.kind === "down")
        view.pressed.set(`mouse:${input.button}`, () =>
          c.human_input({ tabId, generation, input: { ...input, kind: "up", x: -1, y: -1 } }),
        );
      else if (input.kind === "up") view.pressed.delete(`mouse:${input.button}`);
      return await c.human_input(data);
    } catch (error) {
      this.engineFailed(c, error);
      if (
        (method === "files_choose" || method === "files_suggested") &&
        error instanceof BrowzerError &&
        error.code === "outcome_unknown"
      ) {
        if (view.file?.requestId === data.requestId) delete view.file;
        return "outcome_unknown";
      }
      if (
        this.preview.current === view &&
        "generation" in data &&
        data.generation === view.generation
      ) {
        const stale = error instanceof BrowzerError && error.code === "stale_snapshot";
        if (stale && method === "human_input" && data.input.kind === "select") {
          const { x, y } = data.input;
          // Refresh choices under the same generation. Only the human may select again.
          return this.remote(owner, [
            "human_input",
            { tabId: data.tabId, generation: data.generation, input: { kind: "options", x, y } },
          ]);
        }
        // An expired chooser or missing option list can be stale without losing control.
        if (
          stale &&
          method !== "files_answer" &&
          method !== "files_choose" &&
          method !== "files_suggested" &&
          !(method === "human_input" && data.input.kind === "options")
        )
          this.preview.revoke(data.tabId);
        else {
          view.checking = Symbol();
          this.refresh();
        }
      }
      return false;
    }
  }

  async timeline(taskId: string) {
    if (this.status !== "connected" || !this.client) return null;
    return this.client.events_list({ taskId }).catch(() => null);
  }

  async task(taskId: string, signal: AbortSignal) {
    return (await this.client?.tasks_list({}, signal))?.find((t) => t.id === taskId);
  }

  async stopAll() {
    // A standalone service has no desktop control token. Only one-shot stop is available.
    if (this.status === "external") await this.client?.stop_all();
    else if (this.status === "connected" && (await this.act(["emergency_stop"])) !== true)
      throw Error("Could not stop all agents");
  }

  async canRestart({ allowDisconnected = false } = {}): Promise<boolean> {
    const client = this.client;
    if (this.status === "starting") return false;
    if (!client || this.status !== "connected") return allowDisconnected;
    const { sessions } = await client.service_hold({ hold: true });
    return this.client === client && sessions === 0;
  }

  async cancelRestart(stillCancelled = () => true) {
    const client = this.client;
    if (!client || this.status !== "connected") return;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await delay(250);
      // Disconnect releases this client's hold. A new restart owns its own hold.
      if (this.client !== client || !stillCancelled()) return;
      try {
        await client.service_hold({ hold: false });
        return;
      } catch {
        // Best effort. The service also releases the hold on socket close.
      }
    }
  }

  private async replace(c: Client) {
    // As in "browzer service stop", but verify the PID actually owns our listening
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

  private engineFailed(c: Client | undefined, error: unknown) {
    if (c && this.client === c && error instanceof BrowzerError && engineUnavailable(error.code)) {
      this.data.engine = "failed";
      this.changed();
      return error.code;
    }
    return false;
  }

  async act(a: AgentAction) {
    const c = this.client;
    if (a[0] === "display") {
      if (this.status !== "connected" || this.data.stale || !this.store) return false;
      const display = editTasks(this.data, a);
      if (!display) return false;
      try {
        this.store().set("taskDisplay", display);
      } catch {
        return false;
      }
      this.data.display = display;
      this.changed();
      return true;
    }
    if (a[0] === "usage")
      return this.status === "connected" && c ? c.agent_usage(a[1]).catch(() => false) : false;
    try {
      if (a[0] === "restart" && this.status === "connected" && this.data.engine === "failed") {
        this.status = "starting";
        this.changed();
        await this.release();
        await this.start();
        return true;
      }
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
        case "sign_in": {
          if (this.signIn || this.signing) return false;
          this.signing = true;
          try {
            const url = a[2];
            const origin = new URL(url).origin;
            const { id: identityId } = await c.identity_create({
              name: a[1],
              colour: "blue",
              allowedSites: [origin],
              allowedAgents: [],
            });
            try {
              const { session, tab } = await c.identity_open({
                identityId,
                url,
                ...(process.env.BROWZER_SMOKE_DIR && { localOrigins: [origin] }),
              });
              if (this.client !== c || tab.ownership.controller !== "human") return false;
              this.signIn = {
                saved: false,
                name: a[1],
                origin,
                identityId,
                sessionId: session.id,
                tabId: tab.id,
                generation: tab.ownership.generation,
              };
            } catch (error) {
              await c.identity_delete({ identityId });
              throw error;
            }
          } finally {
            this.signing = false;
          }
          break;
        }
        case "save_sign_in":
        case "cancel_sign_in": {
          const sessionId = a[1];
          if (this.signing || this.signIn?.sessionId !== sessionId) return false;
          this.signing = true;
          try {
            const login = this.signIn;
            if (a[0] === "save_sign_in" && !login.saved) {
              await c.identity_save({ sessionId });
              login.saved = true;
              this.preview.closedTab(login.tabId);
              this.changed();
            }
            await c.session_close({ sessionId });
            this.signIn = null;
          } finally {
            this.signing = false;
          }
          break;
        }
        case "delete_identity":
          if (this.signIn?.identityId === a[1] || !this.data.identities.some((i) => i.id === a[1]))
            return false;
          await c.identity_delete({ identityId: a[1] });
          break;
        case "verification_resolve":
          await c.verification_resolve(a[1]);
          break;
        case "emergency_stop":
        case "emergency_resume":
          await c[a[0]]();
          break;
        case "refresh":
          clearTimeout(this.retry);
          this.retry = undefined;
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
        case "always_allow":
        case "approve_once":
        case "reject": {
          const request = this.data.approvals.find((item) => item.id === a[1]);
          if (!request || !pending(request, Date.now())) return false;
          // Cover concurrent windows and the gap before the updated list arrives.
          if (a[0] !== "reject" && performance.now() < this.approveAfter) return false;
          if (a[0] === "always_allow") {
            const grant = siteAccess(request);
            if (!grant || this.data.stale || siteGranted(request, this.data.grants)) return false;
            this.approveAfter = performance.now() + promptDelay;
            await c.grant_create({ ...grant, expiresAt: Date.now() + siteDuration });
          } else {
            this.approveAfter = performance.now() + promptDelay;
            await c.approval_decide({ approvalId: a[1], decision: a[0] });
          }
          this.approveAfter = performance.now() + promptDelay;
          break;
        }
        case "grant":
          if (this.signIn?.identityId === a[3] || this.signing) return false;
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
    } catch (error) {
      const failure = this.engineFailed(c, error);
      if (
        a[0] === "sign_in" &&
        error instanceof BrowzerError &&
        error.message === "A saved sign-in already uses that name. Choose another name."
      )
        return "invalid_request";
      if (a[0] === "delete_identity" && error instanceof BrowzerError) return error.code;
      if (
        (a[0] === "sign_in" || a[0] === "save_sign_in") &&
        error instanceof BrowzerError &&
        error.code === "permission_denied" &&
        error.message !== error.code
      )
        return { signInError: error.message };
      return failure;
    } finally {
      if (this.status === "connected") this.refresh();
    }
  }
}
