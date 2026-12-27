import type { Writable } from "node:stream";
import { DestinationChanged } from "../../packages/browser-runtime/destinations";
import type { PageEvent, SessionDriver } from "../../packages/browser-runtime/driver";
import type { FrameHandler } from "../../packages/browser-runtime/preview";
import { Fault } from "../service/tasks";
import { type DriverRequest, type DriverResponse, fromService, pipeWriter } from "./driver-pipe";

type CallFields<T> = T extends { id: string } ? Omit<T, "v" | "id"> : never;
type Call = CallFields<Exclude<DriverRequest, { op: "cancel" }>>;
type Reply = Extract<DriverResponse, { id: string }>;
type Result = Extract<Reply, { result: unknown }>["result"];
type Pending = {
  finish: (reply: Reply) => void;
  fail: (shutdown: boolean) => void;
  cancelSession?: string;
};

function invalid(): never {
  // pipeReader closes the channel without logging either side's private data.
  throw Error("Unexpected driver reply");
}
const empty = (result: Result) => (result === null ? undefined : invalid());
class NotDispatched extends Fault {
  readonly dispatched = false;
}

export function driverClient(output: Writable) {
  const writer = pipeWriter(fromService, output);
  const pending = new Map<string, Pending>();
  const sessions = new Map<string, (lost: boolean) => void>();
  const pages = new Map<string, (event: PageEvent, generation?: number) => void>();
  const streams = new Map<string, { pageId: string; frame: FrameHandler }>();
  let closed = false;
  let sequence = 0;
  function close(shutdown = false) {
    if (closed) return;
    closed = true;
    for (const p of pending.values()) p.fail(shutdown);
    pending.clear();
    for (const end of sessions.values()) end(!shutdown);
    streams.clear();
  }
  function receive(message: DriverResponse) {
    if (closed) return;
    if ("id" in message) {
      const p = pending.get(message.id);
      if (!p) invalid();
      p.finish(message);
      pending.delete(message.id);
      return;
    }
    if (message.sequence <= sequence) invalid();
    sequence = message.sequence;
    if (message.event === "sessionLost") {
      const end = sessions.get(message.sessionId);
      if (!end) invalid();
      return end(true);
    }
    if (message.event === "frame") {
      const { tabId, subscriptionId, base64, ...data } = message.frame;
      const stream = streams.get(subscriptionId);
      if (stream?.pageId !== tabId) invalid();
      void Promise.resolve(stream.frame({ ...data, data: Buffer.from(base64, "base64") }))
        .then(() => writer.send({ v: 1, op: "ack", subscriptionId }))
        .catch(() => close());
      return;
    }
    const page = pages.get(message.pageId);
    if (!page) invalid();
    if (message.event === "navigation") page({ type: "navigation", origin: message.origin });
    else if (message.event === "chooser") {
      const { requestId: id, multiple, extensions } = message;
      page({ type: "chooser", request: { id, multiple, extensions } }, message.generation);
    } else page({ type: message.event });
  }

  function cancel(id: string) {
    const entry = pending.get(id);
    if (!entry?.cancelSession) return;
    delete entry.cancelSession;
    void writer.send({ v: 1, op: "cancel", id }).catch(() => close());
  }
  function call<T>(
    request: Call,
    decode: (result: Result) => T,
    before?: () => void,
    signal?: AbortSignal,
  ) {
    const id = crypto.randomUUID();
    const abort = () => cancel(id);
    return new Promise<T>((resolve, reject) => {
      if (closed) throw new Fault("engine_unavailable");
      if (pending.size >= 64) throw new Fault("busy");
      const effect =
        request.op === "activate" ||
        request.op === "humanInput" ||
        request.op === "answerFiles" ||
        (request.op === "execute" &&
          !["text", "snapshot", "screenshot"].includes(request.action.kind));
      const fail = (shutdown: boolean) =>
        reject(
          new Fault(effect ? "outcome_unknown" : shutdown ? "cancelled" : "engine_unavailable"),
        );
      function finish(reply: Reply) {
        if ("destinationChanged" in reply) {
          if (request.op !== "activate" || !request.expected) invalid();
          return reject(new DestinationChanged());
        }
        if (reply.dispatched && !effect) invalid();
        if ("error" in reply)
          return reject(
            reply.dispatched ? new Fault("outcome_unknown") : new NotDispatched(reply.error),
          );
        if (
          effect &&
          !reply.dispatched &&
          !(request.op === "execute" && ["back", "forward"].includes(request.action.kind)) &&
          !(request.op === "activate" && request.expected && reply.result)
        )
          invalid();
        resolve(decode(reply.result));
      }
      void writer
        .send({ v: 1, id, ...request }, () => {
          signal?.throwIfAborted();
          before?.();
          const entry: Pending = { finish, fail };
          if (
            "sessionId" in request &&
            (effect ||
              (request.op === "setControl" && !request.human) ||
              (request.op === "execute" && request.action.kind === "screenshot"))
          )
            entry.cancelSession = request.sessionId;
          pending.set(id, entry);
          if (entry.cancelSession) signal?.addEventListener("abort", abort);
        })
        .catch((error) => {
          if (pending.has(id)) close();
          else reject(error);
        });
    }).finally(() => signal?.removeEventListener("abort", abort));
  }

  async function session(
    localOrigins: readonly string[],
    lost: () => void,
  ): Promise<SessionDriver> {
    const sessionId = crypto.randomUUID();
    const owned = new Set<string>();
    function end(failed: boolean) {
      if (!sessions.delete(sessionId)) return;
      for (const id of owned) pages.get(id)?.({ type: "closed" });
      if (failed) lost();
    }
    await call(
      { op: "openSession", sessionId, options: { localOrigins: [...localOrigins] } },
      (result) => {
        empty(result);
        sessions.set(sessionId, end);
      },
    );
    if (!sessions.has(sessionId)) throw new Fault("engine_unavailable");
    return {
      cancelEffects() {
        for (const [id, entry] of pending) if (entry.cancelSession === sessionId) cancel(id);
      },
      stopDiagnostics: () => call({ op: "stopDiagnostics", sessionId }, empty),
      async close() {
        if (!sessions.has(sessionId)) return;
        await call({ op: "closeSession", sessionId }, empty);
        end(false);
      },
      async openPage(receive) {
        if (!sessions.has(sessionId)) throw new Fault("engine_unavailable");
        const pageId = crypto.randomUUID();
        const page = { sessionId, pageId, generation: 0 };
        await call({ op: "openPage", ...page }, (result) => {
          empty(result);
          owned.add(pageId);
          pages.set(pageId, (event, generation) => {
            if (event.type === "closed") {
              pages.delete(pageId);
              owned.delete(pageId);
              for (const [id, stream] of streams) if (stream.pageId === pageId) streams.delete(id);
            }
            if (generation === undefined || generation === page.generation) receive(event);
          });
        });
        if (!pages.has(pageId)) throw new Fault("engine_unavailable");
        return {
          async execute(generation, action, check, acquireCapture, signal) {
            const release = action.kind === "screenshot" && (await acquireCapture?.());
            try {
              return await call(
                { ...page, generation, op: "execute", action },
                (r) => {
                  switch (action.kind) {
                    case "text":
                      return typeof r === "string" ? r : invalid();
                    case "snapshot":
                      return r && typeof r === "object" && "elements" in r ? r : invalid();
                    case "screenshot":
                      return r && typeof r === "object" && "base64" in r
                        ? Buffer.from(r.base64, "base64")
                        : invalid();
                    case "paste":
                      return r && typeof r === "object" && "sourceOrigin" in r ? r : invalid();
                    default:
                      return empty(r);
                  }
                },
                check,
                signal,
              );
            } finally {
              if (release) release();
            }
          },
          inspectClick: (generation, ref) =>
            call({ ...page, generation, op: "inspectClick", ref }, (r) =>
              r && typeof r === "object" && "details" in r ? r : invalid(),
            ),
          activate: (generation, ref, expected, before, scope) =>
            call(
              { ...page, generation, op: "activate", ref, expected },
              (r) => (r === null || (typeof r === "object" && "changed" in r) ? r : invalid()),
              before,
              scope?.signal,
            ),
          setControl(generation, human, signal) {
            page.generation = generation;
            return call({ ...page, op: "setControl", human }, empty, undefined, signal);
          },
          humanInput: (generation, input, signal) =>
            call(
              { ...page, generation, op: "humanInput", input },
              (r) => (Array.isArray(r) ? r : empty(r)),
              undefined,
              signal,
            ),
          answerFiles: (generation, requestId, paths, signal) =>
            call(
              { ...page, generation, op: "answerFiles", requestId, paths },
              empty,
              undefined,
              signal,
            ),
          diagnostics: () => call({ ...page, op: "diagnostics" }, empty),
          close: () => call({ ...page, op: "closePage" }, empty),
          async preview(options, frame) {
            const subscriptionId = crypto.randomUUID();
            streams.set(subscriptionId, { pageId, frame });
            try {
              await call({ ...page, op: "preview", subscriptionId, options }, empty);
            } catch (error) {
              streams.delete(subscriptionId);
              throw error;
            }
            return async () => {
              if (!streams.has(subscriptionId)) return;
              await call({ op: "stopPreview", subscriptionId }, empty);
              streams.delete(subscriptionId);
            };
          },
        };
      },
    };
  }
  return {
    session,
    receive,
    close,
    get available() {
      return !closed;
    },
  };
}
