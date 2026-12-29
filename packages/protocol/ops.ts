import {
  actionRequest,
  type Observation,
  observationHint,
  type TaskState,
} from "@browzer/protocol";
import { z } from "zod";

export const errorCode = z.enum([
  "action_failed",
  "engine_unavailable",
  "mode_unavailable",
  "emergency_stopped",
  "pending_verification",
  "session_not_found",
  "tab_not_found",
  "not_owner",
  "session_paused",
  "permission_denied",
  "approval_required",
  "stale_snapshot",
  "element_not_found",
  "timeout",
  "cancelled",
  "outcome_unknown",
  "invalid_request",
  "unauthorized",
  "busy",
]);
export type ErrorCode = z.infer<typeof errorCode>;
export const emergencyStoppedMessage =
  "The owner has stopped all agents. Work resumes when the owner allows it. Stop retrying and tell your user.";
export const maxRequestBytes = 1024 * 1024;
export const maxResponseBytes = 16 * maxRequestBytes;

const id = z.string().min(1).max(256);
export const suggestedFile = z
  .string()
  .min(1)
  .max(255)
  .refine((s) => !/^[.\s]|[.\s]$|[\\/:\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s))
  .describe("One filename only, without a path. The owner chooses a folder and confirms sharing.");
export const fileOrigin = z.url({ protocol: /^https?$/ }).refine((s) => URL.parse(s)?.origin === s);
const capacity = z.object({ resource: z.literal("sessions"), limit: z.int().positive() });
export type Capacity = z.infer<typeof capacity>;
const siteOrigin = z.url({ protocol: /^https$/ }).refine((url) => URL.parse(url)?.origin === url);
export const rpcError = z.object({
  code: errorCode,
  blockedOrigin: siteOrigin.optional(),
  approvalId: id.optional(),
  capacity: capacity.optional(),
  message: z.string().min(1).max(512).optional(),
});
export type ErrorDetails = Omit<z.infer<typeof rpcError>, "code">;

// Only schema metadata and field names are safe to send back. An issue's
// message, input or nested error can contain submitted text.
export function inputMessage(issues: z.core.$ZodIssue[]) {
  const problems: string[] = [];
  const field = (key: PropertyKey) =>
    String(key)
      .slice(0, 40)
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
  function describe(list: z.core.$ZodIssue[], prefix = "") {
    for (const issue of list) {
      if (problems.length >= 3) return;
      const path = [prefix, ...issue.path.map(field)].filter(Boolean).join(".") || "params";
      const add = (rule: string) => problems.push(`${path}: ${rule}`);
      switch (issue.code) {
        case "invalid_union": {
          // Ignore unrelated action kinds. Only wait has two shapes with the same kind.
          const matches = issue.errors.filter(
            (branch) => !branch.some((i) => i.path[0] === "kind"),
          );
          if (matches.length === 2)
            add("use ms for a delay or text with optional timeoutMs and absent");
          else if (matches[0]) describe(matches[0], path);
          else if (path === "action") problems.push("action.kind: expected a supported action");
          else add("expected a supported kind");
          break;
        }
        case "unrecognized_keys":
          for (const key of issue.keys.slice(0, 3 - problems.length))
            add(`unknown field ${JSON.stringify(field(key))}`);
          break;
        case "too_big":
        case "too_small": {
          const limit =
            issue.code === "too_big" ? `at most ${issue.maximum}` : `at least ${issue.minimum}`;
          const unit =
            issue.origin === "string" ? " characters" : issue.origin === "array" ? " items" : "";
          add(limit + unit);
          break;
        }
        case "invalid_type":
          add(`expected ${issue.expected}`);
          break;
        case "invalid_format":
          add(`expected ${issue.format === "url" ? "an HTTP or HTTPS URL" : issue.format}`);
          break;
        case "invalid_value":
          add(`expected one of ${issue.values.join(", ")}`);
          break;
        case "custom":
          add(
            path === "observe"
              ? observationHint
              : path === "since"
                ? "use beside observe or inside snapshot"
                : "expected nonblank text",
          );
          break;
        default:
          add("invalid format");
      }
    }
  }
  describe(issues);
  return problems.join(". ").slice(0, 300);
}

const timestamp = z.int().nonnegative();
export const tableResult = z.union([
  z.strictObject({
    tables: z.array(z.strictObject({ ref: id, caption: z.string(), total: timestamp })),
  }),
  z.strictObject({
    columns: z.array(z.string()),
    rows: z.array(z.array(z.string())),
    total: timestamp,
    offset: timestamp,
    truncated: z.boolean(),
    nextOffset: timestamp.optional(),
  }),
]);
export type TableResult = z.infer<typeof tableResult>;
export const observation = z.strictObject({
  id,
  url: z.string(),
  title: z.string(),
  text: z.string(),
  truncated: z.boolean(),
  elements: z.array(
    z.strictObject({
      ref: z.string(),
      tag: z.string(),
      label: z.string(),
      testId: z.string().nullable(),
    }),
  ),
}) satisfies z.ZodType<Observation>;

const delta = observation
  .omit({ text: true })
  .extend({
    truncated: z.literal(false),
    prefix: timestamp,
    suffix: timestamp,
    lines: z.array(z.string()),
    refLines: z.array(timestamp),
  })
  .refine(({ elements, refLines }) => elements.length === refLines.length);
export type SnapshotDelta = z.infer<typeof delta>;
export const snapshotResult = z.union([observation, delta]);

// All actions supporting observe currently return null on success.
export const observedResult = z.union([
  z.strictObject({ actionResult: z.null(), observation: snapshotResult }),
  z.strictObject({ actionResult: z.null(), observation: z.null(), observationError: errorCode }),
]);
export type ObservedResult = z.infer<typeof observedResult>;
const empty = z.strictObject({});
const ok = z.null();
const actionValue = z.union([
  ok,
  z.string(),
  z.strictObject({ met: z.boolean() }),
  z.strictObject({ base64: z.string() }),
  z.strictObject({ sourceOrigin: z.string(), targetOrigin: z.string() }),
  tableResult,
  observedResult,
  snapshotResult,
]);
const agent = z.object({ id });
const state = z.enum([
  "created",
  "queued",
  "running",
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
] satisfies TaskState[]);
export function agentText(value: string) {
  const clean = value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/https?:\/\/\S+/gi, (url) => URL.parse(url)?.origin ?? "[link]")
    .trim();
  return clean.length > 120 ? `${clean.slice(0, 119)}…` : clean;
}
const note = z
  .string()
  .max(120)
  .refine((text) => agentText(text).length > 0)
  .optional();
const task = z.object({ id, agent, state, objective: note, result: note });
const sessionEngine = z.enum(["headless", "hosted"]);
const loginMode = z.enum(["shared", "profile", "private"]);
export type LoginMode = z.infer<typeof loginMode>;
const session = z.object({
  id,
  task,
  identityId: id.nullable(),
  mode: loginMode,
  engine: sessionEngine.optional(),
});
const ownership = z.object({
  controller: z.union([agent, z.literal("human")]),
  observers: z.array(agent),
  generation: timestamp,
});
const tab = z.object({ id, sessionId: id, ownership });
const listedTab = tab.extend({
  blockedOrigin: siteOrigin.optional(),
  url: z.string().max(2048).optional(),
  title: z.string().max(256).optional(),
});
const bySession = z.strictObject({ sessionId: id });
const byTab = z.strictObject({ tabId: id });
const controlledTab = byTab.extend({ generation: timestamp });
const byTask = z.strictObject({ taskId: id });
const waitMs = z.int().min(0).max(30000).optional();
const byApproval = z.strictObject({ approvalId: id });
// Resolve lazily since index re-exports this table alongside actionRequest.
const request = z.lazy(() => actionRequest);
const exportRequest = controlledTab.extend({ downloadId: z.uuid() });
const review = z.object({
  agentId: id,
  taskId: id,
  request,
  destination: z.string(),
  grantableOrigin: z.url({ protocol: /^https?$/ }).nullable(),
  details: z.string(),
  actionLabel: z
    .string()
    .max(160)
    .describe("Page-controlled accessible name. Render as plain text."),
  operation: z.enum(["send", "submit", "purchase", "delete"]),
});
const approval = z.object({
  id,
  review: z.union([
    review,
    review
      .extend({
        operation: z.literal("site_access"),
        request: controlledTab,
        destination: siteOrigin,
        details: z.literal(""),
        actionLabel: z.literal("").default(""),
        grantableOrigin: z.null(),
      })
      .strict(),
    review.extend({
      operation: z.literal("download_export"),
      request: exportRequest,
      grantableOrigin: z.null(),
    }),
  ]),
  expiresAt: timestamp,
  status: z.enum(["pending", "approved", "denied", "consumed"]),
});
const identityFields = z.strictObject({
  name: id,
  colour: id,
  allowedSites: z.array(z.url({ protocol: /^https?$/ })),
  allowedAgents: z.array(id),
});
const identity = identityFields.extend({ id, lastUsed: timestamp.nullable() }).strip();
const grantFields = z.strictObject({
  agentId: id,
  operation: z.enum(["identity", "upload", "purchase", "submit", "delete", "send"]),
  resources: z.array(id).min(1),
  expiresAt: timestamp,
  reusable: z.boolean(),
});
const grant = grantFields.extend({ id });
const event = z.object({
  taskId: id,
  at: timestamp,
  type: z.literal("state"),
  state,
  operation: z.string().optional(),
  tabId: id.optional(),
  actionId: id.optional(),
  kind: z.string().optional(),
  host: z.string().min(1).max(253).optional(),
  controlLabel: z.string().min(1).max(80).optional(),
  consequence: review.shape.operation.optional(),
  actionOrigin: z
    .url({ protocol: /^https?$/ })
    .refine((s) => URL.parse(s)?.origin === s)
    .optional(),
  reviewDecision: z.enum(["allowed", "rejected", "expired", "cancelled"]).optional(),
  savedName: id.regex(/^[^/\\]+$/).optional(),
  outcome: z.union([z.literal("completed"), errorCode]).optional(),
  message: z.string().optional(),
  approvalId: id.optional(),
  requestId: id.optional(),
  suggestedFile: suggestedFile.optional(),
  fileOrigin: fileOrigin.optional(),
  multiple: z.boolean().optional(),
  extensions: z.array(z.string()).optional(),
  human: z.boolean().optional(),
});
export type TaskEvent = z.infer<typeof event>;
const change = z.object({ at: timestamp, agentId: id, taskId: z.never().optional() });
const engine = z.enum(["running", "stopped", "starting", "failed"]);
const notification = z.discriminatedUnion("type", [
  event,
  z.object({
    type: z.literal("engine"),
    state: engine,
    at: timestamp,
    taskId: z.never().optional(),
  }),
  change.extend({
    type: z.literal("connection"),
    connectionId: id,
    operation: z.enum(["connected", "disconnected", "reconnected"]),
  }),
  change.extend({
    type: z.literal("grant"),
    grantId: id,
    operation: z.enum(["created", "revoked", "expired", "consumed"]),
  }),
]);
export type ServiceEvent = z.infer<typeof notification>;
export const hello = z.strictObject({
  name: id,
  version: id.optional(),
  controlToken: z.string().optional(),
  resumeToken: id.optional(),
});
export const welcome = z.object({ connectionId: id, agentId: id, resumeToken: id });
const limits = z.object({ tasks: timestamp, pages: timestamp, screenshots: timestamp });
const verification = review.pick({ agentId: true, taskId: true, operation: true }).extend({
  id,
  at: timestamp,
  site: z.url({ protocol: /^https?$/ }),
  description: review.shape.actionLabel,
});
export type Verification = z.infer<typeof verification>;
const status = z.object({
  verifications: verification.array().max(100).optional(),
  healthy: z.boolean(),
  availableModes: loginMode.array(),
  defaultMode: loginMode,
  emergencyStopped: z.boolean().default(false),
  hostedAvailable: z.boolean().default(false),
  engine,
  pid: z.int().positive(),
  preset: z.enum(["battery-saver", "balanced", "performance"]).default("balanced"),
  pressureHolding: z.boolean().default(false),
  limits,
  counts: z.object({ connections: timestamp, sessions: timestamp, tabs: timestamp }),
});

function op<I extends z.ZodType, O extends z.ZodType>(
  role: "agent" | "human" | "anyone",
  input: I,
  output: O,
  hint?: "readOnly" | "consequential",
) {
  return {
    role,
    input,
    output,
    readOnly: hint === "readOnly",
    consequential: hint === "consequential",
  };
}

const dimension = z.int().positive().max(4096);
const contextOptions = {
  localOrigins: z
    .array(z.url({ protocol: /^https?$/ }))
    .max(128)
    .optional()
    .describe(
      "Required for localhost and 127.0.0.1 even in headless sessions. List exact origins like http://127.0.0.1:8080 (scheme, host, nondefault port, no path).",
    ),
  viewport: z.strictObject({ width: dimension, height: dimension }).optional(),
};
const point = { x: z.number(), y: z.number() };
const humanInput = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.enum(["down", "up", "move"]),
    ...point,
    button: z.enum(["left", "right", "middle"]).optional(),
    clickCount: z.int().min(1).max(3).optional(),
  }),
  z.strictObject({ kind: z.literal("wheel"), ...point, deltaX: z.number(), deltaY: z.number() }),
  z.strictObject({ kind: z.enum(["keyUp", "keyDown"]), key: id }),
  z.strictObject({ kind: z.enum(["text", "paste"]), text: z.string() }),
  z.strictObject({ kind: z.literal("options"), ...point }),
  z.strictObject({ kind: z.literal("select"), ...point, index: z.int().nonnegative(), menuId: id }),
]);
const selectOption = z.object({
  menuId: id,
  label: z.string(),
  value: z.string(),
  selected: z.boolean(),
  disabled: z.boolean(),
});
const subscription = z.strictObject({ subscriptionId: id });
export const previewPointer = subscription.extend({
  tabId: id,
  pointer: z.strictObject({ ...point, timestamp: z.number() }),
});
export type PreviewPointer = z.infer<typeof previewPointer>;
export const previewFrame = subscription.extend({
  tabId: id,
  host: z.string().nullish(),
  base64: z.string(),
  timestamp: z.number(),
  viewportWidth: dimension,
  viewportHeight: dimension,
});
export type PreviewFrame = z.infer<typeof previewFrame>;
export const maxDownloads = 16;
export const maxDownloadName = 160;
const download = z.object({
  downloadId: z.uuid().optional(),
  state: z.enum(["in_progress", "completed", "cancelled"]),
  name: z.string().max(maxDownloadName),
  bytes: z.int().nonnegative(),
});
export type DownloadEvidence = z.infer<typeof download>;
export const maxDiagnosticLabel = 32;
const diagnostics = z.object({
  downloads: download.array().max(maxDownloads).optional(),
  console: z.array(z.object({ type: z.string().max(maxDiagnosticLabel), text: z.string() })),
  errors: z.array(z.string()),
  network: z.array(
    z.object({
      url: z.string(),
      method: z.string().max(maxDiagnosticLabel),
      status: z.number().nullable(),
      durationMs: z.number(),
      failure: z.string().nullable(),
    }),
  ),
});

export const operations = {
  session_create: op(
    "agent",
    z.strictObject({
      engine: sessionEngine.optional(),
      mode: loginMode.optional(),
      profile: z
        .string()
        .trim()
        .min(1)
        .max(256)
        .optional()
        .describe("Saved profile name or ID. UUID-shaped names require the profile’s ID."),
      objective: note,
      identityId: id.optional(),
      identity: id.optional(),
      ...contextOptions,
      dialogs: z.enum(["accept", "dismiss"]).optional(),
    }),
    session,
  ),
  session_status: op("agent", bySession, session, "readOnly"),
  session_list: op(
    "agent",
    empty,
    session
      .extend({
        engine: sessionEngine.default("headless"),
        allowedOrigins: siteOrigin.array().optional(),
      })
      .strict()
      .array(),
    "readOnly",
  ),
  session_pause: op("agent", bySession, session),
  session_resume: op("agent", bySession, session),
  session_close: op("agent", bySession, ok, "consequential"),
  tab_create: op("agent", bySession, tab),
  tab_list: op(
    "agent",
    bySession.extend({ details: z.literal(true).optional() }),
    listedTab.array(),
    "readOnly",
  ),
  tab_close: op("agent", byTab, ok, "consequential"),
  diagnostics: op("agent", byTab, diagnostics, "readOnly"),
  download_export: op(
    "agent",
    exportRequest.extend({ approvalId: id.optional() }),
    z.object({ path: z.string(), name: id, bytes: timestamp }),
    "consequential",
  ),
  action_run: op(
    "agent",
    request,
    z.union([
      actionValue,
      z.strictObject({ actionResult: actionValue, blockedOrigin: siteOrigin }),
    ]),
    "consequential",
  ),
  // This only looks up a pending approval created by a previous action.
  approval_request: op("agent", bySession, byApproval, "readOnly"),
  approval_status: op(
    "agent",
    byApproval.extend({ waitMs }),
    approval.pick({ id: true, status: true, expiresAt: true }).extend({
      reason: event.shape.reviewDecision.unwrap().exclude(["allowed"]).optional(),
    }),
    "readOnly",
  ),
  handoff_request: op(
    "agent",
    byTab.extend({ reason: id, suggestedFile: suggestedFile.optional() }),
    ok,
  ),
  control_status: op(
    "agent",
    byTab.extend({
      afterGeneration: timestamp.optional(),
      waitMs,
    }),
    ownership,
    "readOnly",
  ),
  task_progress: op("agent", byTask.extend({ message: id }), ok),
  task_complete: op("agent", byTask.extend({ result: note }), ok, "consequential"),

  agents_list: op(
    "human",
    empty,
    agent
      .extend({
        name: id.nullable(),
        connected: z.boolean().default(false),
        resumeUntil: timestamp.optional(),
      })
      .array(),
    "readOnly",
  ),
  agent_usage: op(
    "human",
    z.strictObject({ days: z.literal([1, 7]) }),
    z.array(
      z.object({
        agentId: id,
        tasks: timestamp,
        actions: timestamp,
        pages: timestamp,
        runningMs: timestamp,
        approvals: timestamp,
        failed: timestamp,
        unknown: timestamp,
      }),
    ),
    "readOnly",
  ),
  approvals_list: op("human", empty, approval.array(), "readOnly"),
  approval_decide: op(
    "human",
    byApproval.extend({ decision: z.enum(["approve_once", "reject"]) }),
    ok,
    "consequential",
  ),
  grant_create: op("human", grantFields, grant, "consequential"),
  grant_revoke: op("human", z.strictObject({ grantId: id }), ok, "consequential"),
  grants_list: op("human", empty, grant.array(), "readOnly"),
  takeover: op("human", byTab, ownership.extend({ settled: z.boolean() })),
  preview_subscribe: op(
    "human",
    byTab.extend({
      width: dimension.optional(),
      height: dimension.optional(),
      quality: z.int().min(1).max(100).optional(),
      priority: z.int().optional(),
      pointer: z.boolean().optional(),
    }),
    subscription,
    "readOnly",
  ),
  preview_unsubscribe: op("human", subscription, ok),
  human_input: op(
    "human",
    controlledTab.extend({ input: humanInput }),
    selectOption.array().nullable(),
    "consequential",
  ),
  files_answer: op(
    "human",
    controlledTab.extend({
      requestId: id,
      fileId: id.optional(),
      paths: z.array(z.string().min(1)).min(1).nullable(),
    }),
    ok,
    "consequential",
  ),
  handback: op("human", controlledTab, ownership),
  tasks_list: op(
    "human",
    empty,
    task.extend({ currentOrigin: z.string().nullable(), humanSignIn: z.boolean() }).array(),
    "readOnly",
  ),
  events_list: op(
    "human",
    byTask.extend({ from: timestamp.optional(), until: timestamp.optional() }),
    event.array(),
    "readOnly",
  ),
  events_subscribe: op("human", byTask.partial(), notification, "readOnly"),
  identity_create: op("human", identityFields, identity),
  identity_open: op(
    "human",
    z.strictObject({ identityId: id, url: z.url({ protocol: /^https?$/ }), ...contextOptions }),
    z.object({ session, tab }),
  ),
  identity_save: op("human", bySession, ok, "consequential"),
  profile_list: op("agent", empty, identity.pick({ id: true, name: true }).array(), "readOnly"),
  identity_list: op("human", empty, identity.array(), "readOnly"),
  identity_delete: op("human", z.strictObject({ identityId: id }), ok, "consequential"),

  service_preset: op(
    "human",
    z.strictObject({ preset: status.shape.preset.unwrap() }),
    ok,
    "consequential",
  ),
  service_hold: op(
    "human",
    z.strictObject({ hold: z.boolean() }),
    z.object({ sessions: timestamp }),
    "consequential",
  ),
  verification_resolve: op(
    "human",
    z.strictObject({ id: z.uuid(), resolution: z.enum(["happened", "did_not_happen", "dismiss"]) }),
    ok,
    "consequential",
  ),
  emergency_stop: op("human", empty, ok, "consequential"),
  emergency_resume: op("human", empty, ok, "consequential"),
  service_shutdown: op("human", empty, ok, "consequential"),
  status: op("anyone", empty, status, "readOnly"),
  stop_task: op("anyone", byTask, ok, "consequential"),
  stop_all: op("anyone", empty, ok, "consequential"),
};
export type Operation = keyof typeof operations;
export type Input<K extends Operation> = z.input<(typeof operations)[K]["input"]>;
export type Output<K extends Operation> = z.output<(typeof operations)[K]["output"]>;
export function isOperation(name: unknown): name is Operation {
  return typeof name === "string" && Object.hasOwn(operations, name);
}

// Bound the unfinished line too, including when a peer never sends a newline.
export function lines(limit: number, receive: (line: string) => void, overflow: () => void) {
  let rest = Buffer.alloc(0);
  return (data: Buffer) => {
    let start = 0;
    while (start < data.length) {
      const end = data.indexOf(10, start);
      const part = data.subarray(start, end < 0 ? data.length : end);
      if (rest.length + part.length > limit) return overflow();
      const line = rest.length ? Buffer.concat([rest, part]) : part;
      if (end < 0) {
        rest = Buffer.from(line);
        return;
      }
      rest = Buffer.alloc(0);
      receive(line.toString("utf8"));
      start = end + 1;
    }
  };
}

export const canvasHint =
  "For canvas clicks only, add offset {x,y} in CSS pixels from the padding box’s top-left. Snapshot shows width × height.";
export const siteHint =
  "blockedOrigin identifies a site Browzer did not open because the owner has not allowed it. Use goto on that site to ask.";
export const hostedLimits = [
  "Hosted requires dialogs=dismiss and no profile or identity. prompt() throws.",
  "One popup tab per click. Shared saves only same-origin HTTPS or blob downloads. No iframe clicks or fills.",
  "Screenshots must fit the viewport.",
] as const;
export const expiredAdvice =
  "The owner did not answer in time. The action was not performed. Do not retry.";
export const approvalAdvice =
  "On shared navigation, approval_required can mean the owner must allow the site. On approval_required, leave the reviewed tab in this session alone (no snapshots). On other tabs, use only snapshot, text, table or wait with text. Other actions wait. Check approval_status with approvalId. If approved, retry the reviewed action unchanged with the same ref exactly once before starting another consequential action. Keep both refs for drag. On stale_snapshot, take a new snapshot.";

export function fileAdvice(request = "Use handoff_request with the file and destination") {
  return `Only the owner can choose files. ${request}, wait for handback via control_status, then verify with a fresh snapshot without retrying the control.`;
}

export function description(name: Operation) {
  switch (name) {
    case "session_create":
      return `Default private sessions (engine=headless) start signed out, reset on close. Profile accepts profile_list names/IDs. Shared (hosted) asks the owner per HTTPS site each session. Modes never grant permissions. Approvals require the Browzer app. Use result.id as sessionId and result.task.id as taskId. Check status (result.hostedAvailable) before engine=hosted. ${hostedLimits.join(" ")}`;
    case "profile_list":
      return "List saved profile names and IDs this agent has permission to use.";
    case "session_list":
      return "List your live sessions and task states. Use each result[].id as sessionId for tab_list or session_status.";
    case "session_status":
      return "Check one session by sessionId. Read result.task.state before resuming work. For waiting_approval, use approval_status or recover the ID with approval_request.";
    case "session_pause":
      return "Pause page actions across the session identified by sessionId. Use session_resume to continue, then check tab_list for updated ownership.";
    case "session_resume":
      return "Resume a session you paused using sessionId. Only the owner can lift an owner pause. Check result.task.state and refresh tab IDs and generations with tab_list.";
    case "session_close":
      return "Cancel unfinished work and close all tabs in sessionId. Use task_complete instead for verified success.";
    case "tab_create":
      return "Open a blank tab in sessionId. Pass result.id as tabId and result.ownership.generation as generation to action_run. Start with goto.";
    case "tab_list":
      return "Find open tabs by sessionId, oldest first, so a tab opened by a click is last. Use url and title when available to identify the page. For each tab you control, pass its id as tabId and ownership.generation as generation to action_run.";
    case "tab_close":
      return "Close one tab by tabId. Use tab_list to find remaining tabs or task_complete to finish verified work.";
    case "diagnostics":
      return "Read recent console messages, errors and network activity for tabId. Shared sessions show download records only. result.downloads entries include name, bytes, state (in_progress, completed or cancelled) and downloadId when completed. Trust the download state even if network shows the request as aborted (net::ERR_ABORTED). Poll diagnostics while in_progress. Use downloadId for download_export only when completed.";
    case "status":
      return "Check service health, engine availability, limits and usage. Check result.hostedAvailable before requesting a hosted session with session_create.";
    case "task_complete":
      return "Record verified success and close the session and all its tabs. Pass taskId from session_create (result.task.id). Success returns null. No session_close is needed. Call once, last, even for read-only work. Keep result brief for the owner and omit sensitive details.";
    case "task_progress":
      return "Report a milestone to the owner using taskId from session_create (result.task.id). Omit sensitive details and page content. Continue the task, then call task_complete after verifying success.";
    case "action_run":
      return [
        "Run one action with tabId and generation. Await each click. A null result means the action returned. Verify navigation or delayed updates with wait, text or snapshot.",
        'For navigation, click, submit, drag, fill, select, hover or scroll, add observe: "snapshot" beside action to get result.actionResult and result.observation with fresh refs for this tab. After navigation, scroll, click or submit, the snapshot waits up to 3 seconds for requests started by the action. Use wait with text for timers or later changes.',
        "If result.observation is null, the action completed. Check result.observationError and retry only the snapshot when permitted.",
        "fill sets the field value immediately, but filtering or validation may finish later. Before reading results, use wait with text for visible text to appear or add absent: true for it to disappear.",
        canvasHint,
        fileAdvice(),
        "drag moves between two visible main-page refs (from, to) using synthetic HTML5, pointer and mouse events. Sites that require pointer capture or trusted input may fail. Verify the result. No disk files, cross-tab or cross-frame drags, or pixel offsets.",
        "Use submit to submit a field’s form or activate a submit button or link without key events, and click a visible control instead if native submission is unsupported.",
        "snapshot gives element refs and marks disabled controls in result.text. It omits text box values, though the page may repeat them elsewhere. A field marked invalid:missing, invalid:format, invalid:range or invalid:other fails the browser's own validation, which normally blocks its form from submitting. Correct the field, or stop and report, before a submit that needs owner review.",
        "Pass the last snapshot id as since inside snapshot or beside observe. Expect full text or changed lines. Remove old ref markers, keep prefix and suffix line counts around lines, then insert fresh refs at zero-based refLines in elements order.",
        "text reads visible page text without replacing snapshot refs. Without ref, it reads the main document body, excluding iframe content. If truncated, repeat with offset set to nextOffset.",
        "table lists tables with fresh refs, captions and row counts, or reads columns and rows for one ref. Continue with the same ref and offset set to nextOffset.",
        approvalAdvice,
        siteHint,
        "On permission_denied, do not retry during this session.",
      ].join(" ");
    case "download_export":
      return "Save a completed download with owner approval in the owner’s Browzer folder before task_complete. Pass tabId and generation plus the downloadId from diagnostics. On approval_required, check approval_status. You can still read other tabs while waiting. Retry the approved action first. If it was this export, repeat it once with the same arguments plus approvalId.";
    case "approval_request":
      return "Recover result.approvalId for a pending decision using sessionId if the original response was lost. Pass approvalId to approval_status.";
    case "approval_status":
      return "Check approvalId from approval_required. While pending, call again with waitMs 30000 or poll every two seconds. expiresAt is Unix time in milliseconds. The ID may refer to another tab. While pending, only read other tabs. If approved, retry the reviewed action unchanged once before another consequential action. Stop on denied or consumed. Consumed means one attempt started, so verify success on the page or in the export result. For denied, reason can be rejected, expired or cancelled. If absent, do not infer why. If expired, the owner did not answer in time.";
    case "handoff_request":
      return "Ask the owner to take over tabId and give a reason. For uploads, name the destination in reason and optionally pass suggestedFile (one filename, no path). The owner opens the file chooser, picks a folder and confirms the file and receiving site. Call control_status with tabId, afterGeneration set to your last generation and waitMs 30000. During takeover, repeat with the owner’s generation for up to two minutes. If nobody takes over or the same blocker remains after handback, explain what is needed and stop.";
    case "control_status":
      return 'Read ownership for tabId or wait up to waitMs (max 30000) for a generation newer than afterGeneration. An unchanged generation means no change was observed. result.controller is "human" or an agent object {id}. You control the tab when result.controller.id matches your task.agent.id. After handback, use result.generation for a fresh action_run snapshot before any other page action.';
    default:
      return name.replaceAll("_", " ");
  }
}
