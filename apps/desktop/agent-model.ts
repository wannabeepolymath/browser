import type { Input, Output, ServiceEvent, TaskEvent, TaskState } from "@pool/protocol";

export const labels = {
  created: "Starting",
  queued: "Queued",
  running: "Running",
  waiting_website: "Waiting for the site",
  waiting_approval: "Waiting on you",
  waiting_auth: "Waiting for sign-in",
  human_controlled: "Under your control",
  paused: "Paused",
  recovering: "Recovering",
  completed: "Finished",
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
export type Approval = Omit<Request, "review"> & { review: Omit<Request["review"], "request"> };
export const siteDuration = 8 * 3600000;
export function siteAccess({ review }: Approval) {
  const { operation, grantableOrigin, agentId } = review;
  if (operation === "purchase" || !grantableOrigin) return null;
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
  if (e.message) return e.message;
  if (!e.operation) return labels[e.state];
  const action = e.kind === "goto" ? "Navigate" : (e.kind ?? e.operation);
  const text = action.replaceAll("_", " ");
  return (
    text.charAt(0).toUpperCase() +
    text.slice(1) +
    (e.outcome ? ` · ${e.outcome.replaceAll("_", " ")}` : "")
  );
}

export type ListedTask = Output<"tasks_list">[number];
export type Card = ListedTask & {
  live: boolean;
  tabs: string[];
  start: number;
  last: TaskEvent | null;
  revision: number;
  tail: number;
};
export type Centre = {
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
  status: Status;
  visible: boolean;
  running: number;
  waiting: number;
  centre: Centre | null;
};
