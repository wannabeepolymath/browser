import { z } from "zod";

export type Agent = { id: string };
export type Connection = { id: string; agent: Agent };
export type TaskState =
  | "created"
  | "queued"
  | "running"
  | "waiting_website"
  | "waiting_approval"
  | "waiting_auth"
  | "human_controlled"
  | "paused"
  | "recovering"
  | "completed"
  | "failed"
  | "cancelled"
  | "outcome_unknown";
export type Task = {
  id: string;
  agent: Agent;
  state: TaskState;
  objective?: string;
  result?: string;
};
export type Session = { id: string; task: Task };
export type Ownership = {
  controller: Agent | "human";
  observers: readonly Agent[];
  generation: number;
};
export type Tab = { id: string; sessionId: string; ownership: Ownership };
export type Consequence = "send" | "submit" | "purchase" | "delete";
export type Permission =
  | Consequence
  | "browse"
  | "read"
  | "read_human"
  | "read_other"
  | "history"
  | "identity"
  | "upload"
  | "download"
  | "clipboard"
  | "camera"
  | "microphone"
  | "security_settings"
  | "install_extension"
  | "grant_permission";
export type Grant = {
  agentId: string;
  operation: Permission;
  resources: readonly string[];
  expiresAt: number;
  reusable: boolean;
};
export type Review = {
  taskId: string;
  agentId: string;
  destination: string;
  details: string;
} & (
  | { operation: "site_access"; request: Pick<ActionRequest, "tabId" | "generation"> }
  | { operation: Consequence; request: ActionRequest }
  | {
      operation: "download_export";
      request: { tabId: string; generation: number; downloadId: string };
      actionLabel: string;
    }
);
export type Approval = { review: Review; expiresAt: number };
export type ElementInfo = { ref: string; tag: string; label: string; testId: string | null };
export type Observation = {
  id: string;
  url: string;
  title: string;
  text: string;
  truncated: boolean;
  elements: ElementInfo[];
};
export type Failure = {
  code: "invalid_request" | "denied" | "stale" | "closed" | "approval_required" | "outcome_unknown";
  message: string;
};
export type Event = { taskId: string; at: number } & (
  | { type: "state"; state: TaskState }
  | { type: "error"; error: Failure }
  | { type: "approval"; review: Review }
);

// The connection supplies identity. The client cannot declare an action safe or approved.
const hints = {
  generation:
    "Start with tab_create result.ownership.generation. Transfers increment it. After handback, use control_status result.generation for a fresh snapshot.",
  ms: "Wait a fixed number of milliseconds. Use text instead to wait for page content.",
  text: "Wait for a case-sensitive substring of visible page text. A match already present succeeds immediately.",
  absent: "Set true to wait until the text disappears. Succeeds immediately if already absent.",
  timeoutMs:
    "Text wait limit in milliseconds (default 5000, maximum 30000). Check result.met. False means the wait timed out.",
  ref: "Use this tab’s latest snapshot refs. Each new snapshot replaces all refs. Snapshot again after navigation or element replacement.",
  value:
    "A fill alone preserves refs. The page can still change or replace elements afterward. Verify the result before reporting success.",
};
const ref = z.string().min(1);
export const click = z.strictObject({
  kind: z.literal("click"),
  ref,
  offset: z.strictObject({ x: z.number().nonnegative(), y: z.number().nonnegative() }).optional(),
});
export const drag = z.strictObject({ kind: z.literal("drag"), from: ref, to: ref });
const size = z.int().min(1).max(4096);
const since = ref
  .optional()
  .describe("Previous snapshot id for this tab. May return changed lines with fresh refs.");
const request = z.strictObject({
  since,
  tabId: ref,
  generation: z.int().nonnegative().describe(hints.generation),
  observe: z
    .literal("snapshot")
    .optional()
    .describe("Include a fresh snapshot immediately after the action succeeds."),
  action: z.union([
    z.strictObject({ kind: z.literal("goto"), url: z.url({ protocol: /^https?$/ }) }),
    z.strictObject({ kind: z.enum(["back", "forward", "reload"]) }),
    z.strictObject({ kind: z.literal("wait"), ms: z.int().min(0).max(30000).describe(hints.ms) }),
    z.strictObject({
      kind: z.literal("wait"),
      text: z.string().min(1).max(1024).describe(hints.text),
      absent: z.boolean().optional().describe(hints.absent),
      timeoutMs: z.int().min(1).max(30000).optional().describe(hints.timeoutMs),
    }),
    z.strictObject({ kind: z.literal("snapshot"), since, ref: ref.optional().describe(hints.ref) }),
    z.strictObject({
      kind: z.literal("table"),
      ref: ref.optional(),
      offset: z.int().nonnegative().optional().describe("Zero-based data row index."),
    }),
    z.strictObject({
      kind: z.literal("text"),
      ref: ref.optional().describe(hints.ref),
      offset: z
        .int()
        .nonnegative()
        .optional()
        .describe("Continue reading the same page or ref from nextOffset (UTF-16 units)."),
    }),
    click,
    z.strictObject({ kind: z.enum(["hover", "paste"]), ref }),
    drag,
    z.strictObject({ kind: z.literal("submit"), ref }),
    z.strictObject({
      kind: z.enum(["fill", "select"]),
      ref,
      value: z.string().describe(hints.value),
    }),
    z.strictObject({ kind: z.literal("scroll"), ref: ref.optional(), x: z.int(), y: z.int() }),
    z.strictObject({
      kind: z.literal("screenshot"),
      ref: ref.optional(),
      fullPage: z.boolean().optional(),
      width: size.optional(),
      height: size.optional(),
    }),
  ]),
});
export const observationHint =
  "observe is only available for navigation, click, submit, drag, fill, select, hover and scroll, not reads or waits";
export const actionRequest = request
  .refine(({ observe, since }) => since === undefined || !!observe, {
    path: ["since"],
    message: "Use since beside observe or inside the snapshot action.",
  })
  .refine(
    ({ action, observe }) =>
      !observe ||
      [
        "goto",
        "back",
        "forward",
        "reload",
        "click",
        "submit",
        "drag",
        "fill",
        "select",
        "hover",
        "scroll",
      ].includes(action.kind),
    { path: ["observe"], message: observationHint },
  );
export type ActionRequest = z.infer<typeof actionRequest>;
export type Action = ActionRequest["action"];
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
export * from "./ops.ts";
