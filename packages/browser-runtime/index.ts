import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { Approvals, Control, policy, Refusal, Scheduler, Slots, transition } from "@browzer/core";
import {
  type ActionRequest,
  type Agent,
  actionRequest,
  type Consequence,
  type ErrorCode,
  type ObservedResult,
  type Ownership,
  type Review,
  snapshotResult,
  type TaskState,
} from "@browzer/protocol";
import { type Browser, type BrowserContext, type CDPSession, chromium } from "playwright-core";
import {
  DestinationChanged,
  type DestinationPolicy,
  destinations,
  intercept,
} from "./destinations";
import type { DriverAction, PageDriver, PageEvent, SessionDriver } from "./driver";
import { type Identity, reserve } from "./identity";
import type { FileRequest, HumanInput } from "./input";
import type { ClickInfo } from "./page";
import { playwrightSession, registered } from "./playwright";
import { type FrameHandler, type PreviewOptions, Previews } from "./preview";

export type { Diagnostics } from "./diagnostics";
export { IdentityError, type IdentitySecrets } from "./identity-crypt";
export type { FileRequest, HumanInput, SelectOption } from "./input";
export type { ClickInfo } from "./page";
export type { FrameHandler, PreviewFrame, PreviewOptions } from "./preview";
export { DestinationChanged };
// Private to one activation. A hosted popup never becomes an action result.
export type HostedClickScope = NonNullable<Parameters<PageDriver["activate"]>[4]> & {
  popup?: string;
  openPopup?: SessionDriver["openPage"];
};
export type HostedDriver = {
  readonly available: boolean;
  session(
    localOrigins: readonly string[],
    lost: () => void,
    signal?: AbortSignal,
    viewport?: Options["viewport"],
    shared?: boolean,
  ): Promise<SessionDriver>;
};
type Adapter = Awaited<ReturnType<typeof playwrightSession>>;
export type Options = {
  shared?: boolean;
  checkSiteReview?: (tabId: string) => void;
  localOrigins?: readonly string[];
  identity?: Identity & { allowedSites: readonly string[]; provisional?: boolean };
  checkWait?: (request: ActionRequest) => void;
  onCancelTooLate?: (signal: AbortSignal) => void;
  onApprovalConsumed?: (nameMasked: boolean, signal?: AbortSignal) => void;
  onReviewChanged?: (url: string, info: ClickInfo) => void;
  onFileChooser?: (request: FileRequest) => void;
  viewport?: { width: number; height: number };
  dialogs?: "accept" | "dismiss";
  classifyClick?: (
    url: string,
    testId: string | null,
    info: ClickInfo,
    matchOnly: boolean,
    request: ActionRequest,
  ) => "browse" | "granted" | Consequence;
};

function gone(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export function matchesLaunch(row: string, tag: string) {
  const [parent, ...args] = row.trim().split(/\s+/);
  return Number(parent) === process.pid && args.includes(tag);
}

function endChild(pid: number, tag?: string) {
  const info = Bun.spawnSync(
    ["/bin/ps", "-ww", "-p", String(pid), "-o", tag ? "ppid=,command=" : "ppid="],
    { timeout: 500 },
  );
  if (tag && info.exitCode !== 0 && !gone(pid)) throw Error("Cannot verify browser identity");
  const row = info.stdout.toString();
  if (tag ? !matchesLaunch(row, tag) : Number(row) !== process.pid) return false;
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  return true;
}

async function bounded<T>(work: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function confirmedExit(pid: number) {
  for (let i = 0; i < 20 && !gone(pid); i++) await Bun.sleep(20);
  if (!gone(pid)) throw Error("Browser exit unconfirmed");
}

export class Runtime {
  #identities = new Set<string>();
  #previews = new Previews();
  #sessions = new Set<AgentSession>();
  #stop = new AbortController();
  private constructor(
    private browser: Browser,
    private cdp: CDPSession,
    private scheduler: Scheduler,
    readonly pid: number,
    private attach: Awaited<ReturnType<typeof intercept>>,
  ) {}

  static async launch(scheduler = new Scheduler(), tag?: string, timeout = 30000) {
    await registered;
    const browser = await chromium.launch({
      timeout,
      headless: true,
      chromiumSandbox: true,
      args: [
        ...(tag ? [tag] : []),
        "--mute-audio",
        "--disable-audio-output",
        "--disable-audio-input",
      ],
    });
    try {
      const cdp = await browser.newBrowserCDPSession();
      const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");

      const pid = processInfo.find((p) => p.type === "browser")?.id;
      if (!pid) throw new Error("Missing Chromium process");
      return new Runtime(browser, cdp, scheduler, pid, await intercept(cdp));
    } catch (error) {
      await browser.close();
      throw error;
    }
  }

  onDisconnect(listener: () => void) {
    if (this.browser.isConnected()) this.browser.once("disconnected", listener);
    else listener();
  }

  async retire() {
    const closed = await bounded(this.close(), 2400);
    if (closed === null) throw Error("Engine cleanup stalled");
    await confirmedExit(this.pid);
  }

  static async start(scheduler: Scheduler, attempts: 1 | 2 = 1) {
    const limit = attempts === 1 ? 8000 : 2300;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt) await Bun.sleep(200);
      const tag = `--browzer-launch-id=${crypto.randomUUID()}`;
      const pending = Runtime.launch(scheduler, tag, limit - 300);
      const ready = await bounded(
        pending.catch(() => null),
        limit,
      );
      if (ready) return ready;
      void pending.then((runtime) => runtime.close()).catch(() => {});
      // CDP may never return a PID. Recheck direct parent and this launch's unique
      // argument immediately before signalling. Unrelated children are left alone.
      const children = Bun.spawnSync(["/usr/bin/pgrep", "-P", String(process.pid)], {
        timeout: 500,
      });
      if (children.exitCode !== 0 && children.exitCode !== 1)
        throw Error("Cannot verify browser exit");
      for (const id of children.stdout.toString().trim().split(/\s+/)) {
        const pid = Number(id);
        if (pid > 1 && endChild(pid, tag)) await confirmedExit(pid);
      }
    }
    throw Error("Engine unavailable");
  }

  async session(agent: Agent, options: Options = {}, signal?: AbortSignal) {
    const stop = signal ? AbortSignal.any([signal, this.#stop.signal]) : this.#stop.signal;
    return Runtime.createSession(this.scheduler, this, agent, options, stop);
  }

  static async createSession(
    scheduler: Scheduler,
    source: Runtime | HostedDriver,
    agent: Agent,
    options: Options = {},
    stop = new AbortController().signal,
  ) {
    const headless = source instanceof Runtime;
    if (headless && options.shared) throw new Refusal("invalid_request", "Shared requires hosted");
    const start = performance.now();
    stop.throwIfAborted();
    const policy = destinations(options.localOrigins, options.identity?.allowedSites);
    const identity =
      headless && options.identity
        ? await reserve(options.identity, source.#identities)
        : undefined;
    let slot: (() => void) | undefined;
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      await identity?.release();
      slot?.();
    };
    let adapter:
      | (Pick<Adapter, "connect" | "close"> & { testContext?: Adapter["testContext"] })
      | undefined;
    // The hosted pipe can close while the task directory is being created.
    let lost = false;
    let onLost = () => {
      lost = true;
    };
    try {
      slot = await scheduler.tasks.acquire(stop);
      const waited = performance.now() - start;
      stop.throwIfAborted();
      const viewport = options.viewport;
      if (
        viewport &&
        ![viewport.width, viewport.height].every((n) => Number.isInteger(n) && n > 0 && n <= 4096)
      )
        throw new Refusal("invalid_request", "Invalid viewport");
      if (headless) {
        adapter = await playwrightSession(
          source.browser,
          source.cdp,
          source.#previews,
          source.attach,
          policy,
          identity,
          options,
        );
      } else {
        const driver = await source.session(
          options.localOrigins ?? [],
          () => onLost(),
          stop,
          viewport,
          options.shared,
        );
        adapter = {
          connect(_dir, _popup, fail) {
            onLost = fail;
            return driver;
          },
          close: () => driver.close(),
        };
      }
      stop.throwIfAborted();
      const dir = await mkdtemp(join(tmpdir(), "agent-task-"));
      const session = new AgentSession(
        adapter.connect,
        adapter.testContext,
        { ...agent },
        scheduler,
        policy,
        options,
        dir,
        waited,
        () => {
          if (headless) source.#sessions.delete(session);
          return release();
        },
      );
      if (stop.aborted) {
        await session.close();
        stop.throwIfAborted();
      }
      if (headless) source.#sessions.add(session);
      if (lost) onLost();
      return session;
    } catch (error) {
      try {
        await adapter?.close();
      } finally {
        await release();
      }
      throw error;
    }
  }

  async close() {
    this.#stop.abort();
    try {
      await Promise.all([...this.#sessions].map((s) => s.close()));
    } finally {
      await this.closeBrowser();
    }
  }

  private async closeBrowser() {
    // Playwright waits for both child cleanup and pipe disconnect. Either event
    // can be missing even after Chromium exits.
    if ((await bounded(this.browser.close(), 2000)) === null) endChild(this.pid);
  }
}

class AgentTab {
  readonly id = crypto.randomUUID();
  readonly control: Control;
  readonly queue = new Slots(1);
  pending = new AbortController();
  readonly closed = new AbortController();
  needsObservation = false;
  readingMetadata = false;
  releasing = false;
  origin: string | null = null;
  blockedOrigin?: string;
  page!: PageDriver;
  constructor(agent: Agent) {
    this.control = new Control(agent);
  }
}
type ObservationHooks = {
  complete: () => void;
  check: () => void;
  codeOf: (error: unknown) => ErrorCode;
};

export class AgentSession {
  readonly id = crypto.randomUUID();
  #listeners = new Set<() => void>();
  #tabs = new Map<string, AgentTab>();
  #diagnosticsDisabled = false;
  #saved = false;
  #stop = new AbortController();
  #rejected: Review | undefined;
  // The existing review fingerprint binds the target, destination and form values across snapshots.
  #declined = new Map<string, Consequence>();
  #approvals = new Approvals();
  #allowed = new Set<string>();
  #denied = new Set<string>();
  #siteRetry: ActionRequest | undefined;
  #syncing = false;
  #state: TaskState = transition(transition("created", "queued"), "running");
  #closing?: Promise<void>;
  #dispatching = false;
  #reserved: (() => void) | undefined;
  private driver: SessionDriver;
  constructor(
    connect: Adapter["connect"],
    private testContext: (() => BrowserContext) | undefined,
    private agent: Agent,
    private scheduler: Scheduler,
    private allows: DestinationPolicy,
    private options: Options,
    readonly directory: string,
    private queueMs: number,
    private release: () => Promise<void>,
  ) {
    this.driver = connect(
      directory,
      this.#popup.bind(this),
      () => this.#fail(),
      () => this.#stopDiagnosticsOnInput(),
      (page) => this.#ownership(page),
    );
  }

  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: tests only, for independent browser observations.
  private get context() {
    if (!this.testContext) throw Error("No Playwright context");
    return this.testContext();
  }
  get queueWaitMs() {
    return this.queueMs;
  }
  async #acquire(slots: Slots, signal: AbortSignal) {
    const start = performance.now();
    const release = await slots.acquire(signal);
    this.queueMs += performance.now() - start;
    return release;
  }
  get state() {
    return this.#state;
  }
  get allowedOrigins() {
    return [...this.#allowed];
  }
  get pending() {
    return this.#approvals.pending;
  }
  get tabs() {
    return [...this.#tabs.values()].map((t) => ({
      id: t.id,
      sessionId: this.id,
      ownership: t.control.ownership,
      ...(t.blockedOrigin && { blockedOrigin: t.blockedOrigin }),
    }));
  }

  async listTabs() {
    const readable = (tab: AgentTab, generation: number) => {
      const owner = tab.control.ownership;
      return (
        owner.controller !== "human" &&
        owner.controller.id === this.agent.id &&
        owner.generation === generation &&
        !tab.needsObservation &&
        !tab.blockedOrigin &&
        !this.#stop.signal.aborted &&
        (this.#state === "running" ||
          (this.#state === "waiting_approval" && this.pending?.request.tabId !== tab.id))
      );
    };
    const results = new Map<
      string,
      { generation: number; origin: string | null; url: string; title: string }
    >();
    await Promise.all(
      [...this.#tabs.values()].map(async (tab) => {
        const { generation } = tab.control.ownership;
        if (!tab.page.metadata || tab.readingMetadata || !readable(tab, generation)) return;
        const { origin } = tab;
        const read = async () => {
          // Keep at most one outstanding request even if the renderer never answers.
          tab.readingMetadata = true;
          try {
            if (
              origin &&
              ((this.options.shared && !this.#allowed.has(origin)) ||
                !(await this.allows(new URL(origin), true)))
            )
              return;
            if (tab.origin !== origin || !readable(tab, generation)) return;
            const data = await tab.page.metadata?.(generation);
            if (
              !data ||
              (origin ? URL.parse(data.url)?.origin !== origin : data.url !== "about:blank")
            )
              return;
            return { generation, origin, url: data.url, title: data.title };
          } finally {
            tab.readingMetadata = false;
          }
        };
        const data = await bounded(read(), 500).catch(() => null);
        if (data) results.set(tab.id, data);
      }),
    );
    // A takeover can arrive while a different tab is still responding.
    return this.tabs.map((row) => {
      const data = results.get(row.id);
      const tab = this.#tab(row.id);
      return data && data.origin === tab.origin && readable(tab, data.generation)
        ? { ...row, url: data.url, title: data.title }
        : row;
    });
  }

  canReadDuringReview({ tabId, action }: ActionRequest) {
    const pending = this.pending;
    return (
      pending &&
      pending.request.tabId !== tabId &&
      (action.kind === "snapshot" ||
        action.kind === "text" ||
        action.kind === "table" ||
        (action.kind === "wait" && "text" in action))
    );
  }
  #running(check?: () => void, request?: ActionRequest) {
    if (
      (this.#state !== "running" &&
        !(this.#state === "waiting_approval" && request && this.canReadDuringReview(request))) ||
      this.#dispatching ||
      (this.#reserved && this.#reserved !== check)
    )
      throw new Refusal("closed", this.#state);
  }
  #tab(id: string) {
    const tab = this.#tabs.get(id);
    if (!tab) throw new Refusal("closed", "No such tab");
    return tab;
  }

  onTabsChanged(listener: () => void) {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
  #notify() {
    for (const listener of this.#listeners) listener();
  }
  #discardReview(id: string) {
    if (this.#siteRetry?.tabId === id) this.#siteRetry = undefined;
    if (this.#state === "waiting_approval" && this.pending?.request.tabId === id) {
      this.#approvals = new Approvals();
      this.#state = transition(this.#state, "running");
    }
  }
  #events(tab: AgentTab, release: () => void) {
    return (event: PageEvent) => {
      if (event.type === "navigation")
        tab.origin = /^https?:/.test(event.origin) ? event.origin : null;
      else if (event.type === "siteBlocked") {
        if (this.options.shared) tab.blockedOrigin = new URL(event.origin).origin;
      } else if (event.type === "chooser") {
        if (tab.control.ownership.controller !== "human") return;
        if (this.options.onFileChooser)
          this.options.onFileChooser({ tabId: tab.id, ...event.request });
        else
          void tab.page
            .answerFiles(tab.control.ownership.generation, event.request.id, null)
            .catch(() => {});
      } else if (event.type === "lost") this.#fail();
      else {
        tab.closed.abort();
        tab.pending.abort();
        this.#discardReview(tab.id);
        const published = this.#tabs.delete(tab.id);
        release();
        if (published) this.#notify();
      }
    };
  }
  #ownership(page: PageDriver) {
    for (const tab of this.#tabs.values()) if (tab.page === page) return tab.control.ownership;
  }
  #popup(opener: PageDriver, adopt: (receive: (event: PageEvent) => void) => PageDriver) {
    const owner = this.#ownership(opener)?.controller;
    if (!owner) return false;
    const slot =
      (owner === "human" || this.#state === "running") && !this.#stop.signal.aborted
        ? this.scheduler.pages.tryAcquire()
        : undefined;
    if (!slot) {
      if (this.#state === "running") this.#state = transition(this.#state, "paused");
      return false;
    }
    const tab = new AgentTab(owner === "human" ? this.agent : owner);
    tab.page = adopt(this.#events(tab, slot));
    this.#tabs.set(tab.id, tab);
    if (owner === "human") this.transfer(tab.id, "human");
    this.#notify();
    return true;
  }

  resume() {
    if (this.#state !== "paused") throw new Refusal("denied", "Session is not paused");
    const release = this.scheduler.pages.tryAcquire();
    if (!release) throw new Refusal("denied", "No page capacity");
    release();
    this.#state = transition(this.#state, "running");
  }
  open(signal?: AbortSignal) {
    return this.#openPage(signal);
  }
  async #openPage(
    signal?: AbortSignal,
    child?: {
      url: string;
      check: () => void;
      release: () => void;
      open: HostedClickScope["openPopup"];
      agent: Agent;
    },
  ) {
    this.#running();
    const stop = signal ? AbortSignal.any([signal, this.#stop.signal]) : this.#stop.signal;
    const release = child?.release ?? (await this.#acquire(this.scheduler.pages, stop));
    const tab = new AgentTab(child?.agent ?? this.agent);
    try {
      this.#running();
      stop.throwIfAborted();
      const receive = this.#events(tab, release);
      tab.page = child?.open ? await child.open(receive) : await this.driver.openPage(receive);
      if (child) {
        child.check();
        await tab.page.execute(0, { kind: "goto", url: child.url }, child.check, undefined, stop);
        child.check();
        stop.throwIfAborted();
        tab.closed.signal.throwIfAborted();
      }
      this.#running();
      this.#tabs.set(tab.id, tab);
      this.#notify();
      if (signal?.aborted) this.options.onCancelTooLate?.(signal);
      return tab.id;
    } catch (error) {
      if (!tab.closed.signal.aborted) await tab.page?.close().catch(() => {});
      release();
      throw error;
    }
  }
  async #hostedPopup(opener: AgentTab, url: string, scope: HostedClickScope, agent: Agent) {
    const { check, signal, openPopup: open } = scope;
    const destination = new URL(url);
    if (!(await this.allows(destination, true))) return;
    check();
    if (this.options.shared && !this.#allowed.has(destination.origin)) {
      if (destination.protocol === "https:") opener.blockedOrigin = destination.origin;
      return;
    }
    // As with tab_create, hold new work under pressure. The opener occupies a slot.
    if (this.scheduler.pressureHolding()) return;
    const release = this.scheduler.pages.tryAcquire();
    if (!release) {
      this.#state = transition(this.#state, "paused");
      return;
    }
    await this.#openPage(signal, { url, check, release, open, agent });
  }
  origin(id: string) {
    return this.#tab(id).origin;
  }
  download(tabId: string, id: string) {
    return this.#tab(tabId).page.download?.(id);
  }
  reviewSite(request: ActionRequest, { origin, protocol }: URL) {
    if (!this.options.shared) return;
    if (protocol !== "https:" || this.#denied.has(origin))
      throw new Refusal("denied", "Site unavailable");
    if (this.#allowed.has(origin)) return;
    const { tabId, generation } = request;
    this.options.checkSiteReview?.(tabId);
    this.driver.cancelEffects?.();
    this.#siteRetry = request;
    this.#state = transition(this.#state, "waiting_approval");
    this.#approvals.require(
      {
        operation: "site_access",
        agentId: this.agent.id,
        taskId: this.id,
        request: { tabId, generation },
        destination: origin,
        details: "",
      },
      Date.now(),
    );
  }
  async approveSite(review: Extract<Review, { operation: "site_access" }>) {
    if (this.#syncing || !isDeepStrictEqual(this.pending, review))
      throw new Refusal("denied", "Review changed");
    const slot = this.#approvals;
    this.#syncing = true;
    try {
      if (!this.driver.allowOrigin) throw new Refusal("closed", "Missing shared driver");
      await this.driver.allowOrigin(review.destination);
      if (slot !== this.#approvals) throw new Refusal("closed", "Review changed");
      this.#allowed.add(review.destination);
      this.#approvals = new Approvals();
      this.#state = transition(this.#state, "running");
    } catch (error) {
      this.#fail();
      throw error;
    } finally {
      this.#syncing = false;
    }
  }
  reviewExport(review: Extract<Review, { operation: "download_export" }>, retry: boolean) {
    this.#running();
    if (!retry) this.#approvals = new Approvals();
    try {
      this.#approvals.require(review, Date.now());
    } catch (error) {
      if (retry) throw new Refusal("denied", "Export approval expired");
      this.#state = transition(this.#state, "waiting_approval");
      throw error;
    }
  }
  async diagnostics(id: string) {
    const log = await this.#tab(id).page.diagnostics();
    if (this.options.shared) {
      if (!log) throw new Refusal("denied", "Shared sessions show download records only");
      return { console: [], errors: [], network: [], downloads: log.downloads ?? [] };
    }
    if (!log)
      throw new Refusal("denied", "Diagnostics are unavailable after human input in this session");
    return log;
  }
  #stopDiagnosticsOnInput() {
    if (this.#diagnosticsDisabled) return;
    this.#diagnosticsDisabled = true;
    void this.driver.stopDiagnostics().catch(() => this.#fail());
  }
  preview(id: string, options: PreviewOptions, onFrame: FrameHandler) {
    return this.#tab(id).page.preview(options, onFrame);
  }
  async closeTab(id: string) {
    await this.#tab(id).page.close();
  }

  transfer(id: string, owner: Ownership["controller"], observers: Agent[] = []) {
    const tab = this.#tab(id);
    tab.pending.abort();
    tab.pending = new AbortController();
    const previous = tab.control.ownership.controller;
    const generation = tab.control.transfer(owner, observers);
    if (previous === "human") tab.needsObservation = true;
    const update = () => tab.page.setControl(generation, owner === "human");
    const drain = tab.page.releaseInputs;
    const returning = previous === "human" && owner !== "human";
    // Local ownership changes immediately. Only held inputs need the queue.
    const failed = () => {
      if (!tab.closed.signal.aborted) this.#fail();
    };
    if (drain || (!tab.releasing && !returning)) void update().catch(failed);
    if (tab.releasing || returning) {
      tab.releasing = !drain;
      void tab.queue.acquire(this.#stop.signal, true).then(
        async (release) => {
          try {
            await (drain ?? update)();
            if (tab.control.ownership.generation === generation) tab.releasing = false;
          } catch {
            failed();
          } finally {
            release();
          }
        },
        () => {},
      );
    }
    this.#discardReview(id);
    return generation;
  }
  async takeover(id: string) {
    const tab = this.#tab(id);
    // A mouse press can still be waiting for its move. Drain the current human
    // operation before changing generation, while keeping agent takeover immediate.
    if (tab.control.ownership.controller === "human") {
      tab.pending.abort();
      tab.pending = new AbortController();
      const generation = await this.#human(id, undefined, async () => this.transfer(id, "human"));
      return { generation, settled: true };
    }
    const generation = this.transfer(id, "human");
    try {
      const release = await tab.queue.acquire(
        AbortSignal.any([tab.pending.signal, AbortSignal.timeout(2000)]),
        true,
      );
      release();
      return { generation, settled: tab.control.ownership.generation === generation };
    } catch {
      return { generation, settled: false };
    }
  }
  handback(id: string, generation: number) {
    return this.#human(id, generation, async (tab) => {
      const { signal } = tab.pending;
      if (tab.page.releaseInputs) await tab.page.releaseInputs();
      else await tab.page.setControl(generation + 1, false, signal);
      signal.throwIfAborted();
      return this.transfer(id, this.agent);
    });
  }
  async #human<T>(id: string, generation: number | undefined, act: (tab: AgentTab) => Promise<T>) {
    const tab = this.#tab(id);
    const owner = tab.control.ownership;
    if (
      generation !== undefined &&
      (owner.controller !== "human" || owner.generation !== generation)
    )
      throw new Refusal("stale", "Ownership changed");
    if (owner.controller !== "human") throw new Refusal("denied", "Take control first");
    const signal = tab.pending.signal;
    let release: (() => void) | undefined;
    try {
      release = await tab.queue.acquire(AbortSignal.any([signal, AbortSignal.timeout(2000)]), true);
      signal.throwIfAborted();
      return await act(tab);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "outcome_unknown")
        throw error;
      if (signal.aborted) throw new Refusal("stale", "Ownership changed");
      throw error;
    } finally {
      release?.();
    }
  }
  humanInput(id: string, input: HumanInput, generation?: number) {
    return this.#human(id, generation, (tab) =>
      tab.page.humanInput(tab.control.ownership.generation, input, tab.pending.signal),
    );
  }
  answerFiles(
    id: string,
    requestId: string,
    paths: string[] | null,
    generation: number,
    request?: AbortSignal,
  ) {
    return this.#human(id, generation, (tab) => {
      const signal = request ? AbortSignal.any([request, tab.pending.signal]) : tab.pending.signal;
      signal.throwIfAborted();
      return tab.page.answerFiles(generation, requestId, paths, signal);
    });
  }
  reject(review: Review, explicit = true) {
    if (this.#state !== "waiting_approval" || !isDeepStrictEqual(this.pending, review))
      throw new Refusal("denied", "Review changed");
    if (review.operation === "site_access") {
      if (explicit) this.#denied.add(review.destination);
      this.#siteRetry = undefined;
    } else if (review.operation !== "download_export") {
      this.#rejected = this.pending;
      if (explicit)
        this.#declined.set(JSON.stringify([review.agentId, review.details]), review.operation);
    }
    this.#approvals = new Approvals();
    this.#state = transition(this.#state, "running");
  }
  approve(review: Review, expiresAt: number) {
    if (this.#state !== "waiting_approval") throw new Refusal("denied", "No pending review");
    this.#approvals.approve(review, expiresAt);
    this.#state = transition(this.#state, "running");
  }

  // Only run() accepts agent requests. Lifecycle, transfer and approval are trusted host methods.
  async run(
    agent: Agent,
    input: unknown,
    cancel?: AbortSignal,
    beforeEffect?: (info: ClickInfo) => void,
    hooks?: ObservationHooks,
    onBlocked?: (origin: string) => void,
  ) {
    const result = await this.#execute(agent, input, cancel, beforeEffect, hooks, onBlocked);
    // A late abort must preserve the real outcome, especially for approved submissions.
    if (cancel?.aborted) this.options.onCancelTooLate?.(cancel);
    return result;
  }

  async #execute(
    agent: Agent,
    input: unknown,
    cancel?: AbortSignal,
    beforeEffect?: (info: ClickInfo) => void,
    hooks?: ObservationHooks,
    onBlocked?: (origin: string) => void,
  ) {
    const parsed = actionRequest.safeParse(input);
    if (!parsed.success) throw new Refusal("invalid_request", parsed.error.message);
    const { observe, since, ...request } = parsed.data;
    const { tabId, generation, action } = request;
    const tab = this.#tab(tabId);
    const { page } = tab;
    const textWait = action.kind === "wait" && "text" in action;
    const mode =
      ["snapshot", "text", "table", "screenshot"].includes(action.kind) || textWait
        ? "read"
        : "browse";
    const check = () => {
      cancel?.throwIfAborted();
      this.#running(check, request);
      if (textWait) this.options.checkWait?.(request);
      tab.control.check(agent, generation, mode);
      if (tab.needsObservation && action.kind !== "snapshot")
        throw new Refusal("stale", "Observe after handback");
      if (policy(mode, true) !== "allow") throw new Refusal("denied", mode);
    };
    check();
    const signal = cancel ? AbortSignal.any([cancel, tab.pending.signal]) : tab.pending.signal;
    const done = await this.#acquire(tab.queue, signal);
    delete tab.blockedOrigin;
    const cleanup: (() => Promise<void>)[] = [];
    const defer = (dispose: () => Promise<void>) => cleanup.push(dispose);
    const scope: HostedClickScope = { check, defer, signal };
    const snapshot = async (
      read: Extract<typeof action, { kind: "snapshot" }>,
      guard?: () => void,
    ) => {
      const result = await page.execute(generation, read, guard, undefined, guard && signal, {
        agent: agent.id,
        generation,
        since: read.since ?? since,
      });
      guard?.();
      tab.control.observed(agent, generation);
      const owner = tab.control.ownership.controller;
      if (owner !== "human" && owner.id === agent.id) tab.needsObservation = false;
      return result;
    };
    const execute = async () => {
      check();
      if (mode === "browse" && this.#siteRetry) {
        if (!isDeepStrictEqual(this.#siteRetry, request))
          throw new Refusal("denied", "Retry the reviewed action");
        this.#siteRetry = undefined;
      }
      switch (action.kind) {
        case "goto":
          if (!(await this.allows(new URL(action.url), true)))
            throw new Refusal("denied", "Destination blocked");
          check();
          this.reviewSite(request, new URL(action.url));
          break;
        case "wait":
          if (textWait) {
            // A text read may still be pending in the driver at timeout or takeover.
            // Release the queue promptly and never use a late result.
            const end = new AbortController();
            const polling = AbortSignal.any([signal, end.signal]);
            const stopped = new Promise<void>((resolve) =>
              polling.addEventListener("abort", () => resolve(), { once: true }),
            );
            const poll = async () => {
              for (;;) {
                polling.throwIfAborted();
                check();
                const value = await page.execute(
                  generation,
                  { kind: "text", poll: true },
                  check,
                  undefined,
                  polling,
                );
                polling.throwIfAborted();
                check();
                if (typeof value === "string" && value.includes(action.text) !== !!action.absent)
                  return true;
                await delay(250, undefined, { signal: polling });
              }
            };
            try {
              const met = await bounded(Promise.race([poll(), stopped]), action.timeoutMs ?? 5000);
              signal.throwIfAborted();
              return { met: met === true };
            } finally {
              end.abort();
            }
          }
          await delay(action.ms, undefined, { signal: tab.closed.signal }).catch(() => {
            // Closing a page interrupts the wait independently of caller cancellation.
            throw Error("Page closed");
          });
          return;
        case "text": {
          // Both drivers mask private values before we apply the offset.
          const { offset, ...read } = action;
          const value = await page.execute(generation, read, check, undefined, signal);
          return typeof value === "string" ? value.slice(offset) : value;
        }
        case "snapshot":
          return snapshot(action);
        case "screenshot": {
          const image = await page.execute(
            generation,
            action,
            check,
            () => this.#acquire(this.scheduler.screenshots, signal),
            signal,
          );
          tab.control.check(agent, generation, "read");
          return image;
        }
      }
      if (action.kind !== "click" && action.kind !== "submit" && action.kind !== "drag")
        return await page.execute(generation, action as DriverAction, check, undefined, signal);
      if (action.kind === "drag" && action.from === action.to)
        throw new Refusal("invalid_request", "Choose two different refs");
      const ref =
        action.kind === "drag" || (action.kind === "click" && action.offset) ? action : action.ref;
      const info = await page.inspectClick(generation, ref, scope, action.kind === "submit");
      const { url, testId, destination, details } = info;
      if (info.ambiguous && !this.options.classifyClick)
        throw new Refusal("denied", "Ambiguous activation target");
      check();
      if (!(await this.allows(new URL(destination), true)))
        throw new Refusal("denied", "Destination blocked");
      check();
      if ((info.link || info.submits) && new URL(destination).origin !== info.site)
        this.reviewSite(request, new URL(destination));
      const declined = this.#declined.get(JSON.stringify([agent.id, details]));
      const match =
        this.options.classifyClick?.(url, testId, info, !!declined, request) ?? "submit";
      if (
        this.#rejected?.agentId === agent.id &&
        isDeepStrictEqual(this.#rejected.request, request)
      ) {
        this.#rejected = undefined;
        if (match !== "granted") throw new Refusal("denied", "Action rejected");
      }
      const operation = match === "granted" && declined ? declined : match;
      if (operation === "browse") {
        await page.activate(generation, ref, undefined, check, scope);
        return;
      }
      let dispatched = false;
      const beforeDispatch = () => {
        check();
        beforeEffect?.(info);
        this.driver.cancelEffects?.();
        this.#reserved = undefined;
        dispatched = this.#dispatching = true;
      };
      try {
        if (operation === "granted") {
          // A grant must not leave a previous one-shot approval reusable.
          this.#approvals = new Approvals();
          // Exclude sibling actions while the adapter resolves the granted target.
          this.#reserved = check;
          await page.activate(generation, ref, undefined, beforeDispatch, scope);
        } else {
          const review = {
            taskId: this.id,
            agentId: agent.id,
            request,
            operation,
            destination: info.maskedDestination ?? destination,
            details,
            actionLabel: info.name.slice(0, 160),
          };
          this.#approvals.require(review, Date.now());
          try {
            this.options.onApprovalConsumed?.(info.nameMasked !== false, cancel);
          } catch {
            // A reporting failure must not interrupt an already authorized attempt.
          }
          if (!info.link && !info.submits) this.#reserved = check;
          const result = await page.activate(
            generation,
            ref,
            {
              details,
              destination,
              method: info.method,
              ...(action.kind === "submit" && { submit: true }),
            },
            beforeDispatch,
            scope,
          );
          if (result) {
            // A remote check after the write can still require fresh approval.
            if (dispatched) dispatched = this.#dispatching = false;
            check();
            const current = result.changed;
            this.options.onReviewChanged?.(current.url, current);
            const refreshed = {
              ...review,
              destination: current.maskedDestination ?? current.destination,
              details: current.details,
              actionLabel: current.name.slice(0, 160),
            };
            this.#approvals.require(refreshed, Date.now());
          }
        }
        // Playwright can resolve a click when browser loss ends its navigation wait.
        if (dispatched) this.#stop.signal.throwIfAborted();
      } catch (error) {
        if (error instanceof Error && "dispatched" in error && error.dispatched === false)
          throw error;
        if (dispatched && !(error instanceof DestinationChanged)) {
          this.#fail();
          throw new Refusal("outcome_unknown", "Click result lost");
        }
        if (error instanceof Refusal && error.code === "approval_required") {
          this.driver.cancelEffects?.();
          this.#state = transition(this.#state, "waiting_approval");
        }
        throw error;
      } finally {
        if (this.#reserved === check) this.#reserved = undefined;
        if (dispatched) this.#dispatching = false;
      }
    };

    // The dispatch has a known outcome before the optional read begins. Keep the
    // same queue slot, including while the host records completion.
    const observePage = async (): Promise<ObservedResult> => {
      hooks?.complete();
      const guard = () => {
        signal.throwIfAborted();
        hooks?.check();
        this.#running();
        tab.control.check(agent, generation, "read");
        if (policy("read", true) !== "allow") throw new Refusal("denied", "read");
      };
      // Some drivers cannot interrupt an in-flight snapshot. Discard late results
      // and let the original request deadline release the queue.
      const stopped = Promise.withResolvers<never>();
      const abort = () => stopped.reject(signal.reason);
      try {
        guard();
        signal.addEventListener("abort", abort, { once: true });
        const read = snapshot({ kind: "snapshot" }, guard);
        const value = await Promise.race([read, stopped.promise]);
        return { actionResult: null, observation: snapshotResult.parse(value) };
      } catch (error) {
        return {
          actionResult: null,
          observation: null,
          observationError:
            hooks?.codeOf(error) ?? (signal.aborted ? "cancelled" : "action_failed"),
        };
      } finally {
        signal.removeEventListener("abort", abort);
      }
    };
    try {
      const result = await execute();
      // A reviewed click has finished dispatching. A refused child must never
      // turn the opener's successful action into a retryable failure.
      if (action.kind === "click" && scope.popup)
        await this.#hostedPopup(tab, scope.popup, scope, agent).catch(() => {});
      return observe ? await observePage() : result;
    } finally {
      for (const dispose of cleanup) await dispose().catch(() => {});
      if (tab.blockedOrigin) onBlocked?.(tab.blockedOrigin);
      done();
    }
  }

  async saveIdentity() {
    if (!this.driver.saveIdentity) throw new Refusal("denied", "No session identity");
    this.#stop.signal.throwIfAborted();
    await this.driver.saveIdentity();
    this.#saved = true;
  }

  #fail() {
    if (this.#stop.signal.aborted) return;
    this.#state = transition(this.#state, this.#dispatching ? "outcome_unknown" : "failed");
    void this.close();
    // Context loss can follow the last page close, or happen with no tabs at all.
    this.#notify();
  }

  close() {
    if (!this.#closing) {
      this.driver.cancelEffects?.();
      this.#stop.abort();
      for (const tab of this.#tabs.values()) tab.pending.abort();
      if (this.#state !== "failed" && this.#state !== "outcome_unknown")
        this.#state = transition(this.#state, this.#dispatching ? "outcome_unknown" : "cancelled");
      const save =
        this.#state === "cancelled" &&
        this.driver.saveIdentity &&
        (!this.options.identity?.provisional || this.#saved)
          ? this.driver.saveIdentity()
          : Promise.resolve();
      this.#closing = save
        .finally(() => this.driver.close())
        .finally(async () => {
          try {
            await rm(this.directory, { recursive: true, force: true });
          } finally {
            await this.release();
          }
        });
    }
    return this.#closing;
  }
}
