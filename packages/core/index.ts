import { isDeepStrictEqual } from "node:util";
import type {
  Agent,
  Approval,
  Failure,
  Grant,
  Ownership,
  Permission,
  Review,
  TaskState,
} from "@browzer/protocol";

export class Refusal extends Error implements Failure {
  constructor(
    readonly code: Failure["code"],
    message: string,
  ) {
    super(message);
  }
}

export class Control {
  #owner: Ownership;
  #fresh = true;
  constructor(controller: Agent) {
    this.#owner = { controller: { ...controller }, generation: 0, observers: [] };
  }
  get ownership() {
    return structuredClone(this.#owner);
  }

  // Only the trusted host can transfer control or explicitly assign a read-only observer.
  transfer(controller: Ownership["controller"], observers: readonly Agent[] = []) {
    const generation = this.#owner.generation + 1;
    this.#owner = structuredClone({ controller, generation, observers });
    this.#fresh = false;
    return generation;
  }

  check(agent: Agent, generation: number, mode: "read" | "browse") {
    const owner = this.#owner;
    if (generation !== owner.generation) throw new Refusal("stale", "Ownership changed");
    if (owner.controller === "human") throw new Refusal("denied", "Under human control");
    if (owner.controller.id !== agent.id) {
      if (mode === "read" && owner.observers.some((o) => o.id === agent.id)) return;
      throw new Refusal("denied", "Tab not assigned");
    }
    if (mode === "browse" && !this.#fresh) throw new Refusal("stale", "Observe after transfer");
  }

  observed(agent: Agent, generation: number) {
    this.check(agent, generation, "read");
    if (this.#owner.controller !== "human" && this.#owner.controller.id === agent.id)
      this.#fresh = true;
  }
}

export function policy(operation: Permission, assigned: boolean) {
  switch (operation) {
    case "browse":
    case "read":
    case "download":
    case "clipboard":
      return assigned ? "allow" : "deny";
    case "identity":
    case "upload":
      return assigned ? "grant" : "deny";
    case "send":
    case "submit":
    case "purchase":
    case "delete":
      return assigned ? "approve" : "deny";
    case "security_settings":
    case "install_extension":
    case "grant_permission":
      return "human";
    default:
      return "deny";
  }
}

export class Grants {
  #entries: Grant[] = [];
  add(grant: Grant) {
    this.#entries.push(structuredClone(grant));
  }
  use(agent: Agent, operation: Permission, resource: string, now: number) {
    const index = this.#entries.findIndex(
      (g) =>
        g.agentId === agent.id &&
        g.operation === operation &&
        g.resources.includes(resource) &&
        now < g.expiresAt,
    );
    if (index < 0 || policy(operation, true) !== "grant")
      throw new Refusal("denied", "No matching grant");
    if (!this.#entries[index]?.reusable) this.#entries.splice(index, 1);
  }
}

export class Approvals {
  #approved: Approval | undefined;
  #pending: Review | undefined;
  get pending() {
    return structuredClone(this.#pending);
  }
  approve(review: Review, expiresAt: number) {
    if (!isDeepStrictEqual(this.#pending, review)) throw new Refusal("denied", "Review changed");
    this.#approved = structuredClone({ review, expiresAt });
    this.#pending = undefined;
  }
  require(review: Review, now: number) {
    const approved = this.#approved;
    this.#approved = undefined;
    if (approved && now < approved.expiresAt && isDeepStrictEqual(approved.review, review)) return;
    this.#pending = structuredClone(review);
    throw new Refusal("approval_required", "Review this exact action");
  }
}

const resume: TaskState[] = ["running", "paused", "human_controlled", "failed", "cancelled"];
const next: Record<TaskState, TaskState[]> = {
  created: ["queued", "cancelled"],
  queued: ["running", "cancelled", "failed"],
  running: [
    "waiting_website",
    "waiting_approval",
    "waiting_auth",
    "human_controlled",
    "paused",
    "recovering",
    "completed",
    "failed",
    "cancelled",
    "outcome_unknown",
  ],
  waiting_website: [...resume, "recovering", "outcome_unknown"],
  waiting_approval: resume,
  waiting_auth: resume,
  human_controlled: ["running", "paused", "cancelled", "failed"],
  // Popup overflow can pause a sibling while a submission is still in flight.
  paused: ["queued", "running", "cancelled", "failed", "outcome_unknown"],
  recovering: resume,
  completed: [],
  failed: [],
  cancelled: [],
  outcome_unknown: [],
};
export function transition(from: TaskState, to: TaskState) {
  if (!next[from].includes(to)) throw new Refusal("denied", `Illegal transition ${from} -> ${to}`);
  return to;
}
export { Scheduler, Slots, UnknownPreset } from "./scheduler";
