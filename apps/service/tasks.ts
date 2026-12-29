import { rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  type AgentSession,
  type ClickInfo,
  type HostedDriver,
  type HumanInput,
  type IdentitySecrets,
  Runtime,
} from "@browzer/browser-runtime";
import { Refusal, type Scheduler, transition } from "@browzer/core";
import type {
  ActionRequest,
  Agent,
  ErrorCode,
  ErrorDetails,
  Input,
  LoginMode,
  Operation,
  Output,
  ServiceEvent,
  Task,
  TaskEvent,
  TaskState,
} from "@browzer/protocol";
import { agentText } from "@browzer/protocol";
import type { Identity, Store, StoredApproval } from "@browzer/storage";
import { destinations } from "../../packages/browser-runtime/destinations";
import { canvasAdvice } from "../../packages/browser-runtime/driver";

import { stageUpload } from "../desktop/upload";
import { exportTypes, filename, publish, verify } from "./download";
import { grants } from "./grants";
import { classifyClick } from "./policy";

export class Fault extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly details: ErrorDetails = {},
  ) {
    super(code);
  }
}
export function codeOf(error: unknown): ErrorCode {
  if (error instanceof Fault) return error.code;
  if (error instanceof Refusal) {
    switch (error.code) {
      case "denied":
        return "permission_denied";
      case "stale":
        return "stale_snapshot";
      case "closed":
        return "cancelled";
      default:
        return error.code;
    }
  }
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  return error instanceof Error && error.name === "AbortError" ? "cancelled" : "action_failed";
}

export type Principal = { agent: Agent; human: boolean };
const uuid = () => crypto.randomUUID();
export function grantableOrigin(frameUrl: string, info: ClickInfo) {
  return !info.ambiguous &&
    new URL(frameUrl).origin === info.site &&
    new URL(info.destination).origin === info.site
    ? info.site
    : null;
}
const defaultMode = "private";
// ponytail: fixed 15-minute threshold and six-hour ceiling. Make these owner settings if needed.
const idlePressureMs = 15 * 60_000;
const idleCeilingMs = 6 * 60 * 60_000;

function login(input: Input<"session_create">, resolve: (profile: string) => string) {
  const selected = input.profile ?? input.identity ?? input.identityId;
  const mode = input.mode ?? (selected ? "profile" : defaultMode);
  if (selected && mode !== "profile")
    throw new Fault("invalid_request", {
      message: `${mode} mode cannot be combined with profile, identity or identityId.`,
    });
  const ids = [input.profile && resolve(input.profile), input.identity, input.identityId].filter(
    Boolean,
  );
  const identityId = ids[0] ?? null;
  if (new Set(ids).size > 1)
    throw new Fault("invalid_request", {
      message: "profile, identity and identityId must refer to the same saved identity.",
    });
  if (mode === "profile" && !identityId)
    throw new Fault("invalid_request", {
      message:
        "profile mode requires a saved name or UUID in profile, or a UUID in identity or identityId.",
    });
  return { mode, identityId };
}

type Live = {
  lastRequest: number;
  readonly mode: LoginMode;
  browser: AgentSession;
  engine: Output<"session_list">[number]["engine"];
  generations: Map<string, number>;
  suggestions: Map<string, { generation: number; name: string }>;
  statusWaits: Set<() => void>;
  task: Task;
  review?: StoredApproval;
  exporting?: AbortController;
  grantableOrigin: string | null;
  pausedBy?: "agent" | "human";
  graceExpired?: boolean;
  inFlight: number;
  identityId: string | null;
  humanOnly: boolean;
  activity: Set<string>;
};
type Context = { principal: Principal; signal: AbortSignal };
type Handlers = {
  [K in Exclude<
    Operation,
    "events_subscribe" | "service_shutdown" | "preview_subscribe" | "preview_unsubscribe"
  >]: (input: Input<K>, ctx: Context) => unknown;
};

export async function createHost(
  store: Store,
  directory: string,
  approvalMs: number,
  notify: (e: ServiceEvent) => void,
  connections: () => number,
  track: (work: Promise<void>) => void,
  scheduler: Scheduler,
  secrets: IdentitySecrets,
  hosted?: HostedDriver,
  downloads?: string,
  idleNow = Date.now,
  watching = (_tabId: string) => false,
  registration: (id: string) => { connected: boolean; resumeUntil?: number } | undefined = () =>
    undefined,
) {
  const { limits } = scheduler;
  let runtime: Runtime | undefined = await Runtime.start(scheduler);
  let engine: Output<"status">["engine"] = "running";
  let retiring = Promise.resolve(true);
  let starting: Promise<Runtime> | undefined;
  let closing = false;

  function setEngine(state: typeof engine) {
    if (engine === state || closing) return;
    engine = state;
    notify({ type: "engine", state, at: Date.now() });
  }
  function watch(owner: Runtime) {
    owner.onDisconnect(() => {
      if (closing || runtime !== owner) return;
      runtime = undefined;
      setEngine("stopped");
      retiring = owner.retire().then(
        () => true,
        () => {
          setEngine("failed");
          return false;
        },
      );
    });
  }
  watch(runtime);
  function recover() {
    starting ??= restart().finally(() => {
      starting = undefined;
    });
    return starting;
  }
  async function restart() {
    if (engine === "failed" || closing) throw new Fault("engine_unavailable");
    setEngine("starting");
    try {
      if (!(await retiring) || closing) throw new Fault("engine_unavailable");
      const next = await Runtime.start(scheduler, 2);
      runtime = next;
      watch(next);
      if (runtime !== next || closing) throw new Fault("engine_unavailable");
      setEngine("running");
      return next;
    } catch {
      setEngine("failed");
      throw new Fault("engine_unavailable");
    }
  }
  const live = new Map<string, Live>();
  // One hint per reclaimed session, scoped to the connection and dropped on disconnect.
  type Hint = { mode: LoginMode; tabs: string[] };
  const reclaimed = new WeakMap<Agent, Map<string, Hint>>();
  const holds = new Set<Principal>();
  let admitting = 0;
  const permissions = grants(store, notify);
  const late = new WeakSet<AbortSignal>();
  const unmaskedApprovals = new WeakSet<AbortSignal>();
  const opening = new Set<string>();
  let stop = new AbortController();

  function removeIdentity(id: string) {
    if (/^[0-9a-f-]{36}$/.test(id))
      rmSync(join(directory, "profiles", id), { recursive: true, force: true });
    store.identities.delete(id);
  }
  function discardDrafts() {
    for (const i of store.identities.list()) if (i.provisional && !held(i.id)) removeIdentity(i.id);
  }
  discardDrafts();

  function event(task: Task, fields: Partial<TaskEvent> = {}, liveOnly?: Partial<TaskEvent>) {
    const e: TaskEvent = {
      type: "state",
      taskId: task.id,
      at: Date.now(),
      state: task.state,
      ...fields,
    };
    store.events.append(e);
    notify(liveOnly ? { ...e, ...liveOnly } : e);
  }
  function change(task: Task, state: TaskState, message?: string) {
    if (task.state === state) return;
    task.state = transition(task.state, state);
    store.tasks.update(task.id, state, state === "completed" ? message : undefined);
    event(task, message ? { message } : {});
  }
  // Recovery belongs to the store. Paused and queued tasks retain their state.
  const inactive = ["paused", "human_controlled", "created", "queued", "recovering"];
  for (const task of store.tasks.list()) {
    if (inactive.includes(task.state) || task.state === "outcome_unknown")
      event(task, { operation: "restart" });
  }
  for (const a of store.approvals.list()) {
    if (a.status === "pending" || a.status === "approved") store.approvals.update(a.id, "denied");
  }

  function active(s: Live, id: string) {
    s.activity.delete(id);
    s.activity.add(id);
  }
  function sync(s: Live, tabs = s.browser.tabs) {
    const current = new Map<string, number>(tabs.map((t) => [t.id, t.ownership.generation]));
    for (const tabId of s.generations.keys()) {
      if (!current.has(tabId)) {
        s.activity.delete(tabId);
        s.suggestions.delete(tabId);
        if (store.tabs.delete(tabId)) event(s.task, { operation: "tab_close", tabId });
      }
    }
    for (const t of tabs) {
      const old = s.generations.get(t.id);
      if (old === undefined) {
        store.tabs.create(t);
        active(s, t.id);
        event(s.task, {
          operation: "tab_create",
          tabId: t.id,
          human: t.ownership.controller === "human",
        });
      } else if (old !== t.ownership.generation) store.tabs.update(t.id, t.ownership);
    }
    if (s.review && !current.has(s.review.review.request.tabId)) reviewStatus(s, "denied");
    s.generations = current;
    // Decisions, transfers and closure all sync the session before returning.
    for (const check of s.statusWaits) check();
    return tabs;
  }
  function humanControlled(tabs: AgentSession["tabs"]) {
    return tabs.some((t) => t.ownership.controller === "human");
  }
  function checkClose(s: Live, ctx: Context) {
    if (!ctx.principal.human && humanControlled(s.browser.tabs)) throw new Fault("not_owner");
  }
  function suspension(s: Live, tabs = s.browser.tabs) {
    return s.pausedBy ? "paused" : humanControlled(tabs) ? "human_controlled" : undefined;
  }
  function state(s: Live) {
    if (!live.has(s.task.id)) return;
    const tabs = sync(s);
    const current = s.browser.state;
    const next = suspension(s, tabs) ?? current;
    if (s.task.state === next) return;
    if (
      next === "waiting_approval" ||
      s.task.state === "paused" ||
      (s.task.state === "human_controlled" && next === "outcome_unknown")
    )
      change(s.task, "running");
    change(s.task, next);
  }
  function missing(code: "session_not_found" | "tab_not_found", id: string, ctx?: Context) {
    const ids = ctx && reclaimed.get(ctx.principal.agent);
    const hint =
      code === "session_not_found"
        ? ids?.get(id)
        : ids && [...ids.values()].find((h) => h.tabs.includes(id));
    if (!hint) return new Fault(code);
    const data = hint.mode === "private" ? " Private browsing data was discarded." : "";
    return new Fault(code, {
      message: `This session was closed after being idle.${data} Do not retry this call. Start a new session.`,
    });
  }
  function touch(s: Live, ctx?: Context) {
    if (ctx && !ctx.principal.human) s.lastRequest = idleNow();
    return s;
  }
  function session(id: string, ctx?: Context) {
    const s = live.get(id);
    if (
      !s ||
      (ctx && (s.task.agent.id !== ctx.principal.agent.id || (s.humanOnly && !ctx.principal.human)))
    )
      throw missing("session_not_found", id, ctx);
    return touch(s, ctx);
  }
  function tab(id: string, ctx?: Context) {
    for (const s of live.values()) {
      if (
        ctx &&
        (s.task.agent.id !== ctx.principal.agent.id || (s.humanOnly && !ctx.principal.human))
      )
        continue;
      const t = s.browser.tabs.find((t) => t.id === id);
      if (t) return { s: touch(s, ctx), t };
    }
    throw missing("tab_not_found", id, ctx);
  }
  async function controlStatus(
    { tabId, afterGeneration, waitMs }: Input<"control_status">,
    ctx: Context,
  ) {
    const { s, t } = tab(tabId, ctx);
    const last = afterGeneration ?? t.ownership.generation;
    if (!waitMs || t.ownership.generation > last) return t.ownership;
    await waitFor(s, ctx.signal, waitMs, () => {
      const generation = s.generations.get(tabId);
      return generation === undefined || generation > last;
    });
    return tab(tabId, ctx).t.ownership;
  }
  async function waitFor(s: Live, signal: AbortSignal, ms: number, ready: () => boolean) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(finish, ms);
      function check() {
        if (ready()) finish();
      }
      function finish() {
        clearTimeout(timer);
        s.statusWaits.delete(check);
        signal.removeEventListener("abort", finish);
        resolve();
      }
      s.statusWaits.add(check);
      signal.addEventListener("abort", finish);
    });
    signal.throwIfAborted();
  }
  function running(s: Live, request?: ActionRequest) {
    state(s);
    if (s.task.state === "waiting_approval") {
      if (request && s.browser.canReadDuringReview(request)) return;
      throw new Fault("approval_required", { approvalId: s.review?.id });
    }
    if (s.task.state !== "running") throw new Fault("session_paused");
  }
  function info(s: Live) {
    state(s);
    return {
      id: s.task.id,
      task: s.task,
      identityId: s.identityId,
      mode: s.mode,
      engine: s.engine,
    };
  }
  function reviewStatus(
    s: Live,
    status: StoredApproval["status"],
    decision: TaskEvent["reviewDecision"] = "cancelled",
  ) {
    const a = s.review;
    if (!a) return;
    // Consuming or invalidating an already allowed action isn't a second decision.
    const reviewDecision = a.status === "pending" ? decision : undefined;
    a.status = status;
    store.approvals.update(a.id, status);
    event(s.task, { operation: `approval_${status}`, approvalId: a.id, reviewDecision });
    if (status !== "approved" || a.review.operation === "site_access") delete s.review;
  }
  function transfer(s: Live, tabId: string) {
    s.browser.transfer(tabId, s.task.agent);
    return transferred(s, tabId, "handback");
  }
  function transferred(s: Live, tabId: string, operation: string) {
    if (s.review?.review.request.tabId === tabId) reviewStatus(s, "denied");
    if (operation === "handback") s.suggestions.delete(tabId);
    event(s.task, { operation, tabId });
    state(s);
    return tab(tabId).t.ownership;
  }
  async function takeover({ tabId }: Input<"takeover">) {
    const { s, t } = tab(tabId);
    cancelExport(s);
    const pending = s.browser.takeover(tabId);
    if (t.ownership.controller === "human") await pending;
    active(s, tabId);
    const owner = transferred(s, tabId, "takeover");
    return { ...owner, ...(await pending) };
  }
  function reject(s: Live, a: StoredApproval, reason: "rejected" | "expired" | "cancelled") {
    const explicit =
      reason === "rejected" || (reason === "expired" && a.review.operation === "site_access");
    if (a.status === "pending") s.browser.reject(a.review, explicit);
    reviewStatus(s, "denied", reason);
    state(s);
  }
  function expire(s: Live) {
    const a = s.review;
    if (a && a.expiresAt <= Date.now()) reject(s, a, "expired");
  }
  function checkReservation(s: Live, tabId: string) {
    expire(s);
    const a = s.review;
    if (a?.status === "approved" && a.review.request.tabId !== tabId)
      throw new Fault("approval_required", { approvalId: a.id });
  }
  function cancelExport(s: Live) {
    s.exporting?.abort();
    if (s.review && ["download_export", "site_access"].includes(s.review.review.operation))
      reject(s, s.review, "cancelled");
  }
  function pause(s: Live, human = false, disconnected = false) {
    // CLI commands disconnect between requesting site access or an export and using the decision.
    const review = s.review?.review;
    const keep =
      disconnected &&
      (review?.operation === "site_access" || review?.operation === "download_export")
        ? review.request.tabId
        : undefined;
    if (!keep) cancelExport(s);
    // Neither an agent pause nor a disconnect can replace a human pause.
    s.pausedBy = human ? "human" : (s.pausedBy ?? "agent");
    if (s.inFlight) {
      for (const t of s.browser.tabs)
        if (t.id !== keep && t.ownership.controller !== "human") transfer(s, t.id);
    }
    state(s);
  }
  function closeIfExpired(s: Live) {
    if (s.graceExpired && (s.humanOnly || !humanControlled(s.browser.tabs))) return close(s);
  }
  async function close(s: Live, completed = false, message?: string) {
    if (!live.delete(s.task.id)) return;
    s.exporting?.abort();
    reviewStatus(s, "denied");
    const closing = s.browser.close();
    sync(s, []);
    const result = s.browser.state;
    if (result === "outcome_unknown" && s.task.state === "human_controlled")
      change(s.task, "running");
    if (result === "outcome_unknown" || result === "failed") change(s.task, result);
    else change(s.task, completed ? "completed" : "cancelled", message);
    try {
      await closing;
    } finally {
      store.sessions.release(s.task.id);
      if (s.identityId && store.identities.get(s.identityId)?.provisional)
        removeIdentity(s.identityId);
    }
  }
  function owned(agent: Agent) {
    return [...live.values()].filter((s) => s.task.agent.id === agent.id);
  }
  function stopTask(task: Task) {
    const s = live.get(task.id);
    if (s) return close(s);
    if (inactive.includes(task.state)) change(task, "cancelled");
  }
  async function stopAll() {
    stop.abort(new Fault("cancelled"));
    stop = new AbortController();
    await Promise.all(store.tasks.list().map(stopTask));
    discardDrafts();
  }
  const stopKey = "emergencyStopped";
  let emergencyStopped = store.settings.get(stopKey)?.value === "true";
  function persistStop(stopped: boolean) {
    const value = String(stopped);
    if (!store.settings.update(stopKey, value)) store.settings.create(stopKey, value);
  }
  // Finish cancellation if the last process exited just after persisting the stop.
  if (emergencyStopped) await stopAll();

  function idleSessions(age: number) {
    const cutoff = idleNow() - age;
    return [...live.values()].filter((s) => {
      if (
        emergencyStopped ||
        s.lastRequest > cutoff ||
        s.humanOnly ||
        s.pausedBy === "human" ||
        s.inFlight || // Includes download exports through publication.
        registration(s.task.agent.id)?.connected === false
      )
        return false;
      const tabs = s.browser.tabs;
      if (humanControlled(tabs) || tabs.some((t) => watching(t.id))) return false;
      expire(s);
      return !s.review; // Includes open site requests and approved, unused actions.
    });
  }
  function closeIdle(s: Live, pressure = false) {
    const ids = reclaimed.get(s.task.agent) ?? new Map<string, Hint>();
    reclaimed.set(s.task.agent, ids);
    ids.set(s.task.id, { mode: s.mode, tabs: s.browser.tabs.map((t) => t.id) });
    return close(
      s,
      false,
      pressure
        ? "Closed after being idle to make room for another agent."
        : "Closed after being idle.",
    );
  }
  async function sweepIdle() {
    await Promise.all(idleSessions(idleCeilingMs).map((s) => closeIdle(s)));
  }
  const sweep = setInterval(() => track(sweepIdle()), 60_000);

  function requestApproval(s: Live, review: StoredApproval["review"], tabId: string): never {
    reviewStatus(s, "denied");
    const expiresAt = Date.now() + approvalMs;
    const a: StoredApproval = { id: uuid(), review, status: "pending", expiresAt };
    // Keep the runtime's exact review unchanged for approval and rejection.
    const grantableOrigin = review.operation === "download_export" ? null : s.grantableOrigin;
    const displayReview = { ...review, grantableOrigin };
    const action = "action" in review.request ? review.request.action : undefined;
    if (action?.kind === "click" && action.offset) {
      const [text, digest] = JSON.parse(review.details);
      const { x, y } = action.offset;
      const point = `Canvas click at ${x}, ${y} CSS px from the padding box’s top-left`;
      displayReview.details = JSON.stringify([`${point}\n${text}`, digest]);
    }
    store.approvals.create({ ...a, review: displayReview });
    s.review = a;
    event(s.task, { operation: "approval_request", approvalId: a.id, tabId });
    throw new Fault("approval_required", { approvalId: a.id });
  }
  function checkVerification(info: ClickInfo, shared: boolean) {
    const operation = classifyClick(info, shared);
    if (operation === "browse") return;
    // A blank popup has an opaque origin. In that case use the checked web destination.
    const site = info.site === "null" ? new URL(info.destination).origin : info.site;
    if (store.verifications.blocks(site, operation))
      throw new Fault("pending_verification", {
        message: `An earlier ${operation} on ${site} may or may not have gone through. The owner must check it before this can be tried again. Do not retry; tell your user.`,
      });
    return { site, operation };
  }
  async function run(input: ActionRequest, ctx: Context, onBlocked: (origin: string) => void) {
    const { observe, since: _, ...reviewed } = input;
    const { action, tabId, generation } = input;
    const { s, t } = tab(tabId, ctx);
    if (t.ownership.controller === "human") throw new Fault("not_owner");
    if (generation !== t.ownership.generation) throw new Fault("stale_snapshot");
    expire(s);
    running(s, input);
    active(s, tabId);
    const consequential =
      action.kind === "click" || action.kind === "submit" || action.kind === "drag";
    const approved =
      consequential &&
      s.review?.status === "approved" &&
      isDeepStrictEqual(s.review.review.request, reviewed)
        ? s.review
        : undefined;
    const id = uuid();
    // Keep awaited text, typed values and navigation query strings out of action history.
    const request =
      action.kind === "snapshot"
        ? { ...reviewed, action: { kind: action.kind, ...(action.ref && { ref: action.ref }) } }
        : "value" in action
          ? { ...reviewed, action: { ...action, value: "" } }
          : action.kind === "goto"
            ? { ...reviewed, action: { ...action, url: new URL(action.url).origin } }
            : action.kind === "wait" && "text" in action
              ? { ...reviewed, action: { ...action, text: "…" } }
              : reviewed;
    store.actions.create({
      id,
      taskId: s.task.id,
      request,
      // A grant can authorize the action after this durable write.
      consequential,
    });
    if (!store.actions.dispatch(id)) throw new Fault("cancelled");
    const fields = { operation: "action_run", actionId: id, tabId, kind: action.kind };
    s.suggestions.delete(tabId);
    event(s.task, fields);
    s.inFlight++;
    let effect: ReturnType<typeof checkVerification>;
    let actionOrigin: string | undefined;
    const current = () =>
      live.has(s.task.id) &&
      s.browser.tabs.some((t) => t.id === tabId && t.ownership.generation === generation);
    const checkObservation = () => {
      if (emergencyStopped) throw new Fault("emergency_stopped");
      ctx.signal.throwIfAborted();
      if (!live.has(s.task.id)) throw new Fault("cancelled");
      if (s.pausedBy) throw new Fault("session_paused");
      if (!current()) throw new Fault("not_owner");
      running(s);
      if (effect && store.verifications.blocks(effect.site, effect.operation))
        throw new Fault("pending_verification");
    };
    const complete = (current: boolean) => {
      const detail: Partial<TaskEvent> = {};
      if (current && effect) {
        detail.consequence = effect.operation;
        detail.actionOrigin = actionOrigin;
      }
      if (current && action.kind === "goto") {
        const origin = s.browser.origin(tabId);
        const host = origin && URL.parse(origin)?.hostname;
        if (host && host.length <= 253) detail.host = host;
      }
      if (current && action.kind === "click" && approved && unmaskedApprovals.has(ctx.signal)) {
        const label = "actionLabel" in approved.review && approved.review.actionLabel;
        if (typeof label === "string") {
          const clean = label
            .replace(/[\p{Cc}\p{Cf}]/gu, "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 80);
          if (clean) detail.controlLabel = clean;
        }
      }
      // ponytail: one approval dispatches at most one click. Chromium may retry its HTTP
      // request, so guaranteeing one site-side effect needs site-declared idempotency.
      store.actions.recordOutcome(id, "completed");
      event(s.task, { ...fields, ...detail, outcome: "completed" });
    };
    try {
      const result = await s.browser.run(
        s.task.agent,
        input,
        ctx.signal,
        (info) => {
          // Another session may have lost its result while this driver prepared the click.
          effect = checkVerification(info, s.mode === "shared");
          if (effect) {
            // Verification can fall back to the destination. Only label the actual page.
            const page = URL.parse(info.site);
            if (page && /^https?:$/.test(page.protocol)) actionOrigin = page.origin;
            store.verifications.stage(id, { ...effect, description: info.name.slice(0, 160) });
          }
        },
        observe && { complete: () => complete(current()), check: checkObservation, codeOf },
        onBlocked,
      );
      if (late.has(ctx.signal)) event(s.task, { ...fields, operation: "cancel_too_late" });
      if (observe) {
        // The action is already durable. Ownership can also change during driver cleanup.
        try {
          checkObservation();
          return result;
        } catch (error) {
          return { actionResult: null, observation: null, observationError: codeOf(error) };
        }
      }
      const owned = current();
      if (result !== undefined && !owned) throw new Fault("not_owner");
      complete(owned);
      return Buffer.isBuffer(result) ? { base64: result.toString("base64") } : (result ?? null);
    } catch (error) {
      const code =
        s.browser.state === "outcome_unknown"
          ? "outcome_unknown"
          : error instanceof Refusal &&
              error.code === "closed" &&
              ctx.signal.reason instanceof Fault
            ? ctx.signal.reason.code
            : codeOf(error);
      store.actions.recordOutcome(id, {
        code: code === "outcome_unknown" ? code : error instanceof Refusal ? error.code : "closed",
        message: code,
      });
      event(s.task, { ...fields, outcome: code });
      if (error instanceof Fault && code === "approval_required") throw error;
      const review = s.browser.pending;
      if (code === "approval_required" && review && live.has(s.task.id)) {
        requestApproval(s, review, tabId);
      }
      if (s.browser.state === "failed" || s.browser.state === "outcome_unknown") await close(s);
      if (action.kind === "click" && action.offset && code === "invalid_request")
        throw new Fault(code, { message: canvasAdvice });
      if (action.kind === "table" && code === "invalid_request")
        throw new Fault(code, { message: "The referenced element is not a table." });
      if (code === "pending_verification") throw error;
      throw new Fault(code);
    } finally {
      s.inFlight--;
      state(s);
    }
  }

  // Count opening sessions even before engine recovery or profile reservation takes a slot.
  function admit(slots: Scheduler["tasks"]) {
    if (holds.size)
      throw new Fault("busy", {
        message: "Browzer is restarting for an update. Try again in a minute.",
      });
    const occupied = slots === scheduler.tasks ? live.size + admitting > 0 : slots.occupied;
    if (scheduler.pressureHolding() && occupied)
      throw new Fault("busy", {
        message: "Browzer is holding new agent work while this Mac is busy. Try again in a minute.",
      });
    const release = slots.tryAcquire();
    if (!release) {
      // After a preset reduction, don't end work if freeing one slot can't admit the caller.
      if (slots === scheduler.tasks && live.size + admitting === limits.tasks) {
        const [oldest] = idleSessions(idlePressureMs).sort((a, b) => a.lastRequest - b.lastRequest);
        if (oldest) return oldest;
      }
      throw new Fault("busy", {
        capacity:
          slots === scheduler.tasks ? { resource: "sessions", limit: limits.tasks } : undefined,
      });
    }
    release();
  }

  function held(id: string) {
    return opening.has(id) || store.sessions.list().some((s) => s.held && s.identityId === id);
  }
  function canUseProfile(agentId: string, identity: Identity) {
    return (
      !identity.provisional &&
      (!identity.allowedAgents.length || identity.allowedAgents.includes(agentId)) &&
      store.grants.lookup(agentId, "identity", identity.id).length > 0
    );
  }
  function resolveProfile(agentId: string, profile: string) {
    if (/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(profile)) return profile;
    const matches = store.identities.named(profile).filter((i) => canUseProfile(agentId, i));
    if (matches.length === 1 && matches[0]) return matches[0].id;
    // Keep quoted control characters and large legacy duplicate sets within the RPC error limit.
    const name = JSON.stringify(profile);
    const message = matches.length
      ? `Saved profile ${name} is ambiguous. Choose an ID: ${matches.map((i) => i.id).join(", ")}.`
      : `No saved profile named ${name} is available to this agent.`;
    throw new Fault("invalid_request", {
      message:
        message.length <= 512
          ? message
          : matches.length
            ? "Saved profile name is ambiguous. Use profile_list to choose an ID."
            : "No saved profile with that name is available to this agent.",
    });
  }
  async function create(input: Input<"session_create">, ctx: Context, humanOnly = false) {
    const { dialogs, viewport, localOrigins } = input;
    const agent = ctx.principal.agent;
    const { mode, identityId } = login(input, (profile) => resolveProfile(agent.id, profile));
    const shared = mode === "shared";
    const engine = input.engine ?? (shared ? "hosted" : "headless");
    if (shared) {
      if (localOrigins?.length)
        throw new Fault("invalid_request", {
          message:
            "Shared sessions do not support localOrigins. Use a private session for pages on this machine.",
        });
      if (engine !== "hosted" || dialogs === "accept") throw new Fault("invalid_request");
      if (!hosted?.available)
        throw new Fault("mode_unavailable", {
          message: "Open Browzer to use your sign-ins, then try again.",
        });
    }
    let owner: Pick<Runtime, "session"> | undefined;
    if (engine === "hosted") {
      if (mode === "profile")
        throw new Fault("invalid_request", {
          message: "The hosted engine does not support profile mode. Use headless.",
        });
      if (!hosted?.available) throw new Fault("engine_unavailable");
      if (dialogs === "accept") throw new Fault("invalid_request");
      owner = { session: Runtime.createSession.bind(Runtime, scheduler, hosted) };
    }
    const identity = identityId ? store.identities.get(identityId) : null;
    const signal = AbortSignal.any([ctx.signal, stop.signal]);
    const idle = admit(scheduler.tasks);
    if (identityId) {
      if (!identity || (!humanOnly && !canUseProfile(agent.id, identity)))
        throw new Fault("permission_denied");
      if (held(identityId)) throw new Fault("busy");
      opening.add(identityId);
    }
    // No yield since admit(). Count even while recovering the engine or opening a profile.
    admitting++;
    try {
      if (idle) {
        destinations(localOrigins); // Reject invalid origins before closing another session.
        try {
          await closeIdle(idle, true);
        } catch {
          throw new Fault("busy", { capacity: { resource: "sessions", limit: limits.tasks } });
        }
      }
      let s: Live;
      owner ??= runtime ?? (await recover());
      signal.throwIfAborted();
      const browser = await owner.session(
        agent,
        {
          shared,
          checkSiteReview: (tabId) => checkReservation(s, tabId),
          dialogs: dialogs ?? "dismiss",
          localOrigins: localOrigins ?? [],
          ...(viewport && { viewport }),
          ...(identity && { identity: { ...identity, secrets } }),
          // Taking over a sibling tab also suspends reads across this session.
          checkWait: (request) => running(s, request),
          onCancelTooLate: (signal) => late.add(signal),
          onApprovalConsumed: (nameMasked, signal) => {
            if (signal && !nameMasked) unmaskedApprovals.add(signal);
            reviewStatus(s, "consumed");
          },
          onReviewChanged: (url, info) => {
            s.grantableOrigin = shared ? null : grantableOrigin(url, info);
          },
          onFileChooser: ({ tabId, id, multiple, extensions, fileOrigin }) => {
            const suggestion = s.suggestions.get(tabId);
            s.suggestions.delete(tabId);
            const generation = s.generations.get(tabId);
            if (generation === undefined) return;
            event(
              task,
              { operation: "file_chooser", tabId, requestId: id, multiple, extensions },
              {
                fileOrigin,
                suggestedFile: suggestion?.generation === generation ? suggestion.name : undefined,
              },
            );
          },
          classifyClick: (url, _id, info, matchOnly, request) => {
            const effect = checkVerification(info, shared);
            if (!effect) return "browse";
            // Check after inspection and before spending a grant or replacing a review.
            checkReservation(s, request.tabId);
            const { operation: op } = effect;
            const origin = shared ? null : grantableOrigin(url, info);
            // The runtime enters waiting_approval synchronously before another click can classify.
            s.grantableOrigin = origin;
            // Even a newly issued grant must not skip the retry's exact facts check.
            if (!origin || isDeepStrictEqual(s.review?.review.request, request)) return op;
            if (!matchOnly) {
              if (!permissions.use(agent.id, op, origin)) return op;
              reviewStatus(s, "denied");
              return "granted";
            }
            // Report a match without consuming a grant that cannot authorize this action.
            if (!store.grants.lookup(agent.id, op, origin).length) return op;
            s.grantableOrigin = null;
            return "granted";
          },
        },
        signal,
      );
      const task: Task = { id: browser.id, agent, state: "created" };
      if (input.objective) task.objective = agentText(input.objective);
      try {
        signal.throwIfAborted();
        if (browser.state === "failed") throw new Fault("engine_unavailable");
        if (identity && !humanOnly && !permissions.use(agent.id, "identity", identity.id))
          throw new Fault("permission_denied");
        store.tasks.createWithSession(task, humanOnly, identityId);
        if (identity) store.identities.touch(Date.now(), identity.id);
        event(task);
        change(task, "queued");
        change(task, "running");
        s = {
          lastRequest: idleNow(),
          task,
          browser,
          engine,
          grantableOrigin: null,
          generations: new Map(),
          suggestions: new Map(),
          statusWaits: new Set(),
          activity: new Set(),
          inFlight: 0,
          identityId,
          mode,
          humanOnly,
        };
        live.set(task.id, s);
        browser.onTabsChanged(() => {
          if (browser.state === "failed" || browser.state === "outcome_unknown") track(close(s));
          else state(s);
        });
        return s;
      } catch (error) {
        await browser.close();
        store.sessions.release(task.id);
        throw error;
      }
    } finally {
      admitting--;
      if (identityId) opening.delete(identityId);
    }
  }
  const handlers = {
    service_preset({ preset }) {
      scheduler.setPreset(preset);
    },
    service_hold({ hold }, { principal }) {
      if (hold) holds.add(principal);
      else holds.delete(principal);
      return { sessions: live.size + admitting };
    },
    verification_resolve(input) {
      const resolved = store.verifications.resolve(input);
      if (!resolved) throw new Fault("invalid_request");
      notify(resolved);
    },
    status: (_, { principal }) => ({
      ...(principal.human && { verifications: store.verifications.list() }),
      healthy: true,
      availableModes: hosted?.available ? ["private", "profile", "shared"] : ["private", "profile"],
      defaultMode,
      emergencyStopped,
      hostedAvailable: hosted?.available ?? false,
      engine,
      pid: process.pid,
      preset: scheduler.preset,
      pressureHolding: scheduler.pressureHolding(),
      limits,
      counts: {
        connections: connections(),
        sessions: live.size,
        tabs: [...live.values()].reduce((n, s) => n + s.browser.tabs.length, 0),
      },
    }),
    agents_list: () =>
      store.agents.list().map((a) => ({ ...a, ...(registration(a.id) ?? { connected: false }) })),
    agent_usage: ({ days }) => store.agents.usage(days),
    tasks_list: () =>
      store.tasks.list().map((task) => {
        const s = live.get(task.id);
        const id = s && [...s.activity].at(-1);
        return { ...task, currentOrigin: s && id ? s.browser.origin(id) : null };
      }),
    events_list: ({ taskId, from, until }) => store.events.list(taskId, from, until),
    async stop_task({ taskId }) {
      const task = store.tasks.get(taskId);
      if (task) await stopTask(task);
    },
    stop_all: stopAll,
    async emergency_stop() {
      // Fail closed even if storage fails. Only reopen admission after a durable resume.
      emergencyStopped = true;
      try {
        persistStop(true);
      } finally {
        await stopAll();
      }
    },
    emergency_resume() {
      persistStop(false);
      emergencyStopped = false;
    },
    async session_create(input, ctx) {
      return info(await create(input, ctx));
    },
    async identity_open({ url, ...input }, ctx) {
      const s = await create(input, ctx, true);
      try {
        admit(scheduler.pages);
        const tabId = await s.browser.open(ctx.signal);
        await s.browser.run(
          s.task.agent,
          { tabId, generation: 0, action: { kind: "goto", url } },
          ctx.signal,
        );
        await takeover({ tabId });
        return { session: info(s), tab: tab(tabId).t };
      } catch (error) {
        await close(s);
        throw error;
      }
    },
    async identity_save({ sessionId }) {
      const s = session(sessionId);
      await s.browser.saveIdentity();
      if (s.identityId) store.identities.save(s.identityId);
    },
    session_list: (_, ctx) =>
      (ctx.principal.human
        ? [...live.values()]
        : owned(ctx.principal.agent).filter((s) => !s.humanOnly)
      ).map((s) => ({
        ...info(s),
        ...(ctx.principal.human && { allowedOrigins: s.browser.allowedOrigins }),
      })),
    session_status: ({ sessionId }, ctx) => info(session(sessionId, ctx)),
    session_pause({ sessionId }, ctx) {
      const s = session(sessionId, ctx.principal.human ? undefined : ctx);
      pause(s, ctx.principal.human);
      return info(s);
    },
    session_resume({ sessionId }, ctx) {
      const s = session(sessionId, ctx.principal.human ? undefined : ctx);
      if (s.pausedBy === "human" && !ctx.principal.human) throw new Fault("permission_denied");
      if (s.browser.state === "paused") s.browser.resume();
      delete s.pausedBy;
      expire(s);
      return info(s);
    },
    session_close({ sessionId }, ctx) {
      const s = session(sessionId, ctx.principal.human ? undefined : ctx);
      checkClose(s, ctx);
      return close(s);
    },
    async tab_create({ sessionId }, ctx) {
      const s = session(sessionId, ctx);
      running(s);
      admit(scheduler.pages);
      const id = await s.browser.open(ctx.signal);
      if (s.pausedBy) {
        await s.browser.closeTab(id);
        throw new Fault("cancelled");
      }
      return tab(id, ctx).t;
    },
    async tab_list({ sessionId, details }, ctx) {
      const s = session(sessionId, ctx.principal.human ? undefined : ctx);
      const hidden = () => emergencyStopped || suspension(s);
      if (!details || ctx.principal.human || hidden()) return s.browser.tabs;
      const tabs = await s.browser.listTabs();
      return hidden() ? s.browser.tabs : tabs;
    },
    async tab_close({ tabId }, ctx) {
      const { s } = tab(tabId, ctx.principal.human ? undefined : ctx);
      checkClose(s, ctx);
      if (!ctx.principal.human && (s.pausedBy || s.browser.state !== "paused")) running(s);
      await s.browser.closeTab(tabId);
      state(s);
      await closeIfExpired(s);
    },
    async action_run(input, ctx) {
      let blockedOrigin: string | undefined;
      try {
        const actionResult = await run(input, ctx, (origin) => {
          blockedOrigin = origin;
        });
        return blockedOrigin ? { actionResult, blockedOrigin } : actionResult;
      } catch (error) {
        if (blockedOrigin && error instanceof Fault) error.details.blockedOrigin = blockedOrigin;
        throw error;
      }
    },
    async download_export({ approvalId, ...request }, ctx) {
      const { tabId, generation, downloadId } = request;
      const { s, t } = tab(tabId, ctx);
      if (t.ownership.controller === "human") throw new Fault("not_owner");
      if (t.ownership.generation !== generation) throw new Fault("stale_snapshot");
      expire(s);
      running(s);
      const file = s.browser.download(tabId, downloadId);
      if (!downloads || !file || s.inFlight || !/^[-a-f0-9]+$/i.test(file.guid))
        throw new Fault("permission_denied");
      const { bytes, origin, guid } = file;
      const checkOrigin = () => {
        if (s.mode === "shared" && !s.browser.allowedOrigins.includes(origin))
          throw new Fault("permission_denied");
      };
      checkOrigin();
      const directory =
        s.engine === "hosted" ? "directory" in file && file.directory : s.browser.directory;
      if (typeof directory !== "string") throw new Fault("permission_denied");
      const path = join(directory, guid);
      verify(path, bytes);
      let name: string;
      try {
        name = filename(file.name);
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        throw new Fault("permission_denied", {
          message: `This file type cannot be exported. Allowed: ${exportTypes.join(", ")}.`,
        });
      }
      const review = {
        operation: "download_export" as const,
        agentId: s.task.agent.id,
        taskId: s.task.id,
        request,
        actionLabel: name,
        details: `${bytes} bytes`,
        destination: origin,
      };
      if (!approvalId) checkReservation(s, tabId);
      const a = s.review;
      if (
        a?.id !== approvalId ||
        (a && (a.status !== "approved" || !isDeepStrictEqual(a.review, review)))
      )
        throw new Fault("permission_denied");
      try {
        s.browser.reviewExport(review, !!approvalId);
      } catch (error) {
        if (codeOf(error) !== "approval_required") {
          if (a) reviewStatus(s, "denied");
          throw error;
        }
        state(s);
        requestApproval(s, review, tabId);
      }
      reviewStatus(s, "consumed");
      s.inFlight++;
      s.exporting = new AbortController();
      const signal = AbortSignal.any([ctx.signal, s.exporting.signal]);
      const record = (outcome: TaskEvent["outcome"], savedName?: string) =>
        event(s.task, { operation: "download_export", tabId, approvalId, outcome, savedName });
      try {
        const result = await publish(downloads, path, name, bytes, signal, () => {
          checkOrigin();
          if (!s.browser.tabs.some((t) => t.id === tabId && t.ownership.generation === generation))
            throw new Fault("cancelled");
          if (!isDeepStrictEqual(file, s.browser.download(tabId, downloadId)))
            throw new Fault("permission_denied");
        });
        record("completed", result.name);
        return result;
      } catch (error) {
        const code = signal.aborted ? "cancelled" : codeOf(error);
        record(code);
        throw new Fault(code);
      } finally {
        delete s.exporting;
        s.inFlight--;
      }
    },
    diagnostics({ tabId }, ctx) {
      const { s, t } = tab(tabId, ctx);
      if (t.ownership.controller === "human") throw new Fault("not_owner");
      return s.browser.diagnostics(tabId);
    },
    async human_input({ tabId, input, generation }) {
      const { s } = tab(tabId);
      const result = await s.browser.humanInput(tabId, input as HumanInput, generation);
      if (s.generations.has(tabId)) active(s, tabId);
      return result;
    },
    async files_answer({ tabId, requestId, paths, generation, fileId }, ctx) {
      const { s, t } = tab(tabId);
      let staged: string | undefined;
      if (fileId) {
        if (t.ownership.controller !== "human" || generation !== t.ownership.generation)
          throw new Fault("stale_snapshot");
        if (paths?.length !== 1 || !paths[0]) throw new Fault("invalid_request");
        staged = await stageUpload(paths[0], fileId, s.browser.directory, ctx.signal);
        paths = [staged];
      }
      try {
        return await s.browser.answerFiles(tabId, requestId, paths, generation, ctx.signal);
      } catch (error) {
        // Chromium may still need the file if the dispatch outcome is unknown.
        if (staged && codeOf(error) !== "outcome_unknown")
          await rm(dirname(staged), { recursive: true, force: true });
        throw error;
      }
    },
    approval_request({ sessionId }, ctx) {
      const s = session(sessionId, ctx);
      expire(s);
      if (s.review?.status !== "pending") throw new Fault("invalid_request");
      return { approvalId: s.review.id };
    },
    async approval_status({ approvalId, waitMs }, ctx) {
      const a = store.approvals.get(approvalId);
      if (!a || a.review.agentId !== ctx.principal.agent.id) throw new Fault("permission_denied");
      const s = live.get(a.review.taskId);
      if (s) touch(s, ctx);
      else if (reclaimed.get(ctx.principal.agent)?.has(a.review.taskId))
        throw missing("session_not_found", a.review.taskId, ctx);
      const review = s?.review;
      if (s && waitMs && review?.id === approvalId && review.status === "pending") {
        const ms = Math.min(waitMs, review.expiresAt - Date.now());
        if (ms > 0) await waitFor(s, ctx.signal, ms, () => review.status !== "pending");
      }
      if (s) expire(s);
      const result = store.approvals.get(approvalId);
      if (result?.status !== "denied") return result;
      // Only a pending review has a decision. Invalidation after approval is not a refusal.
      const events = store.events.list(a.review.taskId, a.expiresAt - approvalMs) as TaskEvent[];
      const reason = events.findLast(
        (e) => e.approvalId === approvalId && e.operation === "approval_denied",
      )?.reviewDecision;
      return reason ? { ...result, reason } : result;
    },
    approvals_list() {
      for (const s of live.values()) expire(s);
      return store.approvals.pending();
    },
    async approval_decide({ approvalId, decision }) {
      const s = [...live.values()].find((s) => s.review?.id === approvalId);
      if (!s) throw new Fault("permission_denied");
      expire(s);
      const a = s.review;
      if (a?.status !== "pending") throw new Fault("permission_denied");
      if (decision === "reject") reject(s, a, "rejected");
      else {
        if (a.review.operation === "site_access") await s.browser.approveSite(a.review);
        else s.browser.approve(a.review, a.expiresAt);
        reviewStatus(s, "approved", "allowed");
        state(s);
      }
    },
    takeover,
    async handback({ tabId, generation }) {
      const { s } = tab(tabId);
      await s.browser.handback(tabId, generation);
      const ownership = transferred(s, tabId, "handback");
      await closeIfExpired(s);
      return ownership;
    },
    control_status: controlStatus,
    handoff_request({ tabId, reason, suggestedFile }, ctx) {
      const { s, t } = tab(tabId, ctx);
      if (suggestedFile && t.ownership.controller === "human") throw new Fault("not_owner");
      if (suggestedFile)
        s.suggestions.set(tabId, { name: suggestedFile, generation: t.ownership.generation + 1 });
      else s.suggestions.delete(tabId);
      event(s.task, { operation: "handoff_request", tabId, message: reason });
    },
    task_progress({ taskId, message }, ctx) {
      event(session(taskId, ctx).task, { operation: "task_progress", message });
    },
    task_complete({ taskId, result }, ctx) {
      const s = session(taskId, ctx);
      checkClose(s, ctx);
      running(s);
      if (s.inFlight) throw new Fault("busy");
      return close(s, true, result && agentText(result));
    },
    grant_create(input) {
      if (!store.agents.get(input.agentId) || input.expiresAt <= Date.now())
        throw new Fault("invalid_request");
      if (
        input.operation === "identity" &&
        input.resources.some((id) => store.identities.get(id)?.provisional !== false)
      )
        throw new Fault("permission_denied");
      const g = { ...input, id: uuid() };
      permissions.create(g);
      return g;
    },
    async grant_revoke({ grantId }) {
      const g = store.grants.get(grantId);
      if (!g) throw new Fault("invalid_request");
      if (g.expiresAt <= Date.now()) return;
      // Begin closing before revocation, but never yield while new opens could use this grant.
      const closing =
        g.operation === "identity"
          ? owned({ id: g.agentId })
              .filter((s) => !s.humanOnly && s.identityId && g.resources.includes(s.identityId))
              .map((s) => close(s, false, "Stopped because sign-in access was revoked."))
          : [];
      permissions.revoke(g);
      await Promise.all(closing);
    },
    grants_list: () => store.grants.list().filter((g) => g.expiresAt > Date.now()),
    identity_create(input) {
      if (store.identities.named(input.name).length)
        throw new Fault("invalid_request", {
          message: "A saved sign-in already uses that name. Choose another name.",
        });
      const id = uuid();
      const identity = {
        ...input,
        id,
        lastUsed: null,
        provisional: true,
        profileDir: join(directory, "profiles", id),
      };
      store.identities.create(identity);
      return identity;
    },
    profile_list: (_, { principal }) =>
      store.identities
        .list()
        .filter((i) => canUseProfile(principal.agent.id, i))
        .map(({ id, name }) => ({ id, name })),
    identity_list: () => store.identities.list().filter((i) => !i.provisional),
    identity_delete({ identityId }) {
      if (held(identityId)) throw new Fault("busy");
      if (store.identities.get(identityId)) removeIdentity(identityId);
    },
  } satisfies Handlers;
  return {
    handlers,
    sweepIdle,
    get emergencyStopped() {
      return emergencyStopped;
    },
    late,
    releaseHold: (principal: Principal) => holds.delete(principal),
    browserFor: (id: string) => tab(id).s.browser,
    pause(agent: Agent) {
      reclaimed.delete(agent);
      for (const s of owned(agent)) pause(s, false, true);
    },
    async disconnect(agent: Agent) {
      await Promise.all(
        owned(agent).map((s) => {
          s.graceExpired = true;
          return closeIfExpired(s);
        }),
      );
    },
    async shutdown() {
      clearInterval(sweep);
      closing = true;
      permissions.close();
      stop.abort();
      try {
        await Promise.all([...live.values()].map((s) => close(s)));
      } finally {
        await starting?.catch(() => {});
        await retiring;
        await runtime?.close();
        discardDrafts();
      }
    },
  };
}
