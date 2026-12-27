import { once } from "node:events";
import type { Writable } from "node:stream";
import {
  actionRequest,
  errorCode,
  lines,
  maxRequestBytes,
  maxResponseBytes,
  operations,
  previewFrame,
} from "@pool/protocol";
import { z } from "zod";

const id = actionRequest.shape.tabId;
const generation = actionRequest.shape.generation;
const v = z.literal(1);
const text = z.string();
const bool = z.boolean();
const session = z.strictObject({ v, id, sessionId: id });
const page = session.extend({ pageId: id, generation });
const expected = z.strictObject({ details: text, destination: text, method: text });
const facts = expected.extend({
  site: text,
  name: text,
  url: text,
  testId: text.nullable(),
  ambiguous: bool,
  link: bool,
  submits: bool,
  implicitWrite: bool,
  password: bool,
  payment: bool,
});
const action = actionRequest.shape.action.refine((a) => a.kind !== "click" && a.kind !== "wait");
const request = z.discriminatedUnion("op", [
  session.extend({
    op: z.literal("openSession"),
    options: operations.session_create.input.omit({ identity: true, identityId: true }),
  }),
  session.extend({ op: z.enum(["closeSession", "stopDiagnostics"]) }),
  page.extend({ op: z.enum(["openPage", "closePage", "diagnostics"]) }),
  page.extend({ op: z.literal("execute"), action }),
  page.extend({ op: z.literal("inspectClick"), ref: id }),
  page.extend({ op: z.literal("activate"), ref: id, expected }),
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
  z.strictObject({ v, op: z.enum(["stopPreview", "ack"]), subscriptionId: id }),
  z.strictObject({ v, op: z.literal("cancel"), id }),
]);

const snapshot = z.strictObject({
  url: text,
  title: text,
  text,
  truncated: bool,
  elements: z.array(z.strictObject({ ref: id, tag: text, label: text, testId: text.nullable() })),
});
const event = z.strictObject({ v, sequence: generation, pageId: id });
const response = z.union([
  z.strictObject({ v, id, error: errorCode }),
  z.strictObject({
    v,
    id,
    result: z.union([
      z.null(),
      text,
      snapshot,
      z.strictObject({ base64: text }),
      z.strictObject({ sourceOrigin: text, targetOrigin: text }),
      facts,
      z.strictObject({ changed: facts }),
      operations.human_input.output,
      operations.diagnostics.output,
    ]),
  }),
  event.extend({ event: z.enum(["closed", "lost"]) }),
  event.extend({ event: z.literal("navigation"), origin: text }),
  event.extend({
    event: z.literal("chooser"),
    requestId: id,
    multiple: bool,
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
type Message = z.infer<typeof request> | z.infer<typeof response>;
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
    async send(message: T) {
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
