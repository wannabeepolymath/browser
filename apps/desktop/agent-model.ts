import type { Output, ServiceEvent, Task, TaskState } from "@pool/protocol";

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

export type Approval = Output<"approvals_list">[number];
export function pending(a: Pick<Approval, "expiresAt" | "status">, now: number) {
  return a.status === "pending" && now < a.expiresAt;
}

export function activation(armed: boolean, detail: number, samePress: boolean) {
  return armed && (!detail || samePress);
}

export function activity(e: ServiceEvent) {
  if (e.message) return e.message;
  if (!e.operation) return labels[e.state];
  const action = e.kind === "goto" ? "Navigate" : (e.kind ?? e.operation);
  const text = action.replaceAll("_", " ");
  return (
    text[0]?.toUpperCase() +
    text.slice(1) +
    (e.outcome ? ` · ${e.outcome.replaceAll("_", " ")}` : "")
  );
}

export type Card = Task & {
  live: boolean;
  tabs: number;
  start: number;
  last: ServiceEvent | null;
  revision: number;
};
export type Centre = {
  agents: Output<"agents_list">;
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
