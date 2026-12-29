import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { Writable } from "node:stream";
import type { HostedClickScope, Options } from "../../packages/browser-runtime";
import { DestinationChanged } from "../../packages/browser-runtime/destinations";
import type { PageDriver, PageEvent, SessionDriver } from "../../packages/browser-runtime/driver";
import type { FrameHandler, PreviewOptions } from "../../packages/browser-runtime/preview";
import { Fault } from "../service/tasks";
import {
  type DownloadSource,
  type DriverRequest,
  type DriverResponse,
  fileOriginPrefix,
  fromService,
  pipeWriter,
} from "./driver-pipe";

type CallFields<T> = T extends { id: string } ? Omit<T, "v" | "id"> : never;
type Call = CallFields<Exclude<DriverRequest, { op: "cancel" }>>;
type Reply = Extract<DriverResponse, { id: string }>;
type Result = Extract<Reply, { result: unknown }>["result"];
type Pending = {
  finish: (reply: Reply) => void;
  fail: (shutdown: boolean) => void;
  sessionId: string | undefined;
  cancellable: "agent" | "human" | "cancelled" | false;
  abandon: () => void;
};

function invalid(): never {
  // pipeReader closes the channel without logging either side's private data.
  throw Error("Unexpected driver reply");
}
const empty = (result: Result) => (result === null ? undefined : invalid());
// A cancellation acknowledgement just after close can prove the effect never ran.
const cancellationGraceMs = 250;
class NotDispatched extends Fault {
  readonly dispatched = false;
}

// Allow slow desktop window creation well past the normal 10s request timeout.
export function driverClient(output: Writable, lifecycleMs = 30_000) {
  const writer = pipeWriter(fromService, output);
  const pending = new Map<string, Pending>();
  // A retired request can receive one reply, a lost page any number of buffered events.
  const retired = new Map<string, "reply" | "page">();
  const sessions = new Map<string, (lost: boolean) => void>();
  const pages = new Map<string, (event: PageEvent, generation?: number) => void>();
  type Stream = { sessionId: string; pageId: string; frame: FrameHandler };
  const streams = new Map<string, Stream & { onPointer: PreviewOptions["onPointer"] }>();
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
  function retire(id: string, kind: "reply" | "page" = "reply") {
    if (!closed && retired.set(id, kind).size > 1024) close();
  }
  function receive(message: DriverResponse) {
    if (closed) return;
    if ("id" in message) {
      if (retired.get(message.id) === "reply") {
        retired.delete(message.id);
        return;
      }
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
    const pageId = message.event === "frame" ? message.frame.tabId : message.pageId;
    if (retired.get(pageId) === "page") return;
    if (message.event === "pointer") {
      const stream = streams.get(message.subscriptionId);
      if (stream?.pageId !== pageId) invalid();
      return stream.onPointer?.(message.x, message.y);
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
    if (message.event === "navigation" || message.event === "siteBlocked")
      page({ type: message.event, origin: message.origin });
    else if (message.event === "chooser") {
      const { requestId: id, multiple, extensions, fileOrigin } = message;
      page(
        { type: "chooser", request: { id, multiple, extensions, fileOrigin } },
        message.generation,
      );
    } else page({ type: message.event });
  }

  function cancel(id: string) {
    const entry = pending.get(id);
    if (!entry?.cancellable || entry.cancellable === "cancelled") return;
    entry.cancellable = "cancelled";
    void writer.send({ v: 1, op: "cancel", id }).catch(() => close());
  }
  function call<T>(
    request: Call,
    decode: (result: Result, requestId: string) => T,
    before?: () => void,
    signal?: AbortSignal,
  ) {
    const id = crypto.randomUUID();
    const closing = request.op === "closeSession" || request.op === "closePage";
    const lifecycle =
      request.op === "allowOrigin" ||
      closing ||
      request.op === "openSession" ||
      request.op === "openPage";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort = () => cancel(id);
    const promise = new Promise<T>((resolve, reject) => {
      if (closed) throw new Fault("engine_unavailable");
      if (!closing && pending.size >= 64) throw new Fault("busy");
      function remove() {
        if (!pending.delete(id)) return false;
        retire(id);
        if (request.op === "openPage") retire(request.pageId, "page");
        return true;
      }
      function expire(reason: unknown) {
        if (!("sessionId" in request) || !remove()) return;
        const { sessionId } = request;
        sessions.get(sessionId)?.(true);
        // A lost session already satisfies a request to stop it.
        if (request.op === "closeSession") return resolve(decode(null, id));
        reject(reason);
        // The endpoint installs the session synchronously on the ordered pipe.
        const closeId = crypto.randomUUID();
        retire(closeId);
        void writer.send({ v: 1, op: "closeSession", id: closeId, sessionId }).catch(() => close());
      }
      if (request.op === "openSession") abort = () => expire(signal?.reason);
      const effect =
        request.op === "activate" ||
        request.op === "humanInput" ||
        request.op === "answerFiles" ||
        (request.op === "execute" &&
          !["text", "snapshot", "table", "screenshot"].includes(request.action.kind));
      const fail = (shutdown: boolean) =>
        reject(
          new Fault(effect ? "outcome_unknown" : shutdown ? "cancelled" : "engine_unavailable"),
        );
      function abandon() {
        if (!remove()) return;
        if (request.op === "closeSession") resolve(decode(null, id));
        else fail(false);
      }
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
        resolve(decode(reply.result, id));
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
            request.op === "humanInput" ||
            request.op === "answerFiles" ||
            (request.op === "setControl" && !request.human)
              ? "human"
              : effect || (request.op === "execute" && request.action.kind === "screenshot")
                ? "agent"
                : false;
          pending.set(id, { finish, fail, sessionId, cancellable, abandon });
          if (lifecycle) timer = setTimeout(() => expire(new Fault("timeout")), lifecycleMs);
          if (cancellable || request.op === "openSession") signal?.addEventListener("abort", abort);
        })
        .catch((error) => {
          if (pending.has(id)) close();
          else reject(error);
        });
    });
    if (!signal && !timer) return promise;
    return promise.finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    });
  }

  async function session(
    localOrigins: readonly string[],
    lost: () => void,
    signal?: AbortSignal,
    viewport?: Options["viewport"],
    shared?: boolean,
  ): Promise<SessionDriver> {
    const sessionId = fileOriginPrefix + crypto.randomUUID();
    let metadata = false;
    const owned = new Set<string>();
    function end(failed: boolean) {
      if (!sessions.delete(sessionId)) return;
      const cancelled: Pending[] = [];
      for (const entry of pending.values()) {
        if (entry.sessionId !== sessionId) continue;
        if (!failed && entry.cancellable === "cancelled") cancelled.push(entry);
        else entry.abandon();
      }
      if (cancelled.length)
        setTimeout(() => {
          for (const entry of cancelled) entry.abandon();
        }, cancellationGraceMs);
      for (const id of owned) {
        if (failed) retire(id, "page");
        pages.get(id)?.({ type: "closed" });
      }
      if (failed) lost();
    }
    await call(
      {
        op: "openSession",
        sessionId,
        options: {
          localOrigins: [...localOrigins],
          ...(viewport && { viewport }),
          ...(shared && { shared }),
        },
      },
      (result) => {
        if (result === "metadata") metadata = true;
        else empty(result);
        sessions.set(sessionId, end);
      },
      undefined,
      signal,
    );
    if (!sessions.has(sessionId)) throw new Fault("engine_unavailable");
    return {
      ...(shared && {
        allowOrigin: (origin: string) => call({ op: "allowOrigin", sessionId, origin }, empty),
      }),
      cancelEffects() {
        for (const [id, entry] of pending)
          if (entry.sessionId === sessionId && entry.cancellable === "agent") cancel(id);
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
      openPage: async function openPage(
        receive: Parameters<SessionDriver["openPage"]>[0],
        pageId: string = crypto.randomUUID(),
      ): Promise<PageDriver> {
        if (!sessions.has(sessionId)) throw new Fault("engine_unavailable");
        const page = { sessionId, pageId, generation: 0 };
        let sources: DownloadSource[] = [];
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
          ...(metadata && {
            metadata: (generation: number) =>
              call({ ...page, generation, op: "metadata" }, (r) =>
                r && typeof r === "object" && "title" in r && !("elements" in r) ? r : empty(r),
              ),
          }),
          async execute(generation, action, check, acquireCapture, signal) {
            const release = action.kind === "screenshot" && (await acquireCapture?.());
            try {
              return await call(
                { ...page, generation, op: "execute", action },
                (r) => {
                  switch (action.kind) {
                    case "text":
                      return typeof r === "string" ? r : invalid();
                    case "table":
                      return r && typeof r === "object" && ("rows" in r || "tables" in r)
                        ? r
                        : invalid();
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
          inspectClick: (generation, ref, _scope, submit) =>
            call({ ...page, generation, op: "inspectClick", ref, submit }, (r) =>
              r && typeof r === "object" && "details" in r ? r : invalid(),
            ),
          activate: (generation, ref, expected, before, scope?: HostedClickScope) =>
            call(
              { ...page, generation, op: "activate", ref, expected },
              (r, id) => {
                if (r === null || (typeof r === "object" && "changed" in r)) return r;
                if (typeof r === "object" && "popup" in r) {
                  // The activation id names exactly one gated native child. The service
                  // either claims it with openPage after admission or discards it.
                  const child = `popup:${id}`;
                  let claimed = false;
                  const discard = async () => {
                    if (!claimed && sessions.has(sessionId))
                      await call(
                        { op: "closePage", sessionId, pageId: child, generation: 0 },
                        empty,
                      );
                  };
                  if (scope) {
                    scope.popup = r.popup;
                    scope.openPopup = async (receive) => {
                      const driver = await openPage(receive, child);
                      claimed = true;
                      return driver;
                    };
                    scope.defer(discard);
                  } else void discard().catch(() => {});
                  return null;
                }
                return invalid();
              },
              before,
              scope?.signal,
            ),
          setControl(generation, human, signal) {
            return call(
              { ...page, op: "setControl", human, generation },
              empty,
              () => {
                sources = [];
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
          diagnostics() {
            const { generation } = page;
            return call({ ...page, op: "diagnostics" }, (r) => {
              sources = [];
              if (!r || typeof r !== "object" || !("console" in r)) return empty(r);
              // Only the evidence crosses the agent boundary.
              const { sources: files, downloads, ...log } = r;
              if (!downloads || generation !== page.generation) return log;
              sources =
                files?.filter((file) =>
                  downloads.some(
                    (d) =>
                      d.state === "completed" &&
                      d.downloadId === file.downloadId &&
                      d.bytes === file.bytes,
                  ),
                ) ?? [];
              return { ...log, downloads };
            });
          },
          download(id) {
            const source = sources.find((s) => s.downloadId === id);
            if (!source || !pages.has(pageId)) return;
            const { directory, directoryId, guid, fileId } = source;
            const options = { bigint: true, throwIfNoEntry: false } as const;
            const folder = lstatSync(directory, options);
            if (!folder?.isDirectory() || folder.ino.toString() !== directoryId) return;
            const file = lstatSync(join(directory, guid), options);
            if (file?.isFile() && file.nlink === 1n && `${file.ino}:${file.ctimeNs}` === fileId)
              return source;
          },
          close: () => call({ ...page, op: "closePage" }, empty),
          async preview({ onPointer, ...size }, frame) {
            const options = onPointer ? { ...size, pointer: true } : size;
            const subscriptionId = crypto.randomUUID();
            streams.set(subscriptionId, { sessionId, pageId, frame, onPointer });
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
