import {
  agentText,
  type Input,
  type Output,
  type PreviewFrame,
  type PreviewPointer,
  type ServiceEvent,
  type TaskEvent,
  type TaskState,
  type Verification,
} from "@browzer/protocol";
import type { AgentAction } from "./contract";
import type { taskDisplay } from "./model";
import type { InboxEntry } from "./notify";
import type { SavedRow } from "./saved-tasks";

export const labels = {
  created: "Starting",
  queued: "Queued",
  running: "Working",
  waiting_website: "Waiting for the site",
  waiting_approval: "Needs you",
  waiting_auth: "Waiting for sign-in",
  human_controlled: "You’re driving",
  paused: "Paused",
  recovering: "Recovering",
  completed: "Done",
  failed: "Failed",
  cancelled: "Stopped",
  outcome_unknown: "Outcome unknown",
} satisfies Record<TaskState, string>;

export function group(state: TaskState) {
  switch (state) {
    case "failed":
    case "outcome_unknown":
      return "Failed";
    case "cancelled":
    case "completed":
      return "Finished";
    case "waiting_approval":
    case "waiting_auth":
    case "human_controlled":
      return "Waiting on you";
    case "recovering":
    case "paused":
      return labels[state];
    default:
      return "Running";
  }
}

type Request = Output<"approvals_list">[number];
export type Approval = Omit<Request, "review"> & {
  tabId: string;
  generation: number;
  folder?: string;
  review: Omit<Request["review"], "request">;
};
export const siteDuration = 8 * 3600000;
export function siteAccess({ review }: Approval) {
  const { operation, grantableOrigin, agentId } = review;
  if (
    operation === "site_access" ||
    operation === "purchase" ||
    operation === "download_export" ||
    !grantableOrigin
  )
    return null;
  return { agentId, operation, resources: [grantableOrigin], reusable: true };
}

export function siteGranted({ review }: Approval, grants: Centre["grants"]) {
  const { agentId, operation, grantableOrigin } = review;
  return (
    !!grantableOrigin &&
    grants.some(
      (g) =>
        g.agentId === agentId &&
        g.operation === operation &&
        g.resources.includes(grantableOrigin) &&
        g.expiresAt > Date.now(),
    )
  );
}

export function pending(a: Pick<Approval, "expiresAt" | "status">, now: number) {
  return a.status === "pending" && now < a.expiresAt;
}

export function activation(armed: boolean, detail: number, samePress: boolean) {
  return armed && (!detail || samePress);
}

type HumanInput = Input<"human_input">["input"];

// One sender per control period. Never replay a move across a button press or key.
export function forwardInput(send: (input: HumanInput) => Promise<void>) {
  let moving = false;
  let latest: HumanInput | undefined;
  return function forward(input: HumanInput) {
    latest = undefined;
    if (input.kind !== "move") return void send(input);
    if (moving) {
      latest = input;
      return;
    }
    moving = true;
    void send(input).finally(() => {
      moving = false;
      if (latest) forward(latest);
    });
  };
}

export function pointerMark(
  image: Pick<HTMLElement, "offsetLeft" | "offsetTop" | "offsetWidth" | "offsetHeight">,
  viewport: { width: number; height: number },
  { x, y, timestamp }: PreviewPointer["pointer"],
  now = Date.now(),
) {
  const duration = 900 - Math.max(0, now - timestamp);
  if (duration <= 0 || x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) return;
  return {
    left: image.offsetLeft + (x / viewport.width) * image.offsetWidth,
    top: image.offsetTop + (y / viewport.height) * image.offsetHeight,
    duration,
  };
}

export function point(
  box: Pick<DOMRect, "left" | "top" | "width" | "height">,
  width: number,
  height: number,
  clientX: number,
  clientY: number,
) {
  const x = (clientX - box.left) / box.width;
  const y = (clientY - box.top) / box.height;
  return x >= 0 && y >= 0 && x < 1 && y < 1 ? { x: x * width, y: y * height } : null;
}

// The runtime binds the visible page text and a digest of the reviewed target.
// Older or different detail formats must stay visible verbatim.
export function reviewText(details: string) {
  try {
    const pair: unknown = JSON.parse(details);
    if (
      Array.isArray(pair) &&
      pair.length === 2 &&
      typeof pair[0] === "string" &&
      typeof pair[1] === "string" &&
      /^[a-f0-9]{64}$/.test(pair[1])
    )
      return { text: pair[0] as string, digest: pair[1] as string };
  } catch {
    // Plain text is valid too.
  }
  return { text: details, digest: null };
}

// The runtime prepends the button name. Keep unknown formats and nonempty or masked
// fields verbatim. Only the empty expiry pair has no additional information.
export function pageEvidence(review: Approval["review"]) {
  const { text, digest } = reviewText(review.details);
  const label = review.actionLabel;
  if (!digest || !label || review.operation === "download_export") return { text, digest };
  const rest =
    text === label ? "" : text.startsWith(`${label}\n`) ? text.slice(label.length + 1) : text;
  return {
    text: review.operation === "purchase" ? rest.replace(/^expiry: $/gm, "") : rest,
    digest,
  };
}

export const engineMessages = {
  running: "",
  stopped:
    "The agent browser stopped. It will start again with the next task. Check anything that was in progress before retrying it.",
  starting: "Starting the agent browser…",
  failed: "The agent browser could not start.",
};
export type Engine = keyof typeof engineMessages;
export const engineUnavailable = (code: unknown) => code === "engine_unavailable";
export type LiveEvent = ServiceEvent | { type: "engine"; state: Engine; at: number };

export function activity(e: LiveEvent) {
  if (e.type === "engine") return engineMessages[e.state];
  if (e.type === "connection") return `Agent ${e.operation}`;
  if (e.type === "grant") return `Permission ${e.operation === "consumed" ? "used" : e.operation}`;
  if (e.type !== "state") return "";
  if (e.message) return e.state === "completed" ? `Result from agent · ${e.message}` : e.message;
  if (!e.operation) return labels[e.state];
  if (e.operation === "cancel_too_late") return "Too late to cancel the action";
  const step = recordActivity([], e);
  if (step) return step.text;
  const action = e.kind === "goto" ? "Navigate" : (e.kind ?? e.operation);
  const text = action.replaceAll("_", " ");
  return (
    text.charAt(0).toUpperCase() +
    text.slice(1) +
    (e.outcome ? ` · ${e.outcome.replaceAll("_", " ")}` : "")
  );
}

const actions = new Map<string, [string, string]>([
  ["goto", ["Opening a page", "Opened a page"]],
  ["back", ["Going back", "Went back"]],
  ["forward", ["Going forward", "Went forward"]],
  ["reload", ["Reloading the page", "Reloaded the page"]],
  ["wait", ["Waiting", "Finished waiting"]],
  ["snapshot", ["Checking the page", "Checked the page"]],
  ["text", ["Reading the page", "Read the page"]],
  ["click", ["Clicking an element", "Clicked an element"]],
  ["submit", ["Submitting a form", "Submitted a form"]],
  ["hover", ["Hovering over an element", "Hovered over an element"]],
  ["paste", ["Pasting into a field", "Pasted into a field"]],
  ["fill", ["Filling in a field", "Filled in a field"]],
  ["select", ["Choosing an option", "Chose an option"]],
  ["scroll", ["Scrolling the page", "Scrolled the page"]],
  ["screenshot", ["Taking a screenshot", "Took a screenshot"]],
]);

const operations = new Map([
  ["tab_create", "Opened a tab"],
  ["tab_close", "Closed a tab"],
  ["approval_request", "Asked for approval"],
  ["approval_approved", "Approval granted"],
  ["approval_denied", "Approval declined or expired"],
  ["handoff_request", "Asked you to take over"],
  ["takeover", "You took control"],
  ["handback", "Returned control to the agent"],
]);

export type Recent = {
  at: number;
  text: string;
  agent: boolean;
  resolved?: boolean;
  actionId?: string | undefined;
  request?: { tabId: string; reason: string };
};

export function recordActivity(recent: Recent[], e: TaskEvent) {
  const { operation, actionId, outcome } = e;
  if (!operation || e.human) return;
  const transfer = operation === "takeover" || operation === "handback";
  if (!transfer && (e.state === "human_controlled" || e.state === "paused")) return;
  const agent = operation === "task_progress";
  let text = operation === "verification_resolve" ? e.message : operations.get(operation);
  const tabId = operation === "handoff_request" ? e.tabId : undefined;
  let reason = "";
  if (agent || tabId) {
    reason = agentText(e.message ?? "");
    if (agent) text = reason;
  }
  if (operation === "download_export")
    text = e.outcome === "completed" ? "Saved a download" : "Download export failed";
  if (operation === "action_run" && e.kind) {
    const verbs = actions.get(e.kind);
    if (!verbs) return;
    if (actionId && outcome) {
      const start = recent.findIndex((row) => row.actionId === actionId);
      if (start >= 0) recent.splice(start, 1);
    }
    if (outcome === "approval_required") return;
    text = !outcome
      ? verbs[0]
      : outcome === "completed"
        ? verbs[1]
        : outcome === "outcome_unknown"
          ? `${verbs[0]} · result unknown`
          : `${verbs[0]} · failed`;
    if (outcome === "completed") {
      if (e.kind === "goto" && e.host) text = `Opened ${e.host}`;
      if (e.kind === "click" && e.controlLabel) text = `Pressed “${e.controlLabel}”`;
    }
  }
  if (!text) return;
  const row: Recent = { at: e.at, text, agent, actionId };
  if (operation === "verification_resolve") row.resolved = true;
  if (tabId) row.request = { tabId, reason };
  recent.unshift(row);
  if (recent.length > 8) recent.pop();
  return row;
}

// Only replace action dispatches. A late cancellation shares the action ID.
function pairedEvents(events: ServiceEvent[]) {
  const isAction = (e: ServiceEvent): e is TaskEvent & { actionId: string } =>
    e.type === "state" && e.operation === "action_run" && !!e.actionId;
  const settled = new Set(events.flatMap((e) => (isAction(e) && e.outcome ? [e.actionId] : [])));
  return events.filter((e) => !isAction(e) || e.outcome || !settled.has(e.actionId));
}

export function activityLog(events: ServiceEvent[]): Recent[] {
  return pairedEvents(events).map((e) => {
    const agent =
      e.type === "state" && (e.operation === "task_progress" || e.operation === "handoff_request");
    return { at: e.at, agent, text: agent ? agentText(e.message ?? "") : activity(e) };
  });
}

export function watchSteps(events: ServiceEvent[]) {
  return pairedEvents(events).flatMap((e) => {
    if (e.type !== "state") return [];
    const row = recordActivity([], e);
    if (!row) return [];
    const failed = !!e.outcome && e.outcome !== "completed";
    const pending = e.operation === "action_run" && !e.outcome;
    return [{ row, failed, pending, declined: e.operation === "approval_denied" }];
  });
}

// Fold only the new events. The service may prune the beginning of a task's history.
type Facts = {
  submitted: number;
  hosts: string[];
  unanswered: string[];
  sites: Record<string, Record<string, number>>;
  reviews: Record<NonNullable<TaskEvent["reviewDecision"]>, number>;
  saved: number;
  files: string[];
  takeover: boolean;
  unknown: string[];
  decisions: string[];
  readsOnly: boolean;
  reads: number;
  pending: string[];
  finished: boolean;
};

const confirmed = [
  "The owner confirmed it went through.",
  "The owner confirmed it did not go through.",
];
const dismissed = "The owner dismissed verification.";
const requests = {
  submit: "request",
  purchase: "purchase request",
  send: "send request",
  delete: "deletion request",
};

export function taskFacts(events: TaskEvent[], old?: Facts): Facts {
  const facts: Facts = old
    ? { ...old, sites: { ...old.sites }, reviews: { ...old.reviews }, files: [...old.files] }
    : {
        submitted: 0,
        hosts: [],
        unanswered: [],
        sites: {},
        reviews: { allowed: 0, rejected: 0, expired: 0, cancelled: 0 },
        saved: 0,
        files: [],
        takeover: false,
        unknown: [],
        decisions: [],
        readsOnly: events[0]?.state === "created",
        reads: 0,
        pending: [],
        finished: false,
      };
  const hosts = new Set(facts.hosts);
  const unanswered = new Set(facts.unanswered);
  const pending = new Set(facts.pending);
  const unknown = new Set(facts.unknown);
  const decisions = new Set(facts.decisions);
  for (const e of events) {
    const { operation, outcome, kind, actionId } = e;
    facts.finished = e.state === "completed";
    const human = e.human || e.state === "human_controlled";
    if (human) facts.readsOnly = false;
    else {
      if (operation === "action_run" && kind === "goto" && outcome === "completed" && e.host) {
        const host = URL.parse(`https://${e.host}`)?.hostname;
        if (host && host === e.host.toLowerCase()) hosts.add(host);
      }
      const site = e.actionOrigin && URL.parse(e.actionOrigin)?.hostname;
      if (site) hosts.add(site);
      if (operation === "approval_request" && e.approvalId) unanswered.add(e.approvalId);
      if (
        e.reviewDecision &&
        (operation === "approval_approved" || operation === "approval_denied")
      ) {
        if (e.approvalId) unanswered.delete(e.approvalId);
        facts.reviews[e.reviewDecision]++;
      }
      if (operation === "download_export" && outcome === "completed") {
        facts.saved++;
        if (e.savedName && facts.files.length < 5) facts.files.push(e.savedName);
      }
    }
    if (!operation || ["tab_create", "tab_close", "task_progress"].includes(operation)) continue;
    if (
      operation === "action_run" &&
      actionId &&
      ["goto", "wait", "snapshot", "text", "table", "screenshot"].includes(kind ?? "")
    ) {
      if (!outcome) pending.add(actionId);
      else if (!pending.delete(actionId) || outcome !== "completed") facts.readsOnly = false;
      else if (kind !== "wait") facts.reads++;
      if (outcome !== "outcome_unknown") continue;
    }
    facts.readsOnly = false;
    if (operation === "action_run") {
      if (outcome === "completed") {
        if (e.consequence) {
          const origin = e.actionOrigin ?? "";
          const counts = { ...facts.sites[origin] };
          const label =
            e.consequence === "submit" && kind === "submit" ? "form" : requests[e.consequence];
          counts[label] = (counts[label] ?? 0) + 1;
          facts.sites[origin] = counts;
        } else if (kind === "submit") facts.submitted++;
      }
      if (outcome === "outcome_unknown") unknown.add(actionId ?? "");
    }
    if (operation === "takeover") facts.takeover = true;
    if (operation === "verification_resolve" && actionId) {
      // Match the fixed service wording. Never reuse a progress or result message.
      const decision = confirmed.find((label) => label === e.message);
      if (decision) {
        unknown.delete(actionId);
        decisions.add(decision);
      } else if (e.message === dismissed) {
        unknown.add(actionId);
        decisions.add(dismissed);
      }
    }
  }
  return {
    ...facts,
    hosts: [...hosts],
    unanswered: [...unanswered],
    pending: [...pending],
    unknown: [...unknown],
    decisions: [...decisions],
  };
}

function names(items: string[], limit: number, total = items.length) {
  const shown = items.slice(0, limit).map(agentText);
  const more = total - shown.length;
  return shown.join(", ") + (more ? ` and ${more} more` : "");
}

export function taskHighlights({ facts, state, result }: Pick<Card, "facts" | "state" | "result">) {
  const rows: [string, string][] = [];
  if (facts) {
    if (facts.hosts.length) rows.push(["Sites", names(facts.hosts, 6)]);
    const totals = Object.entries(facts.reviews).filter(([, n]) => n);
    const count = totals.reduce((sum, [, n]) => sum + n, facts.unanswered.length);
    if (count) {
      const decisions = totals.map(([outcome, n]) => `${n} ${outcome}`);
      rows.push([
        "Reviews",
        [`${count} review${count === 1 ? "" : "s"}`, ...decisions].join(" · "),
      ]);
    }
    if (facts.files.length) rows.push(["Saved files", names(facts.files, 5, facts.saved)]);
  }
  if (state === "completed" && result) rows.push(["Result from agent", agentText(result)]);
  return rows;
}

export function taskEffects(
  { facts, state }: Pick<Card, "facts" | "state">,
  view: "panel" | "card" = "panel",
) {
  const unknown =
    !!facts?.unknown.length || (state === "outcome_unknown" && !facts?.decisions.length);
  const parts = [];
  if (unknown) parts.push(labels.outcome_unknown);
  if (facts) {
    const { submitted, saved, takeover, readsOnly, reads, pending, finished, decisions } = facts;
    if (submitted) parts.push(`Submitted ${submitted} ${submitted === 1 ? "form" : "forms"}`);
    for (const [origin, counts] of Object.entries(facts.sites)) {
      const site = origin && ` on ${new URL(origin).host}`;
      for (const [label, n] of Object.entries(counts))
        parts.push(`Submitted ${n === 1 ? `a ${label}` : `${n} ${label}s`}${site}`);
    }
    if (saved && !facts.files.length)
      parts.push(`Saved ${saved} ${saved === 1 ? "download" : "downloads"}`);
    if (view === "panel") {
      if (facts.files.length) parts.push(`Saved ${names(facts.files, 3, saved)}`);
      for (const [decision, n] of Object.entries(facts.reviews)) {
        if (!n) continue;
        const count = `${n} request${n === 1 ? "" : "s"}`;
        parts.push(
          decision === "allowed" || decision === "rejected"
            ? `You ${decision} ${count}`
            : `${count} ${decision}`,
        );
      }
    }
    if (takeover) parts.push("You took control");
    parts.push(...decisions);
    if (finished && readsOnly && reads && !pending.length)
      parts.push("Only page reads were recorded.");
  }
  return { unknown, text: parts.join(" · ") };
}

export type ListedTask = Output<"tasks_list">[number];
export type Card = ListedTask & {
  live: boolean;
  sharedSites?: string[] | undefined;
  visitedHosts?: string[];
  facts?: Facts;
  engine?: Output<"session_list">[number]["engine"];
  tabs: string[];
  reviewTab?: { id: string; generation: number };
  start: number;
  lastAt: number;
  recent: Recent[];
  handoffs: Recent[];
  revision: number;
  tail: number;
};
export const cardGroup = (card: Card) =>
  card.handoffs.length ? "Waiting on you" : group(card.state);
export type Centre = {
  display?: ReturnType<typeof taskDisplay.parse>;
  emergencyStopped: boolean;
  verifications: Verification[];
  stale: boolean;
  held: Record<string, number>;
  agents: Output<"agents_list">;
  identities: (Output<"identity_list">[number] & { taskId: string | undefined })[];
  signIn: {
    saved: boolean;
    name: string;
    origin: string;
    sessionId: string;
    identityId: string;
    tabId: string;
    generation: number;
  } | null;
  engine?: Engine;
  changes: Extract<ServiceEvent, { type: "connection" | "grant" }>[];
  grants: Output<"grants_list">;
  approvals: Approval[];
  cards: Card[];
};
export type Status = "starting" | "connected" | "external" | "disconnected";
export type AgentState = {
  saved?: SavedRow[];
  status: Status;
  visible: boolean;
  running: number;
  waiting: number;
  centre: Centre | null;
  groups?: SidebarTask[];
  inbox?: InboxEntry[];
  unread?: number;
  reveal?: { taskId: string | null; token: string };
};

export function inboxTarget({ status, centre }: AgentState, taskId: string) {
  if (centre?.cards.some((card) => card.id === taskId)) return "open";
  if (status !== "connected" || !centre) return "read";
  if (
    centre.approvals.some((a) => a.review.taskId === taskId) ||
    centre.verifications.some((v) => v.taskId === taskId)
  )
    return "open";
  return centre.stale ? "read" : "gone";
}

export const sharedLabel = "Using your sign-ins";
export const agentName = (data: Centre, id: string) =>
  data.agents.find((a) => a.id === id)?.name || "Agent";

export const taskName = (card: Card, data: Centre) =>
  card.objective || agentName(data, card.agent.id);

export function agentMark(status?: string) {
  switch (status) {
    case "Working":
      return "ring";
    case "Needs you":
      return "dot";
    case "Done":
      return "check";
    case "You’re driving":
      return "cursor";
  }
}

export function approvalTab(
  card: Pick<Card, "tabs" | "reviewTab"> | undefined,
  { tabId, generation }: Pick<Approval, "tabId" | "generation">,
) {
  const index = card?.tabs.indexOf(tabId) ?? -1;
  if (!card || index < 0) return { label: "This tab has closed since the request" };
  if (card.reviewTab?.id !== tabId || card.reviewTab.generation !== generation)
    return { label: "This tab has changed since the request" };
  const count = card.tabs.length;
  return { id: tabId, label: count > 1 ? `Tab ${index + 1} of ${count}` : "Tab 1" };
}

export function taskStatus(card: Card, data: Centre) {
  if (data.approvals.some((a) => a.review.taskId === card.id) || card.handoffs.length)
    return "Needs you";
  // An interrupted takeover keeps its last state even after its session is gone.
  if (!card.live && card.state === "human_controlled") return "Needs you";
  if (card.state === "human_controlled" || card.tabs.some((id) => data.held[id] !== undefined))
    return "You’re driving";
  switch (card.state) {
    case "waiting_approval":
    case "waiting_auth":
      return "Needs you";
    case "completed":
      return "Done";
    case "failed":
    case "cancelled":
    case "outcome_unknown":
      return "Stopped";
    case "paused":
    case "recovering":
      return labels[card.state];
    default:
      return "Working";
  }
}

export function taskDestination(card: Card, data: Centre) {
  const site = data.approvals.find(
    (a) => a.review.taskId === card.id && a.review.operation !== "download_export",
  )?.review.destination;
  return site && URL.parse(site)?.host;
}

export function matchesTask(card: Card, data: Centre, filter: string, query: string) {
  if (filter !== "All tasks" && taskStatus(card, data) !== filter) return false;
  if (!query.trim()) return true;
  const showSite =
    card.live &&
    card.tabs.length &&
    card.state !== "human_controlled" &&
    !card.tabs.some((tab) => data.held[tab] !== undefined);
  const text = [
    card.objective,
    agentName(data, card.agent.id),
    card.result,
    showSite ? card.currentOrigin : null,
    taskDestination(card, data),
    ...(card.sharedSites ?? []),
    ...(card.visitedHosts ?? []),
  ]
    .join(" ")
    .toLowerCase();
  return query
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .every((word) => text.includes(word));
}

const activeStatuses = ["Needs you", "You’re driving", "Working", "Paused", "Recovering"] as const;
export const statuses = [...activeStatuses, "Done", "Stopped"] as const;

export function orderedTasks(data: Centre) {
  const groups = Map.groupBy(data.cards, (card) => {
    const status = taskStatus(card, data);
    return status === "Stopped" || status === "Done" ? "history" : status;
  });
  return [
    ...activeStatuses.flatMap((status) => groups.get(status) ?? []),
    ...(groups.get("history") ?? []).sort((a, b) => b.lastAt - a.lastAt),
  ];
}

export function canArchive(card: Card, data: Centre) {
  return (
    !card.live &&
    data.display?.[card.id] !== "pinned" &&
    ["Done", "Stopped"].includes(taskStatus(card, data)) &&
    !data.verifications.some((v) => v.taskId === card.id) &&
    // The service lists at most 100 pending verifications and keeps the state after resolution.
    (card.state !== "outcome_unknown" || !!card.facts?.decisions.length)
  );
}

type DisplayEdit = Extract<AgentAction, ["display", ...unknown[]]>;
export function editTasks(data: Centre, edit?: DisplayEdit) {
  const display = { ...data.display };
  if (!edit) {
    if (!Object.keys(display).length) return display;
    const cards = new Map(data.cards.map((card) => [card.id, card]));
    for (const id of Object.keys(display)) {
      const card = cards.get(id);
      if (!card || (display[id] === "archived" && !canArchive(card, data))) delete display[id];
    }
  } else if (edit[1] === "archive_all") {
    for (const card of data.cards) if (canArchive(card, data)) display[card.id] = "archived";
  } else {
    const [, action, id] = edit;
    const card = data.cards.find((c) => c.id === id);
    if (!card) return;
    if (action === "pin" && !display[id]) display[id] = "pinned";
    else if (action === "archive" && canArchive(card, data)) display[id] = "archived";
    else if (action === "restore" && display[id] === "archived") delete display[id];
    else if (action === "unpin" && display[id] === "pinned") delete display[id];
    else return;
  }
  return display;
}

export function taskList(data: Centre, filter: string, query: string, selected = "", grid = false) {
  const pinned = new Map<string, Card>();
  let archivedMatches = 0;
  const rest = orderedTasks(data).filter((card) => {
    const watching = card.tabs.includes(selected);
    if (grid) return watching;
    const mark = data.display?.[card.id];
    if (mark === "archived") {
      const match = matchesTask(card, data, "All tasks", query);
      if (filter !== "Archived" && query.trim() && match) archivedMatches++;
      return filter === "Archived" && match;
    }
    if (filter === "Archived") return false;
    if (
      !watching &&
      !card.tabs.some((id) => data.held[id] !== undefined) &&
      !matchesTask(card, data, filter, query)
    )
      return false;
    if (mark !== "pinned") return true;
    pinned.set(card.id, card);
    return false;
  });
  // UUID keys retain insertion order, independent of the service's task order.
  const top = Object.keys(data.display ?? {}).flatMap((id) => pinned.get(id) ?? []);
  return { cards: [...top, ...rest], pinned: top.length, archivedMatches };
}

export function singleTabSite(card: Card, data: Centre, status: ReturnType<typeof taskStatus>) {
  // currentOrigin is task-wide. Never attribute it to one of several tabs or a held page.
  return card.tabs.length === 1 &&
    card.currentOrigin &&
    status !== "You’re driving" &&
    card.state !== "human_controlled" &&
    !card.tabs.some((id) => data.held[id] !== undefined)
    ? URL.parse(card.currentOrigin)?.host
    : null;
}

// The sidebar gets no review details, grants, sign-ins, generations or event history.
export function sidebarTasks(state: AgentState, now = Date.now()) {
  const data = state.centre;
  if (!data || state.status !== "connected") return [];
  return orderedTasks(data).flatMap((card) => {
    const expires = card.live ? null : card.lastAt + 8000;
    const status = taskStatus(card, data);
    if (expires !== null && (expires <= now || (status !== "Done" && status !== "Stopped")))
      return [];
    const site = singleTabSite(card, data, status);
    return [
      {
        id: card.id,
        name: taskName(card, data),
        ...(card.sharedSites && { sharedLabel }),
        status,
        expires,
        tabs: card.tabs.map((id, i) => ({
          id,
          label: site || `Tab ${i + 1}`,
          driving: data.held[id] !== undefined,
        })),
      },
    ];
  });
}
export type SidebarTask = ReturnType<typeof sidebarTasks>[number];

export function gridTabs(cards: Card[]) {
  return cards.flatMap((card) =>
    card.live && !["Finished", "Failed"].includes(group(card.state))
      ? card.tabs.map((id, i) => ({ card, id, label: `Tab ${i + 1}` }))
      : [],
  );
}

export type WatchFrame = Pick<PreviewFrame, "tabId" | "host">;
export function watchLabel(tabId: string, fallback: string, frame?: WatchFrame | null) {
  return frame?.tabId === tabId && frame.host ? frame.host : fallback;
}

export function taskSummary(
  groups: Pick<SidebarTask, "status">[],
  totalWaiting: number,
  running = 0,
) {
  const count = (label: string) => groups.filter((g) => g.status === label).length;
  // The service counts held tasks as waiting, and may have a pending review before its card.
  const waiting = Math.max(count("Needs you"), totalWaiting - count("You’re driving"));
  const summary = ["Needs you", "You’re driving", "Working", "Paused"].flatMap((label) => {
    const n =
      label === "Needs you"
        ? waiting
        : !groups.length && label === "Working"
          ? running
          : count(label);
    if (label === "You’re driving" && n)
      return [`You’re driving ${n} ${n === 1 ? "task" : "tasks"}`];
    return n ? [`${n} ${label.toLowerCase()}`] : [];
  });
  return {
    waiting,
    summary: summary.join(" · ") || "No active tasks",
    activity: waiting ? "Needs you" : statuses.find((label) => count(label)),
  };
}

export function permissionAgents(data: Centre) {
  const now = Date.now();
  return data.agents.filter((a) => a.connected || (a.resumeUntil ?? 0) > now);
}

export function permissionReady(agent: string, resource: string, busy: boolean) {
  return !busy && !!agent && !!resource;
}
