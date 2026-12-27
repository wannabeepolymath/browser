import { lstatSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Approvals, Control, policy, Refusal, Scheduler, Slots, transition } from "@pool/core";
import {
  type Agent,
  actionRequest,
  type Consequence,
  type Ownership,
  type Review,
  type TaskState,
} from "@pool/protocol";
import {
  type Browser,
  type BrowserContext,
  type CDPSession,
  chromium,
  type FileChooser,
  type Page,
} from "playwright-core";
import { contain, downloads } from "./containment";
import {
  DestinationChanged,
  type DestinationPolicy,
  destinations,
  expectNavigation,
  intercept,
} from "./destinations";
import { diagnostics } from "./diagnostics";
import { reserve } from "./identity";
import { clearMenu, type FileRequest, type HumanInput, sendInput } from "./input";
import { type ClickInfo, capture, Elements, redact, registered } from "./page";
import { type FrameHandler, type PreviewOptions, Previews } from "./preview";

export type { Diagnostics } from "./diagnostics";
export type { FileRequest, HumanInput, SelectOption } from "./input";
export type { ClickInfo } from "./page";
export type { FrameHandler, PreviewFrame, PreviewOptions } from "./preview";
export { DestinationChanged };
export type Options = {
  localOrigins?: readonly string[];
  identity?: { profileDir: string; allowedSites: readonly string[]; provisional?: boolean };
  onCancelTooLate?: (signal: AbortSignal) => void;
  onReviewChanged?: (url: string, info: ClickInfo) => void;
  onFileChooser?: (request: FileRequest) => void;
  viewport?: { width: number; height: number };
  dialogs?: "accept" | "dismiss";
  classifyClick?: (
    url: string,
    testId: string | null,
    info: ClickInfo,
    matchOnly: boolean,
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
      const tag = `--pool-launch-id=${crypto.randomUUID()}`;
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
    const start = performance.now();
    stop.throwIfAborted();
    const policy = destinations(options.localOrigins, options.identity?.allowedSites);
    const identity =
      options.identity && (await reserve(options.identity.profileDir, this.#identities));
    let slot: (() => void) | undefined;
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      await identity?.release();
      slot?.();
    };
    let context: BrowserContext | undefined;
    try {
      slot = await this.scheduler.tasks.acquire(stop);
      const waited = performance.now() - start;
      stop.throwIfAborted();
      const viewport = options.viewport;
      if (
        viewport &&
        ![viewport.width, viewport.height].every((n) => Number.isInteger(n) && n > 0 && n <= 4096)
      )
        throw new Refusal("invalid_request", "Invalid viewport");
      context = await this.browser.newContext({
        ...(viewport && { viewport }),
        ...(await identity?.load()),
        acceptDownloads: false,
        // Fetch interception is keyed by frame, which cannot cover worker-originated requests.
        serviceWorkers: "block",
      });
      const writable = new Set<Page>();
      const clipboard = await contain(
        context,
        options.dialogs ?? "dismiss",
        (page) => writable.has(page),
        policy,
      );
      stop.throwIfAborted();
      const dir = await mkdtemp(join(tmpdir(), "agent-task-"));
      const session = new AgentSession(
        context,
        this.cdp,
        clipboard,
        writable,
        { ...agent },
        this.scheduler,
        this.#previews,
        this.attach,
        policy,
        identity,
        options,
        dir,
        waited,
        () => {
          this.#sessions.delete(session);
          return release();
        },
      );
      if (stop.aborted) {
        await session.close();
        stop.throwIfAborted();
      }
      this.#sessions.add(session);
      return session;
    } catch (error) {
      try {
        await context?.close();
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
  readonly elements: Elements;
  readonly diagnostics?: ReturnType<typeof diagnostics>;
  readonly queue = new Slots(1);
  readonly keys = new Set<string>();
  readonly buttons = new Set<"left" | "middle" | "right">();
  pending = new AbortController();
  needsObservation = false;
  chooser: { id: string; chooser: FileChooser } | undefined;
  constructor(
    readonly page: Page,
    agent: Agent,
    collectDiagnostics: boolean,
  ) {
    this.control = new Control(agent);
    this.elements = new Elements(page);
    if (collectDiagnostics)
      this.diagnostics = diagnostics(page, () => this.control.ownership.controller !== "human");
  }
  async releaseInputs() {
    for (const key of this.keys) {
      await this.page.keyboard.up(key);
      this.keys.delete(key);
    }
    for (const button of this.buttons) {
      await this.page.mouse.up({ button });
      this.buttons.delete(button);
    }
  }
}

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
  #state: TaskState = transition(transition("created", "queued"), "running");
  #closing?: Promise<void>;
  #dispatching = false;
  constructor(
    private context: BrowserContext,
    private cdp: CDPSession,
    private clipboard: Awaited<ReturnType<typeof contain>>,
    private writable: Set<Page>,
    private agent: Agent,
    private scheduler: Scheduler,
    private previews: Previews,
    private attach: Awaited<ReturnType<typeof intercept>>,
    private allows: DestinationPolicy,
    private identity: Awaited<ReturnType<typeof reserve>> | undefined,
    private options: Options,
    readonly directory: string,
    private queueMs: number,
    private release: () => Promise<void>,
  ) {
    context.on("close", () => this.#fail());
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
  get pending() {
    return this.#approvals.pending;
  }
  get tabs() {
    return [...this.#tabs.values()].map((t) => ({
      id: t.id,
      sessionId: this.id,
      ownership: t.control.ownership,
    }));
  }

  #running() {
    if (this.#state !== "running" || this.#dispatching) throw new Refusal("closed", this.#state);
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
    if (this.#state === "waiting_approval" && this.pending?.request.tabId === id) {
      this.#approvals = new Approvals();
      this.#state = transition(this.#state, "running");
    }
  }
  #track(page: Page, release: () => void, owner: Ownership["controller"]) {
    const tab = new AgentTab(
      page,
      owner === "human" ? this.agent : owner,
      !this.#diagnosticsDisabled,
    );
    if (owner === "human") tab.control.transfer("human");
    else this.writable.add(page);
    page.on("filechooser", async (chooser) => {
      if (tab.control.ownership.controller !== "human" || !this.options.onFileChooser) {
        void chooser.setFiles([]).catch(() => {});
        return;
      }
      const id = crypto.randomUUID();
      tab.chooser = { id, chooser };
      const accept = await chooser
        .element()
        .getAttribute("accept")
        .catch(() => null);
      if (tab.chooser?.id !== id || page.isClosed()) return;
      const extensions = (accept ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => /^\.[a-z0-9]+$/i.test(s))
        .map((s) => s.slice(1));
      this.options.onFileChooser({ tabId: tab.id, id, multiple: chooser.isMultiple(), extensions });
    });
    page.on("framenavigated", () => {
      tab.chooser = undefined;
    });
    this.#tabs.set(tab.id, tab);
    page.once("close", () => {
      tab.pending.abort();
      this.#discardReview(tab.id);
      this.#tabs.delete(tab.id);
      this.writable.delete(page);
      release();
      this.#notify();
    });
    page.once("crash", () => this.#fail());
    page.on("popup", (popup) => {
      const owner = tab.control.ownership.controller;
      const slot =
        (owner === "human" || this.#state === "running") && !this.#stop.signal.aborted
          ? this.scheduler.pages.tryAcquire()
          : undefined;
      if (slot) {
        void this.attach(popup, this.allows).catch(() => popup.close().catch(() => {}));
        this.#track(popup, slot, owner);
      } else {
        void popup.close().catch(() => {});
        if (this.#state === "running") this.#state = transition(this.#state, "paused");
      }
    });
    this.#notify();
    return tab.id;
  }

  resume() {
    if (this.#state !== "paused") throw new Refusal("denied", "Session is not paused");
    const release = this.scheduler.pages.tryAcquire();
    if (!release) throw new Refusal("denied", "No page capacity");
    release();
    this.#state = transition(this.#state, "running");
  }
  async open(signal?: AbortSignal) {
    this.#running();
    const stop = signal ? AbortSignal.any([signal, this.#stop.signal]) : this.#stop.signal;
    const release = await this.#acquire(this.scheduler.pages, stop);
    let page: Page | undefined;
    try {
      this.#running();
      stop.throwIfAborted();
      page = await this.context.newPage();
      await downloads(this.cdp, await this.attach(page, this.allows), this.directory);
      this.#running();
      const id = this.#track(page, release, this.agent);
      if (signal?.aborted) this.options.onCancelTooLate?.(signal);
      return id;
    } catch (error) {
      await page?.close().catch(() => {});
      release();
      throw error;
    }
  }
  origin(id: string) {
    const url = new URL(this.#tab(id).page.url());
    return /^https?:$/.test(url.protocol) ? url.origin : null;
  }
  diagnostics(id: string) {
    const log = this.#tab(id).diagnostics?.read();
    if (!log)
      throw new Refusal("denied", "Diagnostics are unavailable after human input in this session");
    return log;
  }
  #stopDiagnosticsOnInput() {
    if (this.#diagnosticsDisabled) return;
    this.#diagnosticsDisabled = true;
    for (const tab of this.#tabs.values()) tab.diagnostics?.stop();
  }
  preview(id: string, options: PreviewOptions, onFrame: FrameHandler) {
    const tab = this.#tab(id);
    return this.previews.start(
      tab.page,
      options,
      () => tab.control.ownership.controller === "human",
      onFrame,
    );
  }
  async closeTab(id: string) {
    await this.#tab(id).page.close();
  }

  transfer(id: string, owner: Ownership["controller"], observers: Agent[] = []) {
    const tab = this.#tab(id);
    tab.pending.abort();
    tab.pending = new AbortController();
    tab.elements.reset();
    clearMenu(tab.page);
    if (tab.control.ownership.controller === "human") {
      tab.needsObservation = true;
      // A synchronous host transfer must queue cleanup ahead of the agent's first action.
      if (owner !== "human") {
        void tab.queue.acquire(this.#stop.signal, true).then(
          async (release) => {
            try {
              await tab.releaseInputs();
            } catch {
              this.#fail();
            } finally {
              release();
            }
          },
          () => {},
        );
      }
    }
    tab.chooser = undefined;
    if (owner === "human") this.writable.delete(tab.page);
    else this.writable.add(tab.page);
    const generation = tab.control.transfer(owner, observers);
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
      await tab.releaseInputs();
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
      if (signal.aborted) throw new Refusal("stale", "Ownership changed");
      throw error;
    } finally {
      release?.();
    }
  }
  humanInput(id: string, input: HumanInput, generation?: number) {
    return this.#human(id, generation, async (tab) => {
      const { signal } = tab.pending;
      if (input.kind === "keyDown" || input.kind === "text" || input.kind === "paste")
        await tab.elements.markInput();
      signal.throwIfAborted();
      const result = await sendInput(tab.page, input, () => {
        signal.throwIfAborted();
        this.#stopDiagnosticsOnInput();
      });
      if (input.kind === "keyDown") tab.keys.add(input.key);
      if (input.kind === "keyUp") tab.keys.delete(input.key);
      if (input.kind === "down") tab.buttons.add(input.button ?? "left");
      if (input.kind === "up") tab.buttons.delete(input.button ?? "left");
      return result;
    });
  }
  answerFiles(id: string, requestId: string, paths: string[] | null, generation: number) {
    return this.#human(id, generation, async (tab) => {
      if (tab.chooser?.id !== requestId) throw new Refusal("stale", "File chooser expired");
      const { chooser } = tab.chooser;
      if (
        paths &&
        (!paths.length ||
          (!chooser.isMultiple() && paths.length > 1) ||
          paths.some((p) => !isAbsolute(p) || !lstatSync(p, { throwIfNoEntry: false })?.isFile()))
      )
        throw new Refusal("invalid_request", "Choose individual files");
      await chooser.setFiles(paths ?? []);
      if (tab.chooser?.id === requestId) tab.chooser = undefined;
      if (paths) {
        this.#stopDiagnosticsOnInput();
        // A change handler can already have navigated away from the edited document.
        await tab.elements.markInput(chooser.element()).catch(() => {});
      }
    });
  }
  reject(review: Review, explicit = true) {
    if (this.#state !== "waiting_approval" || !isDeepStrictEqual(this.pending, review))
      throw new Refusal("denied", "Review changed");
    this.#rejected = this.pending;
    if (explicit)
      this.#declined.set(JSON.stringify([review.agentId, review.details]), review.operation);
    this.#approvals = new Approvals();
    this.#state = transition(this.#state, "running");
  }
  approve(review: Review, expiresAt: number) {
    if (this.#state !== "waiting_approval") throw new Refusal("denied", "No pending review");
    this.#approvals.approve(review, expiresAt);
    this.#state = transition(this.#state, "running");
  }

  // Only run() accepts agent requests. Lifecycle, transfer and approval are trusted host methods.
  async run(agent: Agent, input: unknown, cancel?: AbortSignal) {
    const result = await this.#execute(agent, input, cancel);
    // A late abort must preserve the real outcome, especially for approved submissions.
    if (cancel?.aborted) this.options.onCancelTooLate?.(cancel);
    return result;
  }

  async #execute(agent: Agent, input: unknown, cancel?: AbortSignal) {
    const parsed = actionRequest.safeParse(input);
    if (!parsed.success) throw new Refusal("invalid_request", parsed.error.message);
    const { tabId, generation, action } = parsed.data;
    const tab = this.#tab(tabId);
    const { page, elements } = tab;
    const mode = ["snapshot", "text", "screenshot"].includes(action.kind) ? "read" : "browse";
    const check = () => {
      cancel?.throwIfAborted();
      this.#running();
      tab.control.check(agent, generation, mode);
      if (tab.needsObservation && action.kind !== "snapshot")
        throw new Refusal("stale", "Observe after handback");
      if (policy(mode, true) !== "allow") throw new Refusal("denied", mode);
    };
    check();
    const signal = cancel ? AbortSignal.any([cancel, tab.pending.signal]) : tab.pending.signal;
    const done = await this.#acquire(tab.queue, signal);
    try {
      check();
      switch (action.kind) {
        case "goto":
          if (!(await this.allows(new URL(action.url), true)))
            throw new Refusal("denied", "Destination blocked");
          check();
          await page.goto(action.url);
          return;
        case "back":
          await page.goBack();
          return;
        case "forward":
          await page.goForward();
          return;
        case "reload":
          await page.reload();
          return;
        case "wait":
          await page.waitForTimeout(action.ms);
          return;
        case "snapshot": {
          const snapshot = await elements.snapshot(action.ref);
          tab.control.observed(agent, generation);
          const owner = tab.control.ownership.controller;
          if (owner !== "human" && owner.id === agent.id) tab.needsObservation = false;
          return snapshot;
        }
      }
      const node = action.ref ? await elements.get(action.ref) : undefined;
      try {
        check();
        switch (action.kind) {
          case "text": {
            const text = node ? await node.innerText() : await page.innerText("body");
            return redact(text, await elements.privateValues());
          }
          case "scroll":
            if (node) await node.evaluate((el, { x, y }) => el.scrollBy(x, y), action);
            else await page.evaluate(({ x, y }) => window.scrollBy(x, y), action);
            return;
          case "screenshot": {
            const release = await this.#acquire(this.scheduler.screenshots, signal);
            try {
              check();
              if ((await elements.privateValues()).length)
                throw new Refusal("denied", "Private fields are still populated");
              check();
              const image = await capture(page, action, node);
              tab.control.check(agent, generation, "read");
              return image;
            } finally {
              release();
            }
          }
        }
        if (!node) throw new Refusal("stale", "Missing target");
        switch (action.kind) {
          case "paste":
            return await elements.paste(node, this.clipboard());
          case "fill":
            return await node.fill(action.value);
          case "select":
            await node.selectOption(action.value);
            return;
          case "hover":
            return await node.hover();
          case "click": {
            const info = await elements.clickTarget(node, action.ref);
            const { area, url, testId, destination, details } = info;
            if (info.ambiguous && !this.options.classifyClick)
              throw new Refusal("denied", "Ambiguous activation target");
            check();
            if (!(await this.allows(new URL(destination), true)))
              throw new Refusal("denied", "Destination blocked");
            check();
            const declined = this.#declined.get(JSON.stringify([agent.id, details]));
            const match = this.options.classifyClick?.(url, testId, info, !!declined) ?? "submit";
            if (
              this.#rejected?.agentId === agent.id &&
              isDeepStrictEqual(this.#rejected.request, parsed.data)
            ) {
              this.#rejected = undefined;
              if (match !== "granted") throw new Refusal("denied", "Action rejected");
            }
            const operation = match === "granted" && declined ? declined : match;
            // Image-map areas have no layout box of their own.
            const activate = () => (area ? node.dispatchEvent("click") : node.click());
            if (operation === "browse") return await activate();
            let navigation: ReturnType<typeof expectNavigation> | undefined;
            try {
              if (operation === "granted") {
                // A grant must not leave a previous one-shot approval reusable.
                this.#approvals = new Approvals();
              } else {
                const review = {
                  taskId: this.id,
                  agentId: agent.id,
                  request: parsed.data,
                  operation,
                  destination,
                  details,
                  actionLabel: info.name.slice(0, 160),
                };
                this.#approvals.require(review, Date.now());
                if (info.link || info.submits) {
                  const frame = await node.ownerFrame();
                  check();
                  if (!area) await node.hover();
                  const current = await elements.clickTarget(node, action.ref);
                  check();
                  if (current.details !== details || current.destination !== destination) {
                    this.options.onReviewChanged?.(current.url, current);
                    const refreshed = {
                      ...review,
                      destination: current.destination,
                      details: current.details,
                      actionLabel: current.name.slice(0, 160),
                    };
                    this.#approvals.require(refreshed, Date.now());
                  }
                  if (frame === page.mainFrame())
                    navigation = expectNavigation(page, destination, info.method);
                }
              }
            } catch (error) {
              if (error instanceof Refusal && error.code === "approval_required")
                this.#state = transition(this.#state, "waiting_approval");
              throw error;
            }
            this.#dispatching = true;
            try {
              await activate();
              // Playwright can resolve a click when browser loss ends its navigation wait.
              this.#stop.signal.throwIfAborted();
            } catch {
              if (!navigation?.guard.refused) {
                this.#fail();
                throw new Refusal("outcome_unknown", "Click result lost");
              }
            } finally {
              navigation?.clear();
              this.#dispatching = false;
            }
            if (navigation?.guard.refused) throw new DestinationChanged();
          }
        }
      } finally {
        await node?.dispose().catch(() => {});
      }
    } finally {
      done();
    }
  }

  async saveIdentity() {
    if (!this.identity) throw new Refusal("denied", "No session identity");
    this.#stop.signal.throwIfAborted();
    await this.identity.save(this.context);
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
      this.#stop.abort();
      for (const tab of this.#tabs.values()) tab.pending.abort();
      if (this.#state !== "failed" && this.#state !== "outcome_unknown")
        this.#state = transition(this.#state, this.#dispatching ? "outcome_unknown" : "cancelled");
      const save =
        this.#state === "cancelled" &&
        this.identity &&
        (!this.options.identity?.provisional || this.#saved)
          ? this.identity.save(this.context)
          : Promise.resolve();
      this.#closing = save
        .finally(() => this.context.close())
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
