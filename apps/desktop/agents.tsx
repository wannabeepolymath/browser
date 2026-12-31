import type { Output, PreviewFrame, ServiceEvent, Verification } from "@browzer/protocol";
import {
  Activity,
  Archive,
  ArchiveRestore,
  Check,
  ChevronDown,
  CirclePause,
  CircleStop,
  Clock,
  Ellipsis,
  Eye,
  History,
  LayoutGrid,
  List,
  type LucideIcon,
  Minus,
  Monitor,
  MonitorOff,
  MousePointer2,
  Pin,
  PinOff,
  Plus,
  Search,
  ShieldCheck,
  Timer,
  TriangleAlert,
  X,
} from "lucide-react";
import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { agentBadge, tileCaption } from "./agent-appearance";
import { AgentContext, AgentGlyph, panelAttributes } from "./agent-controls";
import {
  type AgentState,
  type Approval,
  activity,
  activityLog,
  agentName,
  approvalTab,
  type Card,
  type Centre,
  canArchive,
  engineMessages,
  engineUnavailable,
  forwardInput,
  gridTabs,
  group,
  inboxTarget,
  labels,
  orderedTasks,
  pageEvidence,
  pending,
  permissionAgents,
  permissionReady,
  point,
  pointerMark,
  type Recent,
  sharedLabel,
  singleTabSite,
  siteAccess,
  siteDuration,
  siteGranted,
  statuses,
  taskDestination,
  taskEffects,
  taskHighlights,
  taskList,
  taskName,
  taskStatus,
  watchLabel,
  watchSteps,
} from "./agent-model";
import { accessLabels, TaskForm } from "./chat";
import { type AgentAction, type Chooser, takeoverReady } from "./contract";
import type { Project } from "./projects";
import type { SavedAction, SavedRow } from "./saved-tasks";
import { Icon, openSettings, send, useArming, WatchContext } from "./ui";

type Act = (...args: AgentAction) => Promise<boolean>;
const at = (ms: number) => new Date(ms).toLocaleTimeString();
const operation = { purchase: "Make a purchase", delete: "Delete", submit: "Submit", send: "Send" };
const grants = { ...operation, identity: "Use sign-in", upload: "Upload file" };
const consequence = {
  download_export: "This saves a file to your Mac.",
  purchase: "This may make a purchase.",
  delete: "This may delete data.",
  submit: "This may submit a form.",
  send: "This may send information.",
};

function elapsed(card: Card, now: number) {
  const end = card.live ? now : card.lastAt;
  if (!end || !card.start) return "Time unavailable";
  return `${duration(end - card.start)} elapsed`;
}

function duration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

const uncertain = {
  purchase: "A purchase may have gone through.",
  send: "A message may have been sent.",
  delete: "Something may have been deleted.",
  submit: "A form may have been submitted.",
};

const resolutions = [
  ["dismiss", "Dismiss"],
  ["did_not_happen", "It did not"],
  ["happened", "It went through"],
] as const;

function VerificationCard({
  record,
  name,
  act,
  arming,
}: {
  record: Verification;
  name: string;
  act: Act;
  arming: ReturnType<typeof useArming>;
}) {
  const { id, taskId, site, operation, description } = record;
  const [busy, setBusy] = useState(false);
  async function resolve(resolution: (typeof resolutions)[number][0]) {
    setBusy(true);
    if (!(await act("verification_resolve", { id, resolution }))) setBusy(false);
  }
  return (
    <section
      className="agent-card review"
      aria-label="Pending verification"
      data-review-task={taskId}
      tabIndex={-1}
    >
      <div className="agent-row">
        <TriangleAlert className="review-icon" size={17} />
        <strong>Pending verification</strong>
        <time className="subtle ml-auto">{new Date(record.at).toLocaleString()}</time>
      </div>
      <div className="agent-row mt-3">
        <strong className="review-action">{uncertain[operation]}</strong>
        <bdi>{site}</bdi>
      </div>
      <p className="subtle mt-1">
        <bdi>{name}</bdi>
        {description && (
          <>
            {" "}
            · “<bdi>{description}</bdi>”
          </>
        )}
      </p>
      <p className="mt-2">Check the site first. Each decision clears this block for all agents.</p>
      <div className="agent-row justify-end mt-3">
        <button
          type="button"
          className="link mr-auto"
          onClick={() => send("verification_open", id)}
        >
          Open site
        </button>
        {resolutions.map(([resolution, label]) => (
          <button
            type="button"
            key={resolution}
            data-resolution={resolution}
            className={resolution === "dismiss" ? "link subtle" : "secondary"}
            disabled={busy || !arming.armed}
            {...arming.guard}
            onClick={() => resolve(resolution)}
          >
            {label}
          </button>
        ))}
      </div>
    </section>
  );
}

function ReviewDetails({ request, name }: { request: Approval; name: string }) {
  const { review } = request;
  if (review.operation === "site_access")
    return (
      <p className="my-3">
        Allow <bdi>{name}</bdi> to open{" "}
        <strong>
          <bdi>{review.destination}</bdi>
        </strong>{" "}
        using your sign-in until this session ends? It can read what you see there. Actions that
        need approval will still ask.
      </p>
    );
  const { text, digest } = pageEvidence(review);
  return (
    <>
      <div className="agent-row mt-3">
        <strong className="review-action">
          {review.operation === "download_export"
            ? "Save"
            : review.actionLabel
              ? "Press"
              : operation[review.operation]}
          {review.actionLabel && (
            <>
              {" "}
              “<bdi>{review.actionLabel}</bdi>”
            </>
          )}
        </strong>
        <bdi>{URL.parse(review.destination)?.host || review.destination}</bdi>
      </div>
      <p className="mt-1">{consequence[review.operation]}</p>
      <p className="subtle mt-3 mb-1">
        {request.folder ? `Save to ${request.folder}/` : "From the page"}
        {!text && " · No additional details"}
      </p>
      {text && (
        <div className="review-detail" dir="auto">
          {text}
        </div>
      )}
      {review.operation === "purchase" && (
        <p className="mb-2">Browzer can’t confirm the amount. Check the page before approving.</p>
      )}
      <details className="subtle mb-2">
        <summary>Review details</summary>
        <p>
          Destination · <bdi>{review.destination}</bdi>
        </p>
        <p>
          Agent ID · <code>{review.agentId}</code>
        </p>
        <p>
          Task ID · <code>{review.taskId}</code>
        </p>
        {digest && (
          <p>
            Verification code · <code>{digest}</code>
          </p>
        )}
      </details>
    </>
  );
}

function Review({
  allowed,
  request,
  name,
  card,
  viewPage,
  act,
  arming,
}: {
  allowed: boolean;
  request: Approval;
  name: string;
  card: Card | undefined;
  viewPage: (tabId: string) => void;
  act: Act;
  arming: ReturnType<typeof useArming>;
}) {
  const { armed, guard } = arming;
  const { review, expiresAt, id } = request;
  const access = review.operation === "site_access";
  const site = siteAccess(request);
  const watch = useContext(WatchContext);
  const { id: tabId, label } = approvalTab(card, request);
  const host = tabId && watchLabel(tabId, "", watch?.frame);
  const viewing = watch?.stage && !watch.narrow && watch.selected === tabId;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  async function decide(choice: "approve_once" | "reject" | "always_allow") {
    if (!pending(request, Date.now()) || busy) return;
    setFailure("");
    setBusy(true);
    const ok = await act(choice, id).catch(() => false);
    if (!ok) setFailure(choice);
    if (!ok || choice === "always_allow") setBusy(false);
  }
  return (
    <section
      aria-label="Approval"
      className="agent-card review"
      data-review-task={review.taskId}
      id={`review-${id}`}
      tabIndex={-1}
    >
      <div className="agent-row">
        <ShieldCheck className="review-icon" size={17} />
        <strong>
          <bdi>{name}</bdi> {access ? "wants to use your sign-in" : "wants your approval"}
        </strong>
        {!access && card?.sharedSites && <span>{sharedLabel}</span>}
        <time className="subtle ml-auto">Expires at {at(expiresAt)}</time>
      </div>
      {card?.objective && (
        <p className="subtle mt-2">
          Agent’s stated goal · <bdi>{card.objective}</bdi>
        </p>
      )}
      <p className={tabId ? "subtle mt-1" : "warning mt-1"}>
        {label}
        {host && (
          <>
            {" "}
            · <bdi>{host}</bdi>
          </>
        )}
      </p>
      <ReviewDetails request={request} name={name} />
      <div className="agent-row justify-end">
        {tabId && !viewing ? (
          <button type="button" className="link mr-auto" onClick={() => viewPage(tabId)}>
            View page
          </button>
        ) : null}
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => decide("reject")}
        >
          Reject
        </button>
        <button
          type="button"
          className="primary"
          disabled={!armed || busy}
          {...guard}
          onClick={() => decide("approve_once")}
        >
          {access ? "Allow for this session" : "Approve once"}
        </button>
      </div>
      {site && (
        <div className="mt-4 pt-3 border-t border-[var(--edge)]">
          {!allowed && (
            <button
              type="button"
              className="secondary site-access"
              disabled={!armed || busy}
              {...guard}
              onClick={() => decide("always_allow")}
            >
              Always allow{" "}
              {{ submit: "submissions", send: "sending", delete: "deletions" }[site.operation]} on{" "}
              <bdi>{review.grantableOrigin}</bdi> for 8 hours
            </button>
          )}
          <p className="subtle mt-2">
            {allowed ? (
              <strong className="text-[var(--accent)]">Permission granted.</strong>
            ) : (
              `For this agent’s future actions until ${new Date(Date.now() + siteDuration).toLocaleString()}.`
            )}{" "}
            This action still needs your approval.
          </p>
        </div>
      )}
      {failure && pending(request, Date.now()) && !(failure === "always_allow" && allowed) && (
        <p role="alert" className="warning mt-2">
          {failure === "always_allow"
            ? "Browzer couldn’t confirm the permission. Check Permissions before granting it again."
            : "Browzer couldn’t confirm your decision. Check the task before deciding again."}
        </p>
      )}
    </section>
  );
}

function Timeline({ card, steps = false }: { card: Card; steps?: boolean }) {
  const [events, set] = useState<ServiceEvent[] | null>([]);
  const [attempt, retry] = useState(0);
  const { id, revision } = card;
  useEffect(() => {
    let active = true;
    if (revision || attempt)
      void window.browzer
        .timeline(id)
        .catch(() => null)
        .then((rows) => {
          if (active) set(rows);
        });
    return () => {
      active = false;
    };
  }, [id, revision, attempt]);
  const list = useRef<HTMLOListElement>(null);
  const follow = useRef(true);
  const height = useRef(0);
  useLayoutEffect(() => {
    const node = list.current;
    if (!node || !events?.length) return;
    const reveal = () => {
      height.current = node.clientHeight;
      if (follow.current) node.scrollTop = node.scrollHeight;
    };
    const observer = new ResizeObserver(reveal);
    observer.observe(node);
    reveal();
    return () => observer.disconnect();
  }, [events]);
  if (!events)
    return (
      <p role="alert" className="agent-row agent-notice">
        Couldn’t load the activity log.
        <button type="button" className="secondary ml-auto" onClick={() => retry((n) => n + 1)}>
          Try again
        </button>
      </p>
    );
  if (steps) {
    const rows = watchSteps(events);
    return (
      <ol
        ref={list}
        aria-label="Task steps"
        className="task-steps"
        onScroll={({ currentTarget: node }) => {
          // Chromium can restore an old offset before ResizeObserver runs.
          if (node.clientHeight !== height.current) return;
          follow.current = node.scrollHeight - node.scrollTop - node.clientHeight <= 2;
        }}
      >
        {rows.map(({ row, failed, pending, declined }, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: events may share a timestamp.
          <li key={`${row.at}-${i}`}>
            {declined ? (
              <Minus size={13} />
            ) : failed ? (
              <TriangleAlert size={13} />
            ) : pending || i === rows.length - 1 ? (
              <span className="step-dot" />
            ) : (
              <Check size={13} />
            )}
            <SummaryLine row={row} />
          </li>
        ))}
      </ol>
    );
  }
  return (
    <ol aria-label="Task activity">
      {activityLog(events).map((row, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: events may share a timestamp.
        <li className="agent-row" key={`${row.at}-${i}`}>
          <bdi>
            <SummaryLine row={row} />
          </bdi>
          <time className="subtle ml-auto">{at(row.at)}</time>
        </li>
      ))}
      <li className="subtle">
        Task ID · <code>{id}</code>
        {card.engine === "headless" && " · Headless"}
      </li>
    </ol>
  );
}

type Choices = {
  x: number;
  y: number;
  generation: number;
  items: NonNullable<Output<"human_input">>;
};

type WatchedTask = { card: Card; data: Centre; act: Act; reviews?: React.ReactNode[] | undefined };

function StatusIcon({ status, card }: { status: string; card: Card }) {
  const icons: Record<string, LucideIcon> = {
    "Needs you": Clock,
    "You’re driving": MousePointer2,
    Paused: CirclePause,
    Done: Check,
    Stopped: card.state === "cancelled" ? CircleStop : TriangleAlert,
    Working: card.state === "waiting_website" ? Timer : Activity,
  };
  const Graphic = icons[status] ?? Activity;
  return <Graphic aria-hidden="true" size={13} />;
}

function RevokeAccess({ card, act }: { card: Card; act: Act }) {
  return (
    <div className="agent-row">
      <button type="button" className="secondary warning" onClick={() => act("stop", card.id)}>
        Stop and revoke access
      </button>
      <span className="subtle text-xs">This closes the agent’s session and its pages.</span>
    </div>
  );
}

function WatchDock({
  task,
  driving,
  children,
}: {
  task: WatchedTask;
  driving: boolean;
  children: React.ReactNode;
}) {
  const { card, data, act } = task;
  const settings = useContext(AgentContext);
  const badge = agentBadge(settings, card.agent.id);
  const name = taskName(card, data);
  const review = data.approvals.find((a) => a.review.taskId === card.id);
  const status = driving && !review ? "You’re driving" : taskStatus(card, data);
  const latest = card.recent[0];
  const watch = useContext(WatchContext);
  const panel = watch?.stage && watch.panel;
  useLayoutEffect(() => {
    if (panel && review?.id)
      document.getElementById(`review-${review.id}`)?.scrollIntoView({ block: "nearest" });
  }, [panel, review?.id]);
  const dock = (
    <fieldset className="watch-dock" aria-label="Watch controls" {...panelAttributes(settings)}>
      <div className="dock-summary">
        <div className="group-title">
          {!panel && settings?.badges?.[card.agent.id] && <AgentGlyph badge={badge} />}
          {!panel && (
            <bdi className="truncate" title={name}>
              {name}
            </bdi>
          )}
          <span className="task-status" data-status={status}>
            {status}
            <StatusIcon status={status} card={card} />
          </span>
        </div>
        {!panel && (latest || driving) && (
          <div className="dock-progress truncate">
            {driving ? "You took control" : latest && <SummaryLine row={latest} />}
          </div>
        )}
      </div>
      {review && !panel && (
        <button
          className="secondary"
          type="button"
          onClick={() => {
            function focusReview() {
              const target = document.getElementById(`review-${review?.id}`);
              target?.focus({ preventScroll: true });
              target?.scrollIntoView({ block: "start" });
            }
            if (watch?.stage) {
              watch.setPanel(true);
              requestAnimationFrame(focusReview);
            } else focusReview();
          }}
        >
          Review
        </button>
      )}
      {card.sharedSites ? (
        <RevokeAccess card={card} act={act} />
      ) : (
        <button type="button" className="secondary" onClick={() => act("stop", card.id)}>
          {(!panel || !review) && <CircleStop size={14} />} Stop
        </button>
      )}
      {children}
    </fieldset>
  );
  if (!panel) return dock;
  return (
    <section className="agent-panel" aria-label="Agent panel" {...panelAttributes(settings)}>
      <div className="agent-row panel-heading">
        <AgentGlyph badge={badge} />
        <bdi className="truncate flex-1">{agentName(data, card.agent.id)}</bdi>
        <Icon icon={X} label="Close agent panel" click={() => watch.setPanel(false)} />
      </div>
      <div className="panel-content">
        {card.objective && (
          <h2>
            <bdi>{card.objective}</bdi>
          </h2>
        )}
        {task.reviews}
        <Effects effects={taskEffects(card)} />
        <Timeline card={card} steps />
      </div>
      {driving && <p className="subtle px-4 py-2 text-xs">{handback}</p>}
      {dock}
    </section>
  );
}

const handback =
  "The agent can’t watch you. When you hand back, Browzer masks edited fields, but the agent can see what the site displays.";
const leavePreview = "Press Shift+Tab to move focus out of the preview.";

function LiveView({
  tabId,
  login,
  held,
  task,
}: {
  task?: WatchedTask | null;
  tabId: string;
  login?: number;
  held?: React.ReactNode;
}) {
  const watch = useContext(WatchContext);
  const settings = useContext(AgentContext);
  const image = useRef<HTMLImageElement>(null);
  const mark = useRef<HTMLSpanElement>(null);
  const pendingHost = useRef<string | null>(null);
  const [host, setHost] = useState<string | null>(null);
  const setFrame = task && watch?.setFrame;
  const surface = useRef<HTMLButtonElement>(null);
  const viewport = useRef({ width: 0, height: 0 });
  const [generation, control] = useState<number | null>(login ?? null);
  const [choices, show] = useState<Choices | null>(null);
  const [file, request] = useState<Chooser | null>(null);
  const [picking, pickingFile] = useState(false);
  const [busy, setBusy] = useState(false);
  const [retry, retrying] = useState(false);
  const [notice, say] = useState("");
  const [focused, focus] = useState(true);
  const [status, setStatus] = useState("Connecting…");
  const take = useRef<HTMLButtonElement>(null);
  const ready = takeoverReady(status, generation, busy, !!held || login !== undefined);
  useLayoutEffect(() => {
    if (!ready) return;
    window.browzer.send("takeoverReady", tabId);
    return () => window.browzer.send("takeoverReady", null);
  }, [ready, tabId]);
  const watching = status === "Connecting…" || status === "Live";
  useLayoutEffect(() => {
    if (!setFrame || status !== "Live" || !host) return;
    setFrame({ tabId, host });
    return () => setFrame(null);
  }, [tabId, host, status, setFrame]);
  const released = useCallback(() => {
    control(null);
    say("The agent has this tab now.");
  }, []);
  useEffect(() => {
    if (!watching) return;
    return window.browzer.preview(tabId, (frame) => {
      if (!image.current) return;
      if (frame === "takeover") return take.current?.click();
      if (frame === "released") return released();
      if (typeof frame === "string") {
        control(null);
        image.current.removeAttribute("src");
        setStatus(frame === "paused" ? "Preview paused" : "Preview unavailable");
      } else if ("pointer" in frame) {
        const dot = mark.current;
        if (!dot) return;
        const at = pointerMark(image.current, viewport.current, frame.pointer);
        if (!at) return;
        dot.style.left = `${at.left}px`;
        dot.style.top = `${at.top}px`;
        for (const animation of dot.getAnimations()) animation.cancel();
        const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
        dot.animate({ opacity: reduced ? [1, 1] : [1, 1, 0] }, at.duration);
      } else if ("requestId" in frame) {
        request(frame);
      } else {
        viewport.current = { width: frame.viewportWidth, height: frame.viewportHeight };
        pendingHost.current = frame.host ?? null;
        image.current.src = `data:image/jpeg;base64,${frame.base64}`;
      }
    });
  }, [tabId, watching, released]);
  useEffect(() => {
    if (status !== "Connecting…") return;
    const timer = setTimeout(() => setStatus("Preview unavailable"), 10000);
    return () => clearTimeout(timer);
  }, [status]);
  async function choose({ generation, x, y, items }: Choices, index: number) {
    const option = items[index];
    if (!option || option.disabled) return;
    show(null);
    say("");
    surface.current?.focus();
    const result = await window.browzer.remote("human_input", {
      tabId,
      generation,
      input: { kind: "select", x, y, index, menuId: option.menuId },
    });
    if (result === false) retrying(true);
    if (Array.isArray(result)) {
      say(
        result.length
          ? "The menu changed. Please choose again."
          : "The menu closed. Open it again.",
      );
      if (result.length) show({ generation, x, y, items: result });
    }
  }
  async function answer(file: Chooser, pick: "files_choose" | "files_suggested" | false) {
    if (picking) return;
    pickingFile(true);
    say("");
    const data = { tabId, generation: file.generation, requestId: file.requestId };
    const ok =
      pick === "files_suggested"
        ? await window.browzer.remote("files_suggested", data)
        : pick
          ? await window.browzer.remote("files_choose", data)
          : await window.browzer.remote("files_answer", { ...data, paths: null });
    if (ok) {
      request((current) => (current === file ? null : current));
      if (ok === "outcome_unknown")
        say("The site may already have received the file. Check the page before sharing it again.");
    } else if (pick === "files_suggested")
      say(
        "Couldn’t share the suggested file. Check the folder and file, or choose a file manually.",
      );
    else say("Couldn’t answer the file request. Try again or reopen it on the page.");
    pickingFile(false);
    surface.current?.focus();
  }
  async function transfer() {
    if (busy) return;
    setBusy(true);
    retrying(false);
    say("");
    if (generation === null) {
      const result = await window.browzer.remote("takeover", { tabId });
      if (typeof result === "number") {
        if (watch?.stage && matchMedia("(max-width: 1050px)").matches) watch.setPanel(false);
        if (task && !watch?.stage) preview.current?.scrollIntoView({ block: "start" });
        control(result);
      } else say("Couldn’t take control. Try again.");
    } else {
      if (await window.browzer.remote("handback", { tabId, generation })) control(null);
      else retrying(true);
    }
    setBusy(false);
  }
  useEffect(() => {
    const target = surface.current;
    if (!target || generation === null || status !== "Live" || busy || retry) return;
    target.focus({ preventScroll: true });
    const events = new AbortController();
    const options = { signal: events.signal };
    const buttons = new Set<number>();
    const release = () => {
      buttons.clear();
      void window.browzer.remote("release", { tabId, generation });
    };
    target.addEventListener("blur", release, options);
    let active = true;
    window.addEventListener(
      "blur",
      () => {
        active = false;
        release();
        focus(false);
      },
      options,
    );
    window.addEventListener(
      "focus",
      () => {
        active = true;
        focus(true);
      },
      options,
    );
    const input = forwardInput(async (input) => {
      if (
        !active ||
        document.activeElement !== target ||
        events.signal.aborted ||
        generation === null
      )
        return;
      const hit = input.kind === "options" ? input : null;
      const result = await window.browzer.remote("human_input", { tabId, generation, input });
      if (events.signal.aborted) return;
      if (hit && Array.isArray(result) && result.length)
        show({ x: hit.x, y: hit.y, generation, items: result });
      if (result === false) {
        events.abort();
        retrying(true);
      }
    });
    function pointer(e: MouseEvent) {
      const { width, height } = viewport.current;
      const pos =
        image.current &&
        point(image.current.getBoundingClientRect(), width, height, e.clientX, e.clientY);
      if (e.type === "mouseup" && !buttons.delete(e.button)) return;
      if (!pos && e.type !== "mouseup") return;
      if (e.type === "mousedown") {
        buttons.add(e.button);
        show(null);
        target?.focus();
      }
      if (pos && e instanceof WheelEvent) {
        e.preventDefault();
        return input({ ...pos, kind: "wheel", deltaX: e.deltaX, deltaY: e.deltaY });
      }
      const kind = e.type === "mousedown" ? "down" : e.type === "mouseup" ? "up" : "move";
      input({
        ...(pos ?? { x: -1, y: -1 }),
        kind,
        button: e.button === 2 ? "right" : e.button === 1 ? "middle" : "left",
        clickCount: Math.min(3, e.detail || 1),
      });
      if (pos && kind === "up" && e.button === 0) input({ ...pos, kind: "options" });
    }
    function key(e: KeyboardEvent) {
      e.stopPropagation();
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "v") return;
      if (e.key === "Tab" && e.shiftKey) return;
      e.preventDefault();
      if (e.key.length === 1 && !e.metaKey && !e.ctrlKey) {
        if (e.type === "keydown") input({ kind: "text", text: e.key });
      } else input({ kind: e.type === "keydown" ? "keyDown" : "keyUp", key: e.key });
    }
    target.addEventListener("mousedown", pointer, options);
    window.addEventListener("mouseup", pointer, options);
    target.addEventListener("mousemove", pointer, options);
    target.addEventListener("wheel", pointer, options);
    target.addEventListener("contextmenu", (e) => e.preventDefault(), options);
    target.addEventListener("keydown", key, options);
    target.addEventListener("keyup", key, options);
    target.addEventListener(
      "paste",
      (e) => {
        e.preventDefault();
        input({ kind: "paste", text: e.clipboardData?.getData("text/plain") ?? "" });
      },
      options,
    );
    return () => {
      events.abort();
      show(null);
      request(null);
    };
  }, [tabId, generation, status, busy, retry]);
  const preview = useRef<HTMLElement>(null);
  const docked = !!task && !watch?.stage;
  const driving = generation !== null;
  const frameHost = task && watchLabel(tabId, "", watch?.frame);
  useLayoutEffect(() => {
    if (docked) preview.current?.scrollIntoView({ block: "start" });
  }, [docked]);
  const guidance =
    generation === null && !held
      ? "Take over to interact with this page. The agent can’t watch while you’re driving."
      : handback;
  const transferButton = status === "Live" && login === undefined && (
    <button
      ref={ready ? take : undefined}
      aria-label={task && ready ? "Take over" : undefined}
      title={guidance}
      type="button"
      className={
        watch?.stage && watch.panel && task?.reviews?.length
          ? "secondary ml-auto"
          : "primary ml-auto"
      }
      disabled={busy}
      onClick={transfer}
    >
      {busy ? "Changing control…" : generation === null ? "Take over" : "Hand back to agent"}
      {task && ready && <kbd>⌘⌥⇧T</kbd>}
    </button>
  );
  return (
    <section ref={preview} tabIndex={-1} aria-label="Page preview" className="mt-3 watch-view">
      {(status !== "Live" || generation === null) && held}
      <div className="agent-row preview-bar">
        <div
          className="agent-status agent-row"
          role="status"
          data-live={status === "Live" && (generation === null || (focused && !retry))}
        >
          {generation === null ? <Eye size={16} /> : <MousePointer2 size={16} />}
          <span>
            {status !== "Live" || generation === null
              ? status
              : focused && !retry
                ? "You’re driving"
                : "Input paused"}
          </span>
          {task?.card.sharedSites && <span>{sharedLabel}</span>}
          {frameHost && watch?.clipped && <bdi className="subtle font-normal">· {frameHost}</bdi>}
          {driving && task && !frameHost && (
            <span className="subtle font-normal truncate">Address hidden during takeover</span>
          )}
        </div>
        {watch?.stage && (
          <button
            type="button"
            aria-label="Close preview"
            className="link ml-auto"
            onClick={() => watch.select("")}
          >
            Close preview
          </button>
        )}
        {!task && transferButton}
        {!watching && (
          <button
            type="button"
            className="secondary"
            onClick={() => {
              control(login ?? null);
              setStatus("Connecting…");
            }}
          >
            {status === "Preview paused" ? "Resume preview" : "Try again"}
          </button>
        )}
      </div>
      {driving && status === "Live" && !retry && (
        <p className="subtle mb-1 text-xs">{leavePreview}</p>
      )}
      {retry && generation !== null && (
        <p role="alert" className="agent-row agent-notice">
          <TriangleAlert size={16} /> Check the page before retrying your last action.
          <button className="secondary ml-auto" type="button" onClick={() => retrying(false)}>
            Resume input
          </button>
        </p>
      )}
      {notice && (
        <p role="status" className="agent-notice">
          {notice}
        </p>
      )}
      {file && file.generation === generation && (
        <div className="agent-row agent-notice">
          <TriangleAlert size={16} />
          <span className="mr-auto wrap-anywhere">
            {file.fileOrigin ?? "The site"} can read{" "}
            {file.multiple ? "the files you choose." : "the file you choose."}
            {file.suggestedFile && file.fileOrigin && (
              <>
                {" "}
                The agent suggested <bdi>{file.suggestedFile}</bdi>. Choose its folder to review it.
              </>
            )}
          </span>
          {file.suggestedFile && file.fileOrigin && (
            <button
              type="button"
              className="secondary"
              disabled={picking}
              onClick={() => answer(file, "files_suggested")}
            >
              Choose folder
            </button>
          )}
          <button
            type="button"
            className="primary"
            disabled={picking}
            onClick={() => answer(file, "files_choose")}
          >
            {file.multiple ? "Choose files" : "Choose file"}
          </button>
          <button
            type="button"
            className="secondary"
            disabled={picking}
            onClick={() => answer(file, false)}
          >
            Cancel
          </button>
        </div>
      )}
      {choices && choices.generation === generation && (
        <fieldset className="agent-card max-h-44 overflow-auto">
          <legend>Choose an option</legend>
          {choices.items.map((item, index) => (
            <button
              // biome-ignore lint/suspicious/noArrayIndexKey: the service addresses this fixed list by index.
              key={index}
              type="button"
              className="secondary block w-full text-left"
              disabled={item.disabled}
              aria-pressed={item.selected}
              onClick={() => choose(choices, index)}
            >
              <bdi>{item.label || "No label"}</bdi>
              {item.selected && " · Selected"}
            </button>
          ))}
          <button
            type="button"
            className="link mt-2"
            onClick={() => {
              show(null);
              surface.current?.focus();
            }}
          >
            Dismiss
          </button>
        </fieldset>
      )}
      {!watch?.stage && login === undefined && status === "Live" && (
        <p className="subtle mb-2">{guidance}</p>
      )}
      {task && (
        <WatchDock task={task} driving={driving}>
          {transferButton}
        </WatchDock>
      )}
      <button
        ref={surface}
        type="button"
        aria-label="Agent page"
        data-agent-colour={
          settings?.border &&
          task?.card.live &&
          task.card.state !== "human_controlled" &&
          status === "Live" &&
          !driving &&
          !held
            ? agentBadge(settings, task.card.agent.id).colour
            : undefined
        }
        aria-description={driving && status === "Live" && !retry ? leavePreview : undefined}
        data-driving={!!task && driving && status === "Live"}
        aria-disabled={generation === null}
        tabIndex={generation === null ? -1 : 0}
        className="preview-page relative flex w-full items-center justify-center overflow-hidden bg-[var(--field)]"
      >
        {!watching && (
          <span className="subtle grid justify-items-center gap-2">
            <MonitorOff size={26} />
            No live image
          </span>
        )}
        <img
          ref={image}
          alt="Live view of the agent’s tab"
          draggable={false}
          hidden={status !== "Live"}
          className="max-w-full max-h-full"
          onLoad={() => {
            if (!watching) return;
            setHost(pendingHost.current);
            setStatus("Live");
          }}
          onError={() => watching && setStatus("Preview unavailable")}
        />
        {generation === null && status === "Live" && (
          <span
            key={tabId}
            ref={mark}
            aria-hidden="true"
            className="pointer-events-none absolute size-[16px] -translate-1/2 rounded-full bg-(--accent) opacity-0 shadow-md ring-2 ring-white"
          />
        )}
      </button>
    </section>
  );
}

function SummaryLine({ row }: { row: Recent }) {
  return row.agent || row.request?.reason ? (
    <span className="subtle min-w-0">
      {row.request && <span className="text-[var(--ink)]">{row.text} · </span>}
      Agent says: <bdi className="italic">{row.request?.reason ?? row.text}</bdi>
    </span>
  ) : (
    <span>{row.text}</span>
  );
}

function RecentActivity({ card }: { card: Card }) {
  const latest = card.handoffs[0] ?? card.recent[0];
  const previous = card.recent.filter((r) => r !== latest).slice(0, 7);
  if (!latest) return null;
  if (!previous.length)
    return (
      <p className="mt-3">
        <SummaryLine row={latest} />
      </p>
    );
  return (
    <details className="group mt-3">
      <summary className="flex items-start justify-between gap-3 cursor-pointer">
        <SummaryLine row={latest} />
        <span className="flex items-center gap-1 shrink-0 text-[var(--accent)]">
          Recent steps <ChevronDown size={14} className="group-open:rotate-180" />
        </span>
      </summary>
      <ol aria-label="Recent steps">
        {previous.map((row, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: static labels can share a timestamp.
          <li className="agent-row" key={i}>
            <time className="subtle">{at(row.at)}</time>
            <SummaryLine row={row} />
          </li>
        ))}
      </ol>
    </details>
  );
}

function TaskSummary({ card }: { card: Card }) {
  const rows = taskHighlights(card);
  if (!rows.length) return null;
  return (
    <dl aria-label="Task summary" className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
      {rows.map(([label, text]) => (
        <Fragment key={label}>
          <dt className="subtle">{label}</dt>
          <dd>
            <bdi>{text}</bdi>
          </dd>
        </Fragment>
      ))}
    </dl>
  );
}

function Effects({
  effects,
  compact,
}: {
  effects: ReturnType<typeof taskEffects>;
  compact?: boolean;
}) {
  const { unknown, text } = effects;
  if (!text) return null;
  return (
    <p className={`mt-2 ${unknown ? "warning" : ""} ${compact ? "truncate" : ""}`}>
      <strong>Recorded activity</strong> · {text}
    </p>
  );
}

// Matches finishedTaskRetentionMs in packages/storage/index.ts.
const finishedTaskRetentionDays = 30;

function Task({
  heading,
  privateMode,
  reviews,
  card,
  data,
  act,
  now,
  selected,
  select,
}: {
  card: Card;
  data: Centre;
  act: Act;
  now: number;
  heading?: string | undefined;
  reviews?: React.ReactNode[] | undefined;
  privateMode?: boolean | undefined;
  selected: string;
  select: (tabId: string) => void;
}) {
  const { id, state, live } = card;
  const watch = useContext(WatchContext);
  const badge = useContext(AgentContext)?.badges?.[card.agent.id];
  const docked = watch && card.tabs.includes(selected);
  const tabs = card.tabs.length;
  const [open, setOpen] = useState(false);
  const logLabel = open ? "Hide activity log" : "Full activity log";
  const [failed, failure] = useState(false);
  function held(tabId: string) {
    const generation = data.held[tabId];
    if (generation === undefined) return null;
    return (
      <div key={tabId} className="agent-row mt-2">
        <span>You’re driving tab {card.tabs.indexOf(tabId) + 1}</span>
        <button
          className="secondary"
          type="button"
          onClick={async () =>
            failure(!(await window.browzer.remote("handback", { tabId, generation })))
          }
        >
          Hand back to agent
        </button>
        <span className="subtle text-xs">
          Browzer masks edited fields, but the agent can see what the site displays.
        </span>
        {failed && <span role="alert">Couldn’t hand back. Try again.</span>}
      </div>
    );
  }
  if (watch?.stage)
    return (
      <section className="watch-stage" data-task={id}>
        {data.stale && (
          <p role="status" className="agent-notice">
            Agent activity may be out of date. Trying again…
          </p>
        )}
        <LiveView
          key={selected}
          tabId={selected}
          held={held(selected)}
          task={{ card, data, act, reviews }}
        />
      </section>
    );
  const site = taskDestination(card, data);
  const stopped = ["Failed", "Finished"].includes(group(state));
  const effects = taskEffects(card, "card");
  const controlled = card.tabs.some((tab) => data.held[tab] !== undefined);
  const status = taskStatus(card, data);
  const showOrigin = live && tabs > 0 && !controlled && state !== "human_controlled";
  const signIn =
    state === "waiting_auth" && status === "Needs you" && !controlled && !card.handoffs.length;
  const mark = data.display?.[id];
  const pinned = mark === "pinned";
  let pinLabel = pinned ? "Unpin task" : "Pin task";
  if (["completed", "failed", "cancelled"].includes(state))
    pinLabel += `. Finished tasks are kept for ${finishedTaskRetentionDays} days.`;
  const edit = (action: "pin" | "unpin" | "archive" | "restore") => act("display", action, id);
  return (
    <section
      className="agent-card focus:outline-2 focus:outline-(--accent) focus:outline-offset-2"
      data-task={id}
      data-attention={status === "Needs you"}
      tabIndex={-1}
      aria-labelledby={`task-name-${id}`}
    >
      {heading && <h3 className="subtle mb-3 font-semibold">{heading}</h3>}
      <div className="agent-row task-title">
        {badge && <AgentGlyph badge={badge} />}
        <strong id={`task-name-${id}`}>
          <bdi>{taskName(card, data)}</bdi>
        </strong>
        {card.sharedSites && <span>{sharedLabel}</span>}
        <span className="agent-status" data-group={status}>
          {!live && state === "human_controlled"
            ? "Interrupted"
            : signIn
              ? labels.waiting_auth
              : status}
          <StatusIcon status={status} card={card} />
        </span>
        <div className="ml-auto flex items-center">
          <div className="task-tools flex">
            {mark === "archived" ? (
              <Icon icon={ArchiveRestore} label="Restore task" click={() => edit("restore")} />
            ) : (
              <>
                <Icon
                  icon={pinned ? PinOff : Pin}
                  active={pinned}
                  label={pinLabel}
                  click={() => edit(pinned ? "unpin" : "pin")}
                />
                {canArchive(card, data) && (
                  <Icon icon={Archive} label="Archive task" click={() => edit("archive")} />
                )}
              </>
            )}
          </div>
          <button
            type="button"
            className="task-log flex items-center gap-1.5 px-2 h-8"
            aria-expanded={open}
            aria-label={logLabel}
            title={logLabel}
            onClick={() => setOpen(!open)}
          >
            <History size={16} />
            {logLabel}
          </button>
        </div>
      </div>
      <p className="task-meta subtle">
        <span>
          {card.objective && <bdi>{agentName(data, card.agent.id)}</bdi>}
          {showOrigin && (
            <>
              {card.objective && " · "}
              <bdi>{card.currentOrigin ?? "Site unavailable"}</bdi>
            </>
          )}
          {site && (
            <>
              {(card.objective || showOrigin) && " · "}
              Destination · <bdi>{site}</bdi>
            </>
          )}
        </span>
        <span>
          {tabs > 0 && `${tabs} ${tabs === 1 ? "tab" : "tabs"} · `}
          {elapsed(card, now)}
          {card.engine === "hosted" && " · In app"}
        </span>
      </p>
      {!!card.sharedSites?.length && (
        <div className="mt-2">
          Allowed sites
          {card.sharedSites.map((origin) => (
            <bdi className="block" key={origin}>
              {origin}
            </bdi>
          ))}
        </div>
      )}
      {!privateMode && (open || stopped) && <Effects effects={effects} compact={!open} />}
      {privateMode && card.result && (
        <p className="mt-2">
          Result from agent · <bdi>{card.result}</bdi>
        </p>
      )}
      {!controlled && state !== "human_controlled" && <RecentActivity card={card} />}
      {state === "failed" && <p className="warning">Task failed.</p>}
      {(privateMode
        ? state === "outcome_unknown" && !card.recent[0]?.resolved
        : effects.unknown) && (
        <p className="warning">
          Browzer could not confirm whether this went through. Check the site before retrying.
        </p>
      )}
      {!live && !stopped && <p>This task was interrupted and hasn’t resumed.</p>}
      {!privateMode && <TaskSummary card={card} />}
      <div className="task-actions agent-row mt-2">
        {card.tabs.map((tabId, i) => {
          const requested = card.handoffs.some((h) => h.request?.tabId === tabId);
          return (
            <Fragment key={tabId}>
              {requested && (
                <button
                  type="button"
                  className="primary"
                  aria-description={`Tab ${i + 1}`}
                  onClick={() => watch?.select(tabId, true)}
                >
                  Open tab to take over
                  {tabs > 1 && <span aria-hidden="true"> · Tab {i + 1}</span>}
                </button>
              )}
              {(!requested || selected === tabId) && (
                <button
                  type="button"
                  className="secondary watch-tab agent-row"
                  aria-expanded={selected === tabId}
                  onClick={() => select(selected === tabId ? "" : tabId)}
                >
                  <Eye size={15} aria-hidden="true" />
                  {selected === tabId
                    ? "Close preview"
                    : signIn && tabs === 1
                      ? "View sign-in"
                      : `Watch tab ${i + 1}`}
                </button>
              )}
            </Fragment>
          );
        })}
        <div className="task-controls flex items-center gap-2 ml-auto">
          {live && (
            <button
              type="button"
              className="secondary"
              onClick={() => act(state === "paused" ? "resume" : "pause", id)}
            >
              {state === "paused" ? "Resume" : "Pause"}
            </button>
          )}
          {!stopped &&
            !docked &&
            (card.sharedSites ? (
              <RevokeAccess card={card} act={act} />
            ) : (
              <button type="button" className="secondary warning" onClick={() => act("stop", id)}>
                Stop
              </button>
            ))}
        </div>
      </div>
      {card.tabs.map((tab) => tab !== selected && held(tab))}
      {card.tabs.includes(selected) && (
        <LiveView
          key={selected}
          tabId={selected}
          held={held(selected)}
          task={docked ? { card, data, act } : null}
        />
      )}
      {open && <Timeline card={card} />}
    </section>
  );
}

type SignInForm = { adding: boolean; add: (show: boolean) => void };
function Identities({ data, act, adding, add }: { data: Centre; act: Act } & SignInForm) {
  const name = useRef<HTMLInputElement>(null);
  const [addError, setAddError] = useState("");
  useLayoutEffect(() => {
    setAddError("");
    if (adding) name.current?.focus();
  }, [adding]);
  const [active, watch] = useState(false);
  const [busy, wait] = useState(false);
  const [deletion, confirm] = useState<{ id: string; error?: string } | null>(null);
  const login = data.signIn;
  async function remove(id: string) {
    wait(true);
    const result = await window.browzer.agent("delete_identity", id).catch(() => false);
    confirm(
      result === true || engineUnavailable(result)
        ? null
        : {
            id,
            error:
              result === "busy"
                ? "This sign-in is busy. Stop the task using it before deleting it."
                : result || "Browzer couldn’t delete this sign-in.",
          },
    );
    wait(false);
  }
  // The service only lists saved identities. The desktop owns the open draft.
  const identities = login
    ? [
        { id: login.identityId, name: login.name, allowedSites: [login.origin], taskId: undefined },
        ...data.identities.filter((i) => i.id !== login.identityId),
      ]
    : data.identities;
  async function finish(save: boolean) {
    if (!login || busy) return;
    wait(true);
    if (await act(save ? "save_sign_in" : "cancel_sign_in", login.sessionId)) watch(false);
    wait(false);
  }
  return (
    <section aria-label="Saved sign-ins">
      <div className="agent-row mt-8 mb-3">
        <h2 id="agent-sign-ins" tabIndex={-1}>
          Saved sign-ins
        </h2>
        {!login && !adding && (
          <button type="button" className="secondary agent-row ml-auto" onClick={() => add(true)}>
            <Plus size={14} /> Add sign-in
          </button>
        )}
      </div>
      {adding && !login && (
        <form
          className="agent-card grid gap-3"
          onSubmit={async (e) => {
            e.preventDefault();
            const fields = new FormData(e.currentTarget);
            wait(true);
            setAddError("");
            const result = await window.browzer
              .agent("sign_in", String(fields.get("name")), String(fields.get("url")))
              .catch(() => false);
            if (result === true) {
              watch(true);
              add(false);
            } else if (!engineUnavailable(result)) {
              setAddError(
                result === "invalid_request"
                  ? "A saved sign-in already uses that name. Choose another name."
                  : "Browzer couldn’t open this sign-in. Check the URL and try again.",
              );
            }
            wait(false);
          }}
        >
          <label>
            Sign-in name
            <input
              className="field block mt-1 w-full"
              ref={name}
              onChange={() => setAddError("")}
              required
              maxLength={80}
              name="name"
            />
          </label>
          {addError && (
            <p role="alert" className="warning">
              {addError}
            </p>
          )}
          <label>
            Start URL
            <input
              className="field block mt-1 w-full"
              required
              type="url"
              name="url"
              placeholder="https://example.org/login"
            />
          </label>
          <p className="subtle">
            You’ll sign in yourself. This sign-in can only visit the site you enter.
          </p>
          <div className="agent-row justify-end">
            <button type="button" className="secondary" disabled={busy} onClick={() => add(false)}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={busy}>
              {busy ? "Opening…" : "Open site"}
            </button>
          </div>
        </form>
      )}
      {identities.map((i) => (
        <div key={i.id} className="agent-card">
          <strong>
            <bdi>{i.name}</bdi>
          </strong>
          {login?.identityId !== i.id && <span className="ml-2 subtle">Saved sign-in</span>}
          <p className="subtle">
            <bdi>{i.allowedSites.join(", ") || "No sites allowed"}</bdi>
          </p>
          {login?.identityId === i.id && login.saved ? (
            <div className="agent-row mt-2">
              <p role="status">Sign-in saved. Close the sign-in session before granting access.</p>
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => finish(true)}
              >
                Close sign-in
              </button>
            </div>
          ) : login?.identityId === i.id ? (
            <>
              <p className="mt-2">
                Sign in on the page below. Save once the site shows you’re signed in.
              </p>
              {active ? (
                <LiveView tabId={login.tabId} login={login.generation} />
              ) : (
                <button type="button" className="secondary" onClick={() => watch(true)}>
                  Continue sign-in
                </button>
              )}
              <p className="subtle mt-2">
                Closing this sign-in, stopping all tasks or quitting before you save discards it.
              </p>
              <div className="agent-row justify-end mt-3">
                <button
                  type="button"
                  disabled={busy}
                  className="secondary"
                  onClick={() => finish(false)}
                >
                  Cancel sign-in
                </button>
                {active && (
                  <button
                    type="button"
                    disabled={busy}
                    className="primary"
                    onClick={() => finish(true)}
                  >
                    Save sign-in
                  </button>
                )}
              </div>
            </>
          ) : (
            i.taskId && (
              <div className="agent-row mt-2">
                <div>
                  <p role="status">
                    In use by{" "}
                    <bdi>
                      {agentName(data, data.cards.find((t) => t.id === i.taskId)?.agent.id ?? "")}
                    </bdi>
                    . Only one session can use this sign-in at a time.
                  </p>
                  <details className="subtle">
                    <summary>Task details</summary>Task ID · <code>{i.taskId}</code>
                  </details>
                </div>
                <button
                  type="button"
                  className="secondary warning"
                  aria-description={`Stop the task using ${i.name}`}
                  onClick={() => i.taskId && act("stop", i.taskId)}
                >
                  Stop
                </button>
              </div>
            )
          )}
          {login?.identityId !== i.id &&
            (deletion?.id === i.id ? (
              <div className="agent-notice">
                <p>
                  Delete <bdi>{i.name}</bdi>? Agents will lose access to this sign-in.
                </p>
                {deletion.error && (
                  <p role="alert" className="warning mt-2">
                    {deletion.error}
                  </p>
                )}
                <div className="agent-row mt-2">
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={() => confirm(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="secondary warning"
                    disabled={busy}
                    onClick={() => remove(i.id)}
                  >
                    Delete sign-in
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="link warning mt-2"
                aria-description={`Delete saved sign-in ${i.name}`}
                disabled={busy}
                onClick={() => confirm({ id: i.id })}
              >
                Delete
              </button>
            ))}
        </div>
      ))}
      {!identities.length && !adding && (
        <p className="subtle">
          No saved sign-ins yet. Adding a sign-in doesn’t give agents access to it.
        </p>
      )}
    </section>
  );
}

function revokeWarning(data: Centre, grant: Centre["grants"][number]) {
  const count = data.identities.filter(
    (i) =>
      grant.resources.includes(i.id) &&
      data.cards.some((c) => c.id === i.taskId && c.agent.id === grant.agentId),
  ).length;
  return count ? `Revoking will stop ${count} ${count === 1 ? "task" : "tasks"}.` : null;
}

function Grants({ data, act, adding, add }: { data: Centre; act: Act } & SignInForm) {
  const [agent, chooseAgent] = useState("");
  const agents = permissionAgents(data);
  const [resource, chooseResource] = useState("");
  const available = data.identities.filter((i) => i.id !== data.signIn?.identityId);
  const [creating, create] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <div className="agent-row mt-8">
        <h2 id="agent-permissions" tabIndex={-1}>
          Permissions
        </h2>
        {!creating && (
          <button
            type="button"
            className="secondary agent-row ml-auto"
            onClick={() => {
              chooseAgent("");
              chooseResource("");
              create(true);
            }}
          >
            <Plus size={14} /> New permission
          </button>
        )}
      </div>
      <p className="subtle mt-1 mb-3">What agents may do without asking you first.</p>
      {creating && (
        <form
          className="agent-card grid gap-3"
          onSubmit={async (e) => {
            e.preventDefault();
            const fields = new FormData(e.currentTarget);
            setBusy(true);
            if (
              await act(
                "grant",
                String(fields.get("agent")),
                "identity",
                String(fields.get("resource")),
                fields.has("reuse"),
              )
            )
              create(false);
            setBusy(false);
          }}
        >
          <label className="min-w-0">
            Agent
            <select
              className="block w-full mt-1"
              name="agent"
              required
              value={agent}
              onChange={(e) => chooseAgent(e.target.value)}
            >
              <option value="">Choose an agent</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name ?? "Agent"} · {a.id.slice(0, 8)}
                </option>
              ))}
            </select>
          </label>
          {!agents.length && <p className="subtle">Connect an agent to create a permission.</p>}
          <label className="min-w-0">
            Saved sign-in
            <select
              className="block w-full mt-1"
              required
              name="resource"
              value={resource}
              onChange={(e) => chooseResource(e.target.value)}
            >
              <option value="">Choose a sign-in</option>
              {available.map((i) => (
                <option value={i.id} key={i.id}>
                  {i.name} · {i.allowedSites.join(", ")}
                </option>
              ))}
            </select>
          </label>
          {!available.length && !data.signIn && (
            <div className="agent-row subtle">
              No saved sign-ins yet.
              {!adding && (
                <button type="button" className="link" onClick={() => add(true)}>
                  Add sign-in
                </button>
              )}
            </div>
          )}
          {!available.length && data.signIn && (
            <p className="subtle">
              {data.signIn.saved ? "Close" : "Finish"} the open sign-in in Saved sign-ins to use it
              here.
            </p>
          )}
          <label>
            <input type="checkbox" name="reuse" /> Allow more than one use
          </label>
          <div className="agent-row">
            <span className="subtle mr-auto">Expires in one hour</span>
            <button type="button" className="secondary" onClick={() => create(false)}>
              Cancel
            </button>
            <button
              type="submit"
              className="primary"
              disabled={
                !permissionReady(
                  agents.find((a) => a.id === agent)?.id ?? "",
                  available.find((i) => i.id === resource)?.id ?? "",
                  busy,
                )
              }
            >
              Create permission
            </button>
          </div>
        </form>
      )}
      {!data.grants.length && !creating && <p className="subtle">No active permissions.</p>}
      {data.grants.map((g) => (
        <div className="row flex-wrap" key={g.id}>
          <div className="min-w-0 flex-auto basis-48">
            <strong>
              <bdi>{agentName(data, g.agentId)}</bdi>
            </strong>{" "}
            · {grants[g.operation]} ·{" "}
            <bdi>
              {g.resources
                .map((r) =>
                  g.operation === "identity"
                    ? (data.identities.find((i) => i.id === r)?.name ?? r)
                    : r,
                )
                .join(", ")}
            </bdi>
            <p className="subtle">
              {g.reusable ? "Multiple uses" : "One use"} · Expires{" "}
              {new Date(g.expiresAt).toLocaleString()}
            </p>
            <details className="subtle">
              <summary>Agent details</summary>Agent ID · <code>{g.agentId}</code>
            </details>
            {g.operation === "identity" && <p className="subtle">{revokeWarning(data, g)}</p>}
          </div>
          <button
            type="button"
            aria-description={`Revoke “${grants[g.operation]}” for ${agentName(data, g.agentId)}`}
            onClick={() => act("revoke", g.id)}
          >
            Revoke
          </button>
        </div>
      ))}
    </>
  );
}

const inboxTime = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function Inbox({ state, reveal }: { state: AgentState; reveal: (id: string) => void }) {
  const { inbox = [], unread } = state;
  return (
    <section aria-label="Inbox" className="mb-4">
      <div className="agent-row task-heading">
        <h2 id="agent-inbox" tabIndex={-1}>
          Inbox
        </h2>
        {!inbox.length && <p className="subtle">No updates yet.</p>}
        {!!inbox.length && (
          <>
            <button
              type="button"
              className="link"
              disabled={!unread}
              onClick={() => send("inbox", "readAll")}
            >
              Mark all read
            </button>
            <button
              type="button"
              className="link"
              title="Clear all inbox updates"
              onClick={() => send("inbox", "clear")}
            >
              Clear
            </button>
          </>
        )}
      </div>
      <ol className="relative max-h-64 overflow-y-auto">
        {inbox.map(({ id, title, taskId, body, kind, site, at, read }) => {
          const target = inboxTarget(state, taskId);
          const data = state.centre;
          const card = data?.cards.find((card) => card.id === taskId);
          const earlier =
            (kind === "sign_in" || kind === "approval") &&
            state.status === "connected" &&
            data &&
            !data.stale &&
            card &&
            taskStatus(card, data) === "Done" &&
            !data.verifications.some((v) => v.taskId === taskId);
          const dismiss = () => send("inbox", "dismiss", id);
          const select = () => {
            send("inbox", "read", id);
            if (target === "open") reveal(taskId);
          };
          const row = "flex min-w-0 flex-1 items-center gap-2 py-2 pr-2 text-left";
          const content = (
            <>
              <span
                className={read ? "size-2 shrink-0" : "size-2 shrink-0 rounded-full bg-(--accent)"}
              >
                {!read && <span className="sr-only">Unread</span>}
              </span>
              <span className="min-w-0 flex-1">
                <bdi className={read ? "" : "font-semibold"}>{title}</bdi>
                {site && kind !== "approval" && kind !== "sign_in" && (
                  <small>
                    {" "}
                    · <bdi>{site}</bdi>
                  </small>
                )}
                {earlier ? (
                  <>
                    <span className="block">Earlier request · Task done</span>
                    <q className="block subtle">{body}</q>
                  </>
                ) : (
                  <span className="block subtle">{body}</span>
                )}
                {target === "gone" && <small className="block">Task no longer available</small>}
              </span>
              <time className="subtle" title={new Date(at).toLocaleString()}>
                {inboxTime.format(at)}
              </time>
            </>
          );
          return (
            <li key={id} className="flex items-center gap-2">
              {target === "gone" ? (
                <div className={row}>{content}</div>
              ) : (
                <button
                  type="button"
                  className={row}
                  aria-description={target === "open" ? "Go to task" : "Mark read"}
                  onClick={select}
                >
                  {content}
                </button>
              )}
              {target === "gone" && !read && (
                <button type="button" className="link" onClick={select}>
                  Mark read
                </button>
              )}
              <Icon label={`Dismiss ${title}`} icon={X} click={dismiss} />
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function Usage({ data }: { data: Centre }) {
  const [days, setDays] = useState<1 | 7>(1);
  const [rows, setRows] = useState<Output<"agent_usage"> | null>();
  const names = new Map(data.agents.map((a) => [a.id, a.name || "Agent"]));
  const live = data.cards.some((c) => c.live);
  const tasks = data.cards.length;
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      const result = await window.browzer.agent("usage", { days }).catch(() => false);
      if (stopped) return;
      setRows(Array.isArray(result) ? result : null);
      const midnight = new Date().setHours(24, 0, 0, 0);
      timer = setTimeout(read, live ? 15000 : midnight - Date.now());
    }
    if (tasks) void read();
    else setRows([]);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [days, tasks, live]);

  return (
    <section aria-label="Usage" className="mb-4 pt-4 border-t border-(--edge)">
      <div className="agent-row task-heading">
        <h2 id="agent-usage" tabIndex={-1} className="mr-auto">
          Usage
        </h2>
        <div className="flex rounded-lg bg-(--field) p-0.5">
          {([1, 7] as const).map((n) => (
            <button
              key={n}
              type="button"
              className="rounded-md px-3 py-1 aria-pressed:bg-(--paper) aria-pressed:font-semibold aria-pressed:text-(--accent) aria-pressed:shadow-(--shadow)"
              aria-pressed={days === n}
              onClick={() => {
                if (days !== n) setRows(undefined);
                setDays(n);
              }}
            >
              {n === 1 ? "Today" : "7 days"}
            </button>
          ))}
        </div>
      </div>
      {!rows?.length ? (
        <p className="subtle" role="status">
          {rows === null
            ? "Couldn’t load usage."
            : !rows
              ? "Loading usage…"
              : days === 1
                ? "No agent activity today."
                : "No agent activity in the last 7 days."}
        </p>
      ) : (
        <section
          className="usage-scroll isolate max-h-56 overflow-auto focus-visible:outline-2 focus-visible:outline-(--accent)"
          aria-label="Metrics by agent"
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            const box = event.currentTarget;
            if (event.target !== box || box.scrollWidth <= box.clientWidth) return;
            // Chromium scrolls by pixels on arrow presses even when snapping is enabled.
            const cells = box.querySelectorAll<HTMLElement>("thead th:not(:first-child)");
            const first = cells[0];
            if (!first) return;
            const stops = Array.from(cells, (cell) => cell.offsetLeft - first.offsetLeft);
            const target =
              event.key === "ArrowLeft"
                ? stops.findLast((x) => x < box.scrollLeft - 1)
                : stops.find((x) => x > box.scrollLeft + 1);
            event.preventDefault();
            if (target !== undefined) box.scrollLeft = target;
          }}
        >
          <p className="subtle sticky left-0 mb-1 text-xs">
            Scroll sideways or use the arrow keys for more columns.
          </p>
          <table className="text-right tabular-nums [&_th]:py-2 [&_tr>*+*]:pl-2 [&_tr>*+*]:text-right">
            <thead className="subtle sticky top-0 z-10 bg-(--paper) [&_th]:font-medium">
              <tr>
                <th className="sticky left-0 bg-(--paper) text-left">Agent</th>
                <th>Tasks</th>
                <th>Actions</th>
                <th title="New tabs">Pages</th>
                <th title="Total time tasks spent running, excluding waits">Running time</th>
                <th title="Approval requests">Approvals</th>
                <th>Failed</th>
                <th title="Tasks with an unknown outcome">Unknown</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(
                ({ agentId, tasks, actions, pages, runningMs, approvals, failed, unknown }) => (
                  <tr key={agentId} className="border-t border-(--edge)">
                    <th
                      scope="row"
                      className="sticky left-0 bg-(--paper) pr-2 text-left font-medium"
                      title={names.get(agentId) ?? agentId}
                    >
                      <bdi className="block">{names.get(agentId) || "Agent"}</bdi>
                      <small className="subtle">ID {agentId.slice(0, 8)}</small>
                    </th>
                    <td>{tasks}</td>
                    <td>{actions}</td>
                    <td>{pages}</td>
                    <td>{runningMs > 0 && runningMs < 1000 ? "<1s" : duration(runningMs)}</td>
                    <td>{approvals}</td>
                    <td>{failed}</td>
                    <td>{unknown}</td>
                  </tr>
                ),
              )}
            </tbody>
          </table>
        </section>
      )}
    </section>
  );
}

// Keep the view choice for this renderer session, including trips to other pages.
let preferGrid = false;
const views = { List, Grid: LayoutGrid };
type Tiles = Map<string, (frame: PreviewFrame) => void>;

function Tile({
  tab,
  data,
  tiles,
  open,
}: {
  tab: ReturnType<typeof gridTabs>[number];
  data: Centre;
  tiles: Tiles;
  open: (id: string) => void;
}) {
  const { card, id, label } = tab;
  const settings = useContext(AgentContext);
  const previews = settings?.previews !== false;
  const watch = useContext(WatchContext);
  const watching = watch?.selected === id;
  const driving = data.held[id] !== undefined;
  const status = taskStatus(card, data);
  const position = card.tabs.length > 1 ? `${label} of ${card.tabs.length}` : label;
  const requested = card.handoffs.some((row) => row.request?.tabId === id);
  const detail = requested
    ? "Takeover requested"
    : card.tabs.length === 1 && (card.state === "waiting_auth" || card.state === "waiting_website")
      ? labels[card.state]
      : "";
  const [frame, show] = useState<PreviewFrame>();
  const thumbnail = previews && !driving && !watching && frame?.tabId === id ? frame : undefined;
  const caption = driving
    ? "You’re driving"
    : watching
      ? "Preview open"
      : tileCaption(id, thumbnail, previews);
  const site =
    previews && card.live && !driving && !watching && !thumbnail
      ? singleTabSite(card, data, status)
      : null;
  useLayoutEffect(() => {
    if (driving || watching || !previews) {
      show(undefined);
      return;
    }
    tiles.set(id, show);
    return () => {
      tiles.delete(id);
    };
  }, [tiles, id, driving, watching, previews]);
  return (
    <button
      type="button"
      className="task-tile flex flex-col min-w-0 gap-2 text-left"
      data-tile={id}
      aria-description={
        card.tabs.length > 1
          ? `Close the preview to return to ${position.toLowerCase()}.`
          : undefined
      }
      data-attention={status === "Needs you" && (requested || !card.handoffs.length)}
      onKeyDown={(e) => {
        if (e.repeat && e.key === "Enter") e.preventDefault();
      }}
      onClick={() => open(id)}
    >
      <span className="sr-only">
        {taskName(card, data)} · {status !== "You’re driving" && status}
      </span>
      <span className="tile-position grid w-full gap-2">
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex items-center gap-1.5 text-[15px] font-semibold tabular-nums">
            <Monitor size={15} aria-hidden="true" /> {position}
          </span>
          {site && (
            <bdi className="truncate" title={site}>
              {site}
            </bdi>
          )}
          {detail && !driving && !watching && <span className="warning">{detail}</span>}
          <bdi className="subtle truncate text-(length:--detail-size)" title={caption}>
            {caption}
          </bdi>
        </span>
        {previews && (
          <span className="tile-preview">
            {thumbnail && (
              <img
                alt=""
                draggable={false}
                className="absolute inset-0 size-full object-contain"
                src={`data:image/jpeg;base64,${thumbnail.base64}`}
                onError={() => show(undefined)}
              />
            )}
          </span>
        )}
        <span className="tile-watch flex shrink-0 items-center gap-1.5 font-medium text-(--accent)">
          <Eye size={14} />
          {driving || watching
            ? "View tab"
            : requested
              ? "View request"
              : card.tabs.length === 1 && card.state === "waiting_auth"
                ? "View sign-in"
                : `Watch ${label.toLowerCase()}`}
        </span>
      </span>
    </button>
  );
}

export function Grid({
  data,
  open,
  now = Date.now(),
}: {
  data: Centre;
  open: (id: string) => void;
  now?: number;
}) {
  const settings = useContext(AgentContext);
  const columns = settings?.columns;
  const [tiles] = useState<Tiles>(() => new Map());
  const tabs = gridTabs(orderedTasks(data));
  const active = tabs.length > 0 && settings?.previews !== false;
  useLayoutEffect(() => {
    if (active) return window.browzer.thumbnails((frame) => tiles.get(frame.tabId)?.(frame));
  }, [tiles, active]);
  if (!tabs.length)
    return <p className="subtle">No active tabs. Switch to List to search tasks.</p>;
  return (
    <div
      className="agent-grid"
      style={
        columns && columns !== "Auto"
          ? ({ "--agent-columns": columns } as React.CSSProperties)
          : undefined
      }
    >
      {Array.from(
        Map.groupBy(tabs, (tab) => tab.card),
        ([card, group]) => {
          const name = agentName(data, card.agent.id);
          const status = taskStatus(card, data);
          const driver = card.tabs.findIndex((id) => data.held[id] !== undefined);
          const width =
            columns && columns !== "Auto" ? Math.min(Number(columns), group.length) : group.length;
          return (
            <fieldset
              key={card.id}
              aria-label={taskName(card, data)}
              className="grid-task min-w-0"
              style={{ "--tab-count": width } as React.CSSProperties}
            >
              <div className="flex flex-wrap items-center gap-2">
                <AgentGlyph badge={agentBadge(settings, card.agent.id)} />
                <bdi className="subtle flex-1 truncate" title={name}>
                  {name}
                </bdi>
                <span className="agent-status" data-group={status}>
                  {status === "You’re driving" && driver >= 0 && group.length > 1
                    ? `Driving tab ${driver + 1}`
                    : status}
                  <StatusIcon status={status} card={card} />
                </span>
              </div>
              <div className="flex items-baseline gap-3">
                <bdi
                  className="line-clamp-2 flex-1 font-semibold wrap-anywhere"
                  title={card.objective || name}
                >
                  {taskName(card, data)}
                </bdi>
                <span className="subtle text-(length:--detail-size) tabular-nums">
                  {elapsed(card, now)}
                </span>
              </div>
              <div className="grid-task-tabs">
                {group.map((tab) => (
                  <Tile key={tab.id} tab={tab} data={data} tiles={tiles} open={open} />
                ))}
              </div>
            </fieldset>
          );
        },
      )}
    </div>
  );
}

function TaskOptions({ act }: { act: Act }) {
  return (
    <>
      <button type="button" className="icon" aria-label="Task options" popoverTarget="task-options">
        <Ellipsis size={16} />
      </button>
      <div
        id="task-options"
        popover="auto"
        className="m-0 p-3 text-(--ink) [position-area:bottom_span-left]"
        onBeforeToggle={(e) => e.currentTarget.querySelector("details")?.removeAttribute("open")}
      >
        <details>
          <summary className="cursor-pointer font-medium">Archive all finished</summary>
          <p className="mt-2">Archive finished tasks across all filters?</p>
          <p className="subtle">Pinned tasks and tasks that need you will stay.</p>
          <div className="agent-row mt-2">
            <button type="button" className="secondary" popoverTarget="task-options">
              Cancel
            </button>
            <button
              type="button"
              className="primary"
              popoverTarget="task-options"
              onClick={() => act("display", "archive_all")}
            >
              Archive
            </button>
          </div>
        </details>
      </div>
    </>
  );
}

function SavedResult({
  id,
  at,
  running,
  remove,
}: {
  id: string;
  at: number;
  running: boolean;
  remove: () => void;
}) {
  const [text, setText] = useState("");
  const [failed, fail] = useState(false);
  const [deleting, confirm] = useState(false);
  async function toggle() {
    confirm(false);
    if (text) return setText("");
    const result = await window.browzer.savedResult(id).catch(() => null);
    if (result?.at !== at) return fail(true);
    fail(false);
    setText(result.text);
  }
  return (
    <>
      <div className="agent-row">
        <button type="button" className="link" aria-expanded={!!text} onClick={toggle}>
          {text ? "Hide result" : "View result"}
        </button>
        <span className="subtle">
          Result from{" "}
          <time dateTime={new Date(at).toISOString()}>
            {new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
          </time>
        </span>
      </div>
      {failed && (
        <p role="alert" className="warning">
          Couldn’t load this result.
        </p>
      )}
      {text && (
        <div className="mt-1 rounded-lg bg-(--field) p-3">
          <div className="select-text whitespace-pre-wrap leading-relaxed" dir="auto">
            {text}
          </div>
          {!running && (
            <div className="agent-row mt-2 justify-end">
              {deleting && (
                <>
                  <span>Delete this result?</span>
                  <button
                    type="button"
                    ref={focusCancel}
                    className="secondary"
                    onClick={() => confirm(false)}
                  >
                    Cancel
                  </button>
                </>
              )}
              <button
                type="button"
                key={deleting ? "confirm" : "delete"}
                className={deleting ? "secondary warning" : "link warning"}
                onClick={() => (deleting ? remove() : confirm(true))}
              >
                {deleting ? "Confirm delete" : "Delete result"}
              </button>
            </div>
          )}
        </div>
      )}
    </>
  );
}

const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function Schedule({ task, act }: { task: SavedRow; act: (...args: SavedAction) => void }) {
  const [slot, set] = useState(task.schedule);
  if (task.mode === "shared")
    return (
      <p className="subtle mt-1">Sign-ins need your approval, so this task can’t be scheduled.</p>
    );
  const time = typeof slot === "object" ? slot.time : "09:00";
  const day = typeof slot === "object" ? slot.day : undefined;
  const timed = day === undefined ? "daily" : "weekly";
  const frequency = typeof slot === "object" ? timed : (slot ?? "off");
  function choose(value: string) {
    if (value === "off") set(undefined);
    else if (value === "hourly") set(value);
    else set(value === "weekly" ? { time, day: 1 } : { time });
  }
  const dirty = JSON.stringify(slot) !== JSON.stringify(task.schedule);
  return (
    <fieldset className="agent-row mt-2 min-w-0" disabled={!!task.progress}>
      <label className="agent-row" title="Runs only while Browzer is open.">
        Schedule
        <select value={frequency} onChange={(e) => choose(e.target.value)}>
          <option value="off">Off</option>
          <option value="hourly">Every hour</option>
          <option value="daily">Every day</option>
          <option value="weekly">Every week</option>
        </select>
      </label>
      {day !== undefined && (
        <select
          aria-label="Weekday"
          value={day}
          onChange={(e) => set({ time, day: Number(e.target.value) })}
        >
          {weekdays.map((name, i) => (
            <option key={name} value={i}>
              {name}
            </option>
          ))}
        </select>
      )}
      {typeof slot === "object" && (
        <input
          type="time"
          className="field"
          aria-label="Local time"
          value={time}
          onChange={(e) => set({ time: e.target.value, day })}
        />
      )}
      {dirty && (
        <button
          type="button"
          className="secondary"
          disabled={!time}
          onClick={() => act("schedule", task.id, slot ?? null)}
        >
          Save schedule
        </button>
      )}
      {(dirty || task.next !== undefined) && (
        <span className="subtle basis-full" role="status">
          {dirty && <strong>Unsaved changes. </strong>}
          {!time && "Enter a local time to save. "}
          {task.next !== undefined ? (
            <>
              {dirty ? "Next run on the saved schedule" : "Next run"}{" "}
              {new Date(task.next).toLocaleString(undefined, {
                dateStyle: "medium",
                timeStyle: "short",
              })}{" "}
              local time.
            </>
          ) : (
            "Scheduling is still off."
          )}{" "}
          Browzer must be open to run scheduled tasks.
        </span>
      )}
    </fieldset>
  );
}

export const ProjectChoices = createContext<Project[]>([]);

export function ProjectPicker({
  source,
  projects,
  close,
}: {
  source?: string;
  projects: Project[];
  close?: () => void;
}) {
  const [creating, create] = useState(false);
  const [name, edit] = useState("");
  if (!source && projects.length === 50)
    return <p className="subtle">You have 50 projects. Delete one to create another.</p>;
  if (!source || creating || (!projects.length && close))
    return (
      <form
        className="flex items-center gap-2 min-w-0"
        onSubmit={(e) => {
          e.preventDefault();
          send("project", ["create", name, source]);
          edit("");
          create(false);
          close?.();
        }}
      >
        <input
          className="field min-w-0 flex-1"
          aria-label="Project name"
          placeholder="Project name"
          value={name}
          maxLength={40}
          onChange={(e) => edit(e.target.value)}
        />
        <button
          className={source ? "secondary" : "primary project-create inline-flex items-center gap-2"}
          type="submit"
          disabled={!name.trim() || projects.length === 50}
        >
          {!source && <Plus size={15} aria-hidden="true" />}
          {source ? "Create and add" : "Create project"}
        </button>
        {source && !close && <Icon label="Cancel" icon={X} click={() => create(false)} />}
      </form>
    );
  return (
    <select
      aria-label="Add to project"
      className="w-40"
      value=""
      onChange={(e) => {
        if (e.target.value === "new") return create(true);
        send("project", ["add", e.target.value, source]);
        close?.();
      }}
    >
      <option value="" disabled>
        Add to project
      </option>
      {projects.map((p) => {
        const added = p.tasks.includes(source) || p.pages.some((entry) => entry.url === source);
        return (
          <option key={p.id} value={p.id} disabled={added}>
            {added ? "✓ " : ""}
            {p.name}
          </option>
        );
      })}
      {projects.length < 50 && <option value="new">New project…</option>}
    </select>
  );
}

export function SavedList({
  tasks,
  editing,
  edit,
}: {
  tasks: SavedRow[];
  editing: string;
  edit: (id: string) => void;
}) {
  const [deleting, confirm] = useState("");
  const [error, show] = useState("");
  const projects = useContext(ProjectChoices);
  async function act(...args: SavedAction) {
    show("");
    const result = await window.browzer.saved(...args).catch(() => "Couldn’t update saved tasks.");
    if (result !== true) show(result);
    confirm("");
  }
  return (
    <section aria-label="Saved tasks" className="mb-4">
      <div className="agent-row task-heading">
        <h2 id="agent-saved" tabIndex={-1}>
          Saved
        </h2>
      </div>
      {error && (
        <p role="alert" className="warning">
          {error}
        </p>
      )}
      <div className={editing ? "" : "max-h-[60dvh] overflow-y-auto"}>
        {tasks.map((task) => {
          const { id, name, mode, last, progress } = task;
          return (
            <section className="agent-card" key={id} aria-label={name}>
              {editing === id && (
                <TaskForm instructions={task.instructions} task={task} close={() => edit("")} />
              )}
              {(editing !== id || progress) && (
                <div className="agent-row">
                  <div className="flex-1 min-w-40">
                    <strong>
                      <bdi>{name}</bdi>
                    </strong>
                    <p className="subtle">
                      {task.kind === "research" && "Research report · "}
                      {accessLabels[mode]} ·{" "}
                      {last ? (
                        <>
                          <time dateTime={new Date(last.at).toISOString()}>
                            {new Date(last.at).toLocaleString(undefined, {
                              dateStyle: "medium",
                              timeStyle: "short",
                            })}
                          </time>
                          {" · "}
                          <bdi>{progress ?? last.outcome}</bdi>
                        </>
                      ) : (
                        "Never run"
                      )}
                    </p>
                    {!progress && last?.message && (
                      <p className={last.outcome === "Done" ? "subtle" : "warning"}>
                        {last.message}
                      </p>
                    )}
                  </div>
                  {progress ? (
                    <button
                      type="button"
                      className="secondary warning agent-row"
                      onClick={() => act("stop", id)}
                    >
                      <CircleStop size={14} /> Stop
                    </button>
                  ) : deleting === id ? (
                    <>
                      <span>
                        Delete the saved task “<bdi>{name}</bdi>”?
                      </span>
                      <button type="button" className="secondary" onClick={() => confirm("")}>
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="secondary warning"
                        onClick={() => act("delete", id)}
                      >
                        Delete task
                      </button>
                    </>
                  ) : (
                    <>
                      <ProjectPicker source={id} projects={projects} />
                      <button type="button" className="secondary" onClick={() => act("run", id)}>
                        Run
                      </button>
                      <button type="button" className="link" onClick={() => edit(id)}>
                        Edit
                      </button>
                      <button type="button" className="link subtle" onClick={() => confirm(id)}>
                        Delete
                      </button>
                    </>
                  )}
                </div>
              )}
              {editing !== id && (
                <Schedule key={JSON.stringify(task.schedule)} task={task} act={act} />
              )}
              {editing !== id && task.resultAt !== undefined && (
                <SavedResult
                  key={task.resultAt}
                  id={id}
                  at={task.resultAt}
                  running={!!progress}
                  remove={() => act("deleteResult", id)}
                />
              )}
            </section>
          );
        })}
      </div>
    </section>
  );
}

function focusCancel(button: HTMLButtonElement | null) {
  button?.focus({ preventScroll: true });
}

function focusItem(target: HTMLElement | null) {
  if (!target) return;
  // The same clearance applies to section jumps and ordinary keyboard navigation.
  const heading = target.closest(".agents")?.querySelector<HTMLElement>(".agent-heading");
  target.style.scrollMarginTop = `calc(var(--agent-clearance, ${heading?.offsetHeight ?? 0}px) + 12px)`;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: "start" });
}

function jumpTo(id: string, label: string) {
  return (
    <button
      type="button"
      className="link py-1 text-(--accent)"
      onClick={() => focusItem(document.getElementById(id))}
    >
      {label}
    </button>
  );
}

export function Agents({ state, privateMode }: { state: AgentState; privateMode?: boolean }) {
  const { status, centre: data } = state;
  const engine = status === "connected" ? (data?.engine ?? "running") : "running";
  const watch = useContext(WatchContext);
  const focused = watch?.stage
    ? data?.cards.find((c) => c.tabs.includes(watch.selected))
    : undefined;
  const [showGrid, setGrid] = useState(preferGrid);
  const [editing, edit] = useState("");
  const saved = privateMode ? undefined : state.saved;
  const grid = showGrid && !privateMode && !!data?.agents.length && status === "connected";
  const layout = focused ? `${watch?.selected}:${watch?.panel}` : grid ? "grid" : "list";
  const arming = useArming(
    data && (data.approvals.length || data.verifications.length)
      ? layout +
          [...data.approvals, ...data.verifications, ...data.grants].map((a) => a.id).join(",")
      : "",
  );
  const [adding, add] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("All tasks");
  const [local, setLocal] = useState("");
  const [connections, showConnections] = useState(false);
  const { selected, select } = watch ?? { selected: local, select: setLocal };
  const returnTile = useRef("");
  const article = useRef<HTMLElement>(null);
  const showSections = !privateMode && status === "connected" && !!data;
  useLayoutEffect(() => {
    if (layout !== "list") return;
    const page = article.current;
    const heading = page?.querySelector<HTMLElement>(".agent-heading");
    if (!page || !heading) return;
    const sections = showSections && page.querySelector<HTMLElement>(".agent-sections");
    const measure = () => {
      const links =
        sections && getComputedStyle(sections).position === "sticky" ? sections.offsetHeight : 0;
      page.style.setProperty("--agent-bar", `${heading.offsetHeight}px`);
      page.style.setProperty("--agent-clearance", `${heading.offsetHeight + links}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(heading, { box: "border-box" });
    if (sections) observer.observe(sections, { box: "border-box" });
    return () => {
      observer.disconnect();
      page.style.removeProperty("--agent-bar");
      page.style.removeProperty("--agent-clearance");
    };
  }, [layout, showSections]);
  useLayoutEffect(() => {
    if (!returnTile.current) return;
    if (focused?.id) {
      if (selected === returnTile.current && document.activeElement === document.body)
        document.querySelector<HTMLElement>(".watch-view")?.focus({ preventScroll: true });
      return;
    }
    const id = returnTile.current;
    returnTile.current = "";
    // Closing Watch explicitly clears the selection. A task ending in the background doesn't.
    if (grid && !selected) {
      const tile = article.current?.querySelector<HTMLElement>(`[data-tile="${CSS.escape(id)}"]`);
      if (tile) focusItem(tile);
    }
  }, [focused?.id, grid, selected]);
  const revealed = useRef("");
  const reveal = useCallback(
    (id: string | null) => {
      returnTile.current = "";
      select("");
      if (id) setGrid(false);
      setQuery("");
      setFilter(id && data?.display?.[id] === "archived" ? "Archived" : "All tasks");
      requestAnimationFrame(() => {
        if (!id) return document.querySelector(".agents")?.scrollIntoView({ block: "start" });
        focusItem(document.querySelector(`[data-review-task="${id}"], [data-task="${id}"]`));
      });
    },
    [select, data?.display],
  );
  useLayoutEffect(() => {
    if (!state.reveal || state.reveal.token === revealed.current) return;
    revealed.current = state.reveal.token;
    reveal(state.reveal.taskId);
  }, [state.reveal, reveal]);
  useLayoutEffect(() => {
    // Full watch unmounts the editor. Do not reopen a blank form on return.
    if (focused?.id) edit("");
    window.browzer.send("watchingTask", focused?.id ?? null);
  }, [focused?.id]);
  const [now, setNow] = useState(Date.now);
  const live = data?.cards.some((card) => card.live);
  const [error, setError] = useState<AgentAction[0] | { signInError: string } | null>(null);
  useEffect(() => {
    void window.browzer.agent("refresh");
  }, []);
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  async function act(...args: AgentAction) {
    setError(null);
    const result = await window.browzer.agent(...args);
    if (
      result !== true &&
      !engineUnavailable(result) &&
      !["approve_once", "reject", "always_allow"].includes(args[0])
    )
      setError(typeof result === "object" && "signInError" in result ? result : args[0]);
    return result === true;
  }
  function viewPage(tabId: string) {
    select(tabId, true);
    if (focused && watch?.narrow) watch.setPanel(false);
  }
  const reviews = data?.approvals
    .filter((a) => !focused || a.review.taskId === focused.id)
    .map((a) => (
      <Review
        key={a.id}
        arming={arming}
        allowed={siteGranted(a, data.grants)}
        request={a}
        name={agentName(data, a.review.agentId)}
        card={data.cards.find((card) => card.id === a.review.taskId)}
        viewPage={viewPage}
        act={act}
      />
    ));
  if (focused && data)
    return (
      <>
        {error && (
          <p role="alert" className="warning">
            Browzer couldn’t make that change. Check the task and try again.
          </p>
        )}
        <Task
          key={focused.id}
          card={focused}
          data={data}
          now={now}
          selected={selected}
          select={select}
          act={act}
          reviews={reviews}
        />
      </>
    );
  const activeTasks = data?.cards.some(
    (card) => card.live && ["Working", "Needs you", "Paused"].includes(taskStatus(card, data)),
  );
  const list = data && taskList(data, filter, query, selected, grid);
  const matches = list?.archivedMatches ?? 0;
  const headings: Record<number, string> = list?.pinned
    ? { 0: "Pinned", [list.pinned]: "Other tasks" }
    : {};
  const inbox = <Inbox state={state} reveal={reveal} />;
  const showInboxFirst = !grid && !!state.inbox?.length;
  return (
    <article ref={article} className="agents" data-grid={grid}>
      <div className="agent-row agent-heading">
        <h1>Agents</h1>
        <div className="mr-auto">
          {saved && editing !== "new" && !saved.some((task) => task.id === editing) && (
            <button type="button" className="primary agent-row" onClick={() => edit("new")}>
              <Plus size={16} /> New task
            </button>
          )}
        </div>
        {!privateMode && status === "connected" && !!data?.agents.length && (
          <div className="flex rounded-lg bg-(--field) p-0.5">
            {Object.entries(views).map(([name, Graphic]) => (
              <button
                type="button"
                key={name}
                className="flex items-center gap-1 rounded-md px-3 py-1 aria-pressed:bg-(--paper) aria-pressed:font-semibold aria-pressed:text-(--accent) aria-pressed:shadow-(--shadow)"
                aria-label={name}
                title={name}
                aria-pressed={grid === (name === "Grid")}
                onClick={() => {
                  preferGrid = name === "Grid";
                  setGrid(preferGrid);
                }}
              >
                <Graphic size={14} /> {name}
              </button>
            ))}
          </div>
        )}
        {status === "connected" && !data?.emergencyStopped && (
          <button
            type="button"
            className={activeTasks ? "link warning agent-row stop-all" : "link subtle agent-row"}
            title="Command or Control + Option or Alt + Shift + ."
            onClick={() => act("emergency_stop")}
          >
            <CircleStop size={16} /> Stop all agents <kbd>⌘⌥⇧.</kbd>
          </button>
        )}
        {status === "connected" && data?.emergencyStopped && (
          <div className="agent-row agent-notice w-full" role="status">
            <CircleStop size={16} />
            <div className="flex-1">
              <strong>All agents are stopped</strong>
              <p>Resuming allows new work. Stopped tasks won’t restart.</p>
            </div>
            <button type="button" className="secondary" onClick={() => act("emergency_resume")}>
              Resume
            </button>
          </div>
        )}
      </div>
      {showSections && (
        <nav
          aria-label="Agent sections"
          className="agent-sections mb-3 flex flex-wrap items-center gap-x-4"
        >
          <span className="subtle">Jump to</span>
          {!!state.inbox?.length && jumpTo("agent-inbox", "Inbox")}
          {!grid && !!data.agents.length && jumpTo("agent-tasks", "Tasks")}
          {!!saved?.length && jumpTo("agent-saved", "Saved tasks")}
          {jumpTo("agent-usage", "Usage")}
          {!!data.agents.length && jumpTo("agent-permissions", "Permissions")}
          {jumpTo("agent-sign-ins", "Sign-ins")}
        </nav>
      )}
      {engine !== "running" && (
        <div className="agent-row agent-notice" role={engine === "failed" ? "alert" : "status"}>
          <span className="flex-1">{engineMessages[engine]}</span>
          {engine === "failed" && (
            <button className="primary" type="button" onClick={() => act("restart")}>
              Restart service
            </button>
          )}
        </div>
      )}
      {error && !(error === "save_sign_in" && data?.signIn?.saved) && (
        <p role="alert" className="warning">
          {typeof error === "object"
            ? error.signInError
            : "Browzer couldn’t make that change. Check the task and try again."}
        </p>
      )}
      {data?.stale && (
        <p role="status" className="agent-row agent-notice">
          <TriangleAlert size={16} />
          Agent activity may be out of date. Trying again…
        </p>
      )}
      {status === "starting" && <p role="status">Connecting to the agent service…</p>}
      {status === "external" && (
        <>
          <p>
            Agents are running without a control centre. Restarting will stop all their tasks so you
            can manage new ones here.
          </p>
          <button className="secondary warning mt-4" type="button" onClick={() => act("replace")}>
            Stop all tasks and restart service
          </button>
        </>
      )}
      {status === "disconnected" && (
        <>
          <p role="alert">Agent service disconnected. Restarting won’t resume interrupted tasks.</p>
          <button className="primary mt-4" type="button" onClick={() => act("restart")}>
            Restart service
          </button>
        </>
      )}
      {status === "connected" && data && !!(data.approvals.length || data.verifications.length) && (
        <>
          <h2>Needs you</h2>
          {reviews}
          {data.verifications.map((record) => (
            <VerificationCard
              key={record.id}
              record={record}
              name={agentName(data, record.agentId)}
              act={act}
              arming={arming}
            />
          ))}
        </>
      )}
      {saved && editing === "new" && (
        <section className="agent-card mb-4" aria-label="New task">
          <TaskForm instructions="" close={() => edit("")} />
        </section>
      )}
      {showInboxFirst && inbox}
      {status === "connected" &&
        data &&
        (!data.agents.length ? (
          <div className="setup">
            No agents connected yet.{" "}
            {privateMode ? (
              "Open Settings in a regular window to connect an agent."
            ) : (
              <button
                type="button"
                className="secondary"
                onClick={() => openSettings("connections")}
              >
                Open Agent connections in Settings
              </button>
            )}
          </div>
        ) : (
          <section className="task-list">
            <div className="agent-row task-heading">
              <h2 className="mr-auto" id="agent-tasks" tabIndex={-1}>
                {grid ? "Active tabs" : "Tasks"}
              </h2>
              {!grid && !privateMode && (
                <label className="page-search">
                  <Search size={15} />
                  <input
                    type="search"
                    aria-label="Search tasks"
                    placeholder="Search tasks"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.stopPropagation();
                        setQuery("");
                      }
                    }}
                  />
                </label>
              )}
              <select
                hidden={grid}
                aria-label="Filter tasks"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              >
                {["All tasks", ...statuses, "Archived"].map((f) => (
                  <option key={f}>{f}</option>
                ))}
              </select>
              {!grid &&
                filter !== "Archived" &&
                data.cards.some((c) => !data.display?.[c.id] && canArchive(c, data)) && (
                  <TaskOptions act={act} />
                )}
            </div>
            {grid && (
              <Grid
                now={now}
                data={data}
                open={(id) => {
                  returnTile.current = id;
                  viewPage(id);
                }}
              />
            )}
            {!grid && !list?.cards.length && !!matches && (
              <p role="status">
                No results. {matches} archived {matches === 1 ? "task matches" : "tasks match"}.{" "}
                <button type="button" className="underline" onClick={() => setFilter("Archived")}>
                  Show archived
                </button>
              </p>
            )}
            {!grid && !list?.cards.length && !matches && (
              <p className="subtle">
                {query.trim()
                  ? "No tasks match."
                  : data.cards.length
                    ? "No tasks match this filter."
                    : "No tasks yet."}
              </p>
            )}
            {list?.cards.map((card, index) => (
              <Task
                key={card.id}
                heading={headings[index]}
                privateMode={privateMode}
                card={card}
                data={data}
                act={act}
                now={now}
                selected={selected}
                select={select}
              />
            ))}
          </section>
        ))}
      {!!saved?.length && <SavedList tasks={saved} editing={editing} edit={edit} />}
      {!showInboxFirst && inbox}
      {status === "connected" && data && <Usage data={data} />}
      {status === "connected" && data && !!data.agents.length && (
        <>
          <Grants data={data} act={act} adding={adding} add={add} />
          {!!data.changes.length && (
            <details
              className="agent-card mt-6"
              open={connections}
              onToggle={(e) => showConnections(e.currentTarget.open)}
            >
              <summary>Recent connections and permissions</summary>
              <ol aria-label="Agent activity">
                {data.changes.map((e) => (
                  <li
                    className="agent-row"
                    key={
                      e.type === "connection"
                        ? `${e.connectionId}-${e.operation}`
                        : `${e.grantId}-${e.operation}`
                    }
                  >
                    <time className="subtle">{at(e.at)}</time>
                    <bdi>{agentName(data, e.agentId)}</bdi>
                    {activity(e)}
                  </li>
                ))}
              </ol>
            </details>
          )}
        </>
      )}
      {status === "connected" && data && (
        <Identities data={data} act={act} adding={adding} add={add} />
      )}
    </article>
  );
}
