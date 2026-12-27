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
  sessionId: string | undefined;
  cancellable: boolean;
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
  // The peer still owes one reply for each retired request. Keep only its id.
  const retired = new Set<string>();
  const sessions = new Map<string, (lost: boolean) => void>();
  const pages = new Map<string, (event: PageEvent, generation?: number) => void>();
  const streams = new Map<string, { sessionId: string; pageId: string; frame: FrameHandler }>();
  let closed = false;
  let sequence = 0;
  function close(shutdown = false) {
    if (closed) return;
    closed = true;
    for (const p of pending.values()) p.fail(shutdown);
    pending.clear();
    retired.clear();
    for (const end of sessions.values()) end(!shutdown);
    streams.clear();
  }
  function receive(message: DriverResponse) {
    if (closed) return;
    if ("id" in message) {
      if (retired.delete(message.id)) return;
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
    if (!entry?.cancellable) return;
    entry.cancellable = false;
    void writer.send({ v: 1, op: "cancel", id }).catch(() => close());
  }
  function call<T>(
    request: Call,
    decode: (result: Result) => T,
    before?: () => void,
    signal?: AbortSignal,
  ) {
    const id = crypto.randomUUID();
    let abort = () => cancel(id);
    const promise = new Promise<T>((resolve, reject) => {
      if (request.op === "openSession") {
        abort = () => {
          if (!pending.delete(id)) return;
          retired.add(id);
          reject(signal?.reason);
          // openSession installs the session synchronously on the ordered pipe.
          // Close it even if its acknowledgement never reaches us.
          const closeId = crypto.randomUUID();
          retired.add(closeId);
          void writer
            .send({ v: 1, op: "closeSession", id: closeId, sessionId: request.sessionId })
            .catch(() => close());
        };
      }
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
          const sessionId =
            "sessionId" in request
              ? request.sessionId
              : streams.get(request.subscriptionId)?.sessionId;
          const cancellable =
            effect ||
            (request.op === "setControl" && !request.human) ||
            (request.op === "execute" && request.action.kind === "screenshot");
          pending.set(id, { finish, fail, sessionId, cancellable });
          if (cancellable || request.op === "openSession") signal?.addEventListener("abort", abort);
        })
        .catch((error) => {
          if (pending.has(id)) close();
          else reject(error);
        });
    });
    return signal ? promise.finally(() => signal.removeEventListener("abort", abort)) : promise;
  }

  async function session(
    localOrigins: readonly string[],
    lost: () => void,
    signal?: AbortSignal,
  ): Promise<SessionDriver> {
    const sessionId = crypto.randomUUID();
    const owned = new Set<string>();
    function end(failed: boolean) {
      if (!sessions.delete(sessionId)) return;
      if (failed)
        for (const [id, entry] of pending) {
          if (entry.sessionId !== sessionId) continue;
          pending.delete(id);
          retired.add(id);
          entry.fail(false);
        }
      for (const id of owned) pages.get(id)?.({ type: "closed" });
      if (failed) lost();
    }
    await call(
      { op: "openSession", sessionId, options: { localOrigins: [...localOrigins] } },
      (result) => {
        empty(result);
        sessions.set(sessionId, end);
      },
      undefined,
      signal,
    );
    if (!sessions.has(sessionId)) throw new Fault("engine_unavailable");
    return {
      cancelEffects() {
        for (const [id, entry] of pending) if (entry.sessionId === sessionId) cancel(id);
      },
      stopDiagnostics: () => call({ op: "stopDiagnostics", sessionId }, empty),
      async close() {
        if (!sessions.has(sessionId)) return;
        try {
          await call({ op: "closeSession", sessionId }, empty);
        } finally {
          end(false);
        }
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
            return call(
              { ...page, op: "setControl", human, generation },
              empty,
              () => {
                page.generation = generation;
              },
              signal,
            );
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
            streams.set(subscriptionId, { sessionId, pageId, frame });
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
