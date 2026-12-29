import { once } from "node:events";
import type { Writable } from "node:stream";
import {
  actionRequest,
  click,
  drag,
  errorCode,
  fileOrigin,
  lines,
  maxDownloads,
  maxRequestBytes,
  maxResponseBytes,
  operations,
  previewFrame,
  tableResult as table,
} from "@browzer/protocol";
import { z } from "zod";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { maxMessage, sanitized } from "../../packages/browser-runtime/diagnostics.ts";

const id = actionRequest.shape.tabId;
const generation = actionRequest.shape.generation;
// Older peers reject unknown operations. Offer metadata in the opaque session
// ID and wait for an explicit acknowledgement instead of probing a live page.
export const metadataPrefix = "metadata:";
// Keep the older metadata handshake and opt in to extended chooser events.
export const fileOriginPrefix = `${metadataPrefix}files:`;
const v = z.literal(1);
const text = z.string();
const bool = z.boolean();
const origin = text.refine((s) => s.startsWith("https://") && URL.parse(s)?.origin === s);
const session = z.strictObject({ v, id, sessionId: id });
const page = session.extend({ pageId: id, generation });
const expected = z.strictObject({ details: text, destination: text, method: text });
const facts = expected.extend({
  site: text,
  name: text,
  nameMasked: bool.optional(),
  maskedDestination: text.optional(),
  nameConsequence: z.enum(["send", "submit", "purchase", "delete", "account"]).nullable(),
  // Only frame origin affects grants. The exact destination still binds the approval.
  url: text.refine((url) => url === "about:blank" || URL.parse(url)?.origin === url),
  testId: z.null(),
  ambiguous: bool,
  link: bool,
  submits: bool,
  implicitWrite: bool,
  password: bool,
  payment: bool,
});
const action = actionRequest.shape.action.refine(
  (a) => a.kind !== "drag" && a.kind !== "click" && a.kind !== "submit" && a.kind !== "wait",
);
const target = z.union([id, drag, click]);
const calls = z.discriminatedUnion("op", [
  session.extend({
    op: z.literal("openSession"),
    options: operations.session_create.input
      .pick({ localOrigins: true, viewport: true })
      .extend({ shared: bool.optional() })
      .refine((o) => !o.shared || !o.localOrigins?.length),
  }),
  session.extend({ op: z.literal("allowOrigin"), origin }),
  session.extend({ op: z.enum(["closeSession", "stopDiagnostics"]) }),
  page.extend({ op: z.enum(["openPage", "closePage", "diagnostics", "metadata"]) }),
  page.extend({
    op: z.literal("execute"),
    action: z.union([action, z.strictObject({ kind: z.literal("text"), poll: z.literal(true) })]),
  }),
  page.extend({ op: z.literal("inspectClick"), ref: target, submit: bool.optional() }),
  page.extend({
    op: z.literal("activate"),
    ref: target,
    expected: expected.extend({ submit: bool.optional() }).optional(),
  }),
  page.extend({ op: z.literal("setControl"), human: bool }),
  page.extend({ op: z.literal("humanInput"), input: operations.human_input.input.shape.input }),
  page.extend({
    op: z.literal("answerFiles"),
    requestId: id,
    paths: operations.files_answer.input.shape.paths,
  }),
  page.extend({
    op: z.literal("preview"),
    subscriptionId: id,
    options: operations.preview_subscribe.input.omit({ tabId: true }),
  }),
  z.strictObject({ v, op: z.literal("stopPreview"), id, subscriptionId: id }),
  z.strictObject({ v, op: z.literal("ack"), subscriptionId: id }),
  z.strictObject({ v, op: z.literal("cancel"), id }),
]);

const request = calls.refine((call) => {
  if (call.op !== "inspectClick" && call.op !== "activate") return true;
  const submit = call.op === "inspectClick" ? call.submit : call.expected?.submit;
  return !submit || typeof call.ref === "string" || call.ref.kind !== "click" || !call.ref.offset;
});

const snapshot = z.strictObject({
  id,
  url: text,
  title: text,
  text,
  truncated: bool,
  elements: z.array(z.strictObject({ ref: id, tag: text, label: text, testId: text.nullable() })),
});
const event = z.strictObject({ v, sequence: generation, pageId: id });
const metadata = operations.tab_list.output.element
  .pick({ url: true, title: true })
  .required()
  .strict();
const reply = z.strictObject({ v, id, dispatched: bool });
const changed = z.strictObject({ changed: facts });
const screenshot = z.strictObject({ base64: text });
const paste = z.strictObject({ sourceOrigin: text, targetOrigin: text });
// Match the collector's history and message limits.
const log = operations.diagnostics.output.shape;
const message = text.max(maxMessage);
const source = z.strictObject({
  downloadId: z.uuid(),
  guid: z.uuid(),
  directory: text,
  directoryId: text,
  fileId: text,
  name: text,
  origin: text,
  bytes: z.int().nonnegative(),
});
export type DownloadSource = z.infer<typeof source>;
const diagnostics = z.strictObject({
  downloads: log.downloads.unwrap().element.strict().array().max(maxDownloads).optional(),
  sources: source.array().max(maxDownloads).optional(),
  console: log.console.element.strict().extend({ text: message }).array().max(100),
  errors: message.array().max(100),
  network: log.network.element
    .strict()
    .extend({
      url: text.max(2048).refine((url) => URL.canParse(url) && sanitized(url) === url),
      failure: message.nullable(),
    })
    .array()
    .max(100),
});
const response = z.union([
  reply.extend({ error: errorCode }),
  // A native navigation can be blocked after page click handlers have run.
  reply.extend({
    dispatched: z.literal(true),
    error: z.literal("permission_denied"),
    destinationChanged: z.literal(true),
  }),
  reply.extend({
    dispatched: z.literal(false),
    result: z.union([
      z.null(),
      text,
      snapshot,
      metadata,
      table,
      screenshot,
      facts,
      changed,
      diagnostics,
    ]),
  }),
  reply.extend({
    dispatched: z.literal(true),
    result: z.union([paste, operations.human_input.output, z.strictObject({ popup: text })]),
  }),
  z.strictObject({ v, sequence: generation, event: z.literal("sessionLost"), sessionId: id }),
  event.extend({ event: z.literal("pointer"), subscriptionId: id, x: z.number(), y: z.number() }),
  event.extend({ event: z.enum(["closed", "lost"]) }),
  event.extend({ event: z.literal("siteBlocked"), origin }),
  event.extend({ event: z.literal("navigation"), origin: text }),
  event.extend({
    event: z.literal("chooser"),
    generation,
    requestId: id,
    multiple: bool,
    fileOrigin: fileOrigin.optional(),
    extensions: z.array(text),
  }),
  z.strictObject({
    v,
    sequence: generation,
    event: z.literal("frame"),
    frame: previewFrame.strict(),
  }),
]);

export const fromService = { schema: request, limit: maxRequestBytes };
export const fromDesktop = { schema: response, limit: maxResponseBytes };
export type DriverRequest = z.infer<typeof request>;
export type DriverResponse = z.infer<typeof response>;
type Message = DriverRequest | DriverResponse;
type Codec<T extends Message> = { schema: z.ZodType<T>; limit: number };

// The first line remains the original raw token or ready marker. Never log rejected
// bytes or validation errors: either direction can contain human-only data.
export function pipeReader<T extends Message>(
  codec: Codec<T>,
  first: (line: string) => void,
  receive: (message: T) => void,
  close: () => void,
) {
  let initial = true;
  let closed = false;
  function fail() {
    if (closed) return;
    closed = true;
    close();
  }
  const read = lines(
    codec.limit,
    (line) => {
      if (closed) return;
      try {
        if (initial) {
          initial = false;
          if (!line) return fail();
          first(line);
        } else receive(codec.schema.parse(JSON.parse(line)));
      } catch {
        fail();
      }
    },
    fail,
  );
  return (data: Buffer) => {
    if (!closed) read(data);
  };
}

export function pipeWriter<T extends Message>(codec: Codec<T>, output: Writable) {
  // Bun child pipes can report writableLength=0 with writes still pending.
  let buffered = 0;
  const pending = new Set<string>();
  const closed = new AbortController();
  output.once("close", () => closed.abort());
  return {
    ack: (subscriptionId: string) => pending.delete(subscriptionId),
    async send(message: T, beforeWrite?: () => void) {
      if (!output.writable) throw Error("Driver pipe closed");
      const stream = "frame" in message ? message.frame.subscriptionId : undefined;
      if (stream && (pending.has(stream) || output.writableNeedDrain)) return false;
      const parsed = codec.schema.safeParse(message);
      if (!parsed.success) throw Error("Invalid driver message");
      const line = `${JSON.stringify(parsed.data)}\n`;
      const size = Buffer.byteLength(line);
      // Reserve one request budget for acknowledgements, cancellation and shutdown.
      const control =
        "op" in message &&
        ["ack", "cancel", "stopPreview", "closePage", "closeSession"].includes(message.op);
      const budget = codec.limit + (control ? maxRequestBytes : 0);
      if (size > codec.limit || buffered + size > budget) {
        if (stream) return false;
        throw Error("Driver pipe limit");
      }
      beforeWrite?.();
      if (stream) pending.add(stream);
      buffered += size;
      const writable = output.write(line, () => {
        buffered -= size;
      });
      if (!writable) await once(output, "drain", { signal: closed.signal });
      return true;
    },
  };
}
