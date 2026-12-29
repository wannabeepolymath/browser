import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Refusal } from "@browzer/core";
import type { Action, Observation, SnapshotDelta, TableResult } from "@browzer/protocol";
import { DestinationChanged } from "./destinations";
import type { Diagnostics } from "./diagnostics";
import type { FileRequest, HumanInput, SelectOption } from "./input";
import type { ClickInfo, Reader } from "./page";
import type { FrameHandler, PreviewOptions } from "./preview";

// Private service policy input. Never forward
// these facts to agent results, errors, events or logs, even on failed activation.
// The agent gets null, an error code, or approval id/status/expiry via the protocol.
export type ClickFacts = ClickInfo & {
  nameMasked?: boolean | undefined;
  maskedDestination?: string | undefined;
  url: string;
  testId: string | null;
  details: string;
};

type TargetRef = string | Extract<Action, { kind: "drag" | "click" }>;

export function pointerTarget(input: TargetRef) {
  return typeof input !== "string" && input.kind === "click"
    ? { target: input.ref, offset: input.offset }
    : { target: input };
}

type Point = { x: number; y: number };
export const canvasAdvice =
  "Choose a point inside the padding box of a canvas with no transforms except translation.";

export function canvasPoint(offset: Point, box?: Point & { width: number; height: number }) {
  if (!box || offset.x >= box.width || offset.y >= box.height)
    throw new Refusal("invalid_request", canvasAdvice);
  return { x: box.x + offset.x, y: box.y + offset.y };
}

// Follow classifyName precedence across both ends, including privately masked names.
export function dragFacts(from: ClickFacts, to: ClickFacts): ClickFacts {
  const order = ["purchase", "send", "delete", "submit"] as const;
  const name = `Drag ${from.name} to ${to.name}`;
  const digest = createHash("sha256")
    .update(JSON.stringify([from.details, to.details]))
    .digest("hex");
  return {
    ...to,
    name,
    nameMasked: from.nameMasked || to.nameMasked,
    nameConsequence:
      order.find((kind) => kind === from.nameConsequence || kind === to.nameConsequence) ?? null,
    ambiguous: from.ambiguous || to.ambiguous,
    details: JSON.stringify([`${name}\n${JSON.parse(to.details)[0]}`.slice(0, 4096), digest]),
  };
}

// Reclassifying could spend a second grant. Ignore unrelated draft edits.
export function checkClassification(original: ClickFacts, latest: ClickFacts) {
  if (!isDeepStrictEqual({ ...latest, details: original.details }, original))
    throw new Refusal("stale", "Observe the page again");
}
type Expected = Pick<ClickFacts, "details" | "destination" | "method"> & {
  submit?: boolean | undefined;
};
type Activation = { changed: ClickFacts } | null;
// Local to one action. Handles never cross a driver pipe.
type ClickScope = {
  signal: AbortSignal;
  check: () => void;
  defer: (dispose: () => Promise<void>) => void;
  dispatch?: (expected?: Expected, before?: () => void) => Promise<Activation>;
};

// Pointer activations require inspection. Wait stays in the service.
export type DriverAction = Action & {
  poll?: true; // Internal text wait, never supplied by a caller.
  kind: Exclude<Action["kind"], "click" | "submit" | "drag" | "wait">;
};
type Result =
  | Observation
  | SnapshotDelta
  | TableResult
  | Buffer
  | string
  | { sourceOrigin: string; targetOrigin: string }
  | undefined;

export type PageEvent =
  | { type: "navigation"; origin: string }
  | { type: "siteBlocked"; origin: string }
  | { type: "chooser"; request: Omit<FileRequest, "tabId"> }
  | { type: "closed" | "lost" };

export interface PageDriver {
  metadata?(generation: number): Promise<Pick<Observation, "url" | "title"> | undefined>;
  execute(
    generation: number,
    action: DriverAction,
    check?: () => void,
    acquireCapture?: () => Promise<() => void>,
    signal?: AbortSignal,
    reader?: Reader,
  ): Promise<Result>;
  inspectClick(
    generation: number,
    ref: TargetRef,
    scope?: ClickScope,
    submit?: boolean,
  ): Promise<ClickFacts>;
  activate(
    generation: number,
    ref: TargetRef,
    expected?: Expected,
    beforeDispatch?: () => void,
    scope?: ClickScope,
  ): Promise<Activation>;
  setControl(generation: number, human: boolean, signal?: AbortSignal): Promise<void>;
  releaseInputs?(): Promise<void>;
  humanInput(
    generation: number,
    input: HumanInput,
    signal?: AbortSignal,
  ): Promise<SelectOption[] | undefined>;
  answerFiles(
    generation: number,
    id: string,
    paths: string[] | null,
    signal?: AbortSignal,
  ): Promise<void>;
  preview(options: PreviewOptions, onFrame: FrameHandler): Promise<() => Promise<void>>;
  download?(id: string): { guid: string; origin: string; name: string; bytes: number } | undefined;
  diagnostics(): Promise<Diagnostics | undefined>;
  close(): Promise<void>;
}

export interface SessionDriver {
  // Remote adapters cannot re-run the service's synchronous check at the effect.
  cancelEffects?(): void;
  allowOrigin?(origin: string): Promise<void>;
  openPage(receive: (event: PageEvent) => void): Promise<PageDriver>;
  stopDiagnostics(): Promise<void>;
  saveIdentity?(): Promise<void>;
  close(): Promise<void>;
}

// Both adapters bind these local operations to the same resolved node. An image
// map area has no layout box, so its hover is a no-op. No handle goes on the wire.
type Target = {
  mainFrame: boolean;
  hover(): Promise<void>;
  inspect(): Promise<ClickFacts>;
  check(): void;
  expectNavigation(
    destination: string,
    method: string,
  ): {
    guard: { refused: boolean };
    clear(): void;
  };
  dispatch(): Promise<void>;
};

export async function activateReviewed(
  expected: Expected,
  target: Target,
  beforeDispatch?: () => void,
): Promise<Activation> {
  await target.hover();
  const current = await target.inspect();
  target.check();
  const { details, destination, method } = expected;
  if (
    current.details !== details ||
    current.destination !== destination ||
    current.method !== method
  )
    return { changed: current };
  beforeDispatch?.();
  const navigation =
    target.mainFrame && (current.link || current.submits)
      ? target.expectNavigation(destination, method)
      : undefined;
  try {
    await target.dispatch();
  } catch {
    if (!navigation?.guard.refused) throw new Refusal("outcome_unknown", "outcome_unknown");
  } finally {
    navigation?.clear();
  }
  if (navigation?.guard.refused) throw new DestinationChanged();
  return null;
}

// Consume changed facts in the service before returning through action_run.
export function clickResult(result: Activation, reapprove: (facts: ClickFacts) => void): null {
  if (result === null) return null;
  reapprove(result.changed);
  throw new Refusal("approval_required", "approval_required");
}
