// See example.ts for a local form submission with approval, outcome verification
// and recovery after a disconnect.
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type ErrorCode,
  type ErrorDetails,
  type Input,
  lines,
  maxRequestBytes,
  maxResponseBytes,
  type Operation,
  type Output,
  operations,
  type PreviewFrame,
  type PreviewPointer,
  previewFrame,
  previewPointer,
  rpcError,
  type ServiceEvent,
  welcome,
} from "@browzer/protocol";

export type { ErrorCode, LoginMode } from "@browzer/protocol";

export function defaultSocketPath() {
  return process.env.BROWZER_SOCKET ?? join(homedir(), ".browzer", "service.sock");
}

export class BrowzerError extends Error {
  readonly code: ErrorCode;
  /**
   * On approval_required, check approval_status with this ID. It may belong to another tab.
   * While pending, only use snapshot, text, table or wait with text on other tabs.
   * If approved, retry the reviewed action unchanged once before another consequential action.
   */
  readonly approvalId: string | undefined;
  readonly blockedOrigin?: string;
  readonly capacity?: ErrorDetails["capacity"];
  constructor(code: ErrorCode, approvalId?: string) {
    super(code);
    this.code = code;
    this.approvalId = approvalId;
  }
}

type PointerHandler = (update: PreviewPointer) => void | Promise<void>;
type PreviewHandler = (frame: PreviewFrame) => void | Promise<void>;
type Options = {
  /** UTF-8 bytes of each JSON-RPC response, including its terminating LF. */
  onResponseBytes?: (bytes: number) => void;
  onCancelTooLate?: (operation: Operation) => void;
  socketPath?: string | undefined;
  name: string;
  version?: string | undefined;
  controlToken?: string | undefined;
  resumeToken?: string | undefined;
};
type Unary = Exclude<Operation, "events_subscribe">;
type Call<K extends Unary> = (
  ...args: Record<never, never> extends Input<K>
    ? [params?: Input<K>, signal?: AbortSignal]
    : [params: Input<K>, signal?: AbortSignal]
) => Promise<Output<K>>;
export type Client = { [K in Unary]: Call<K> } & {
  readonly closed: Promise<void>;
  connectionId: string;
  agentId: string;
  resumeToken: string;
  events_subscribe(
    params?: Input<"events_subscribe">,
    signal?: AbortSignal,
  ): AsyncIterableIterator<ServiceEvent>;
  onPreview(handler: PreviewHandler, pointer?: PointerHandler): () => void;
  close(): Promise<void>;
  reconnect(): Promise<Client>;
};

export async function connect(options: Options): Promise<Client> {
  const {
    socketPath = defaultSocketPath(),
    onCancelTooLate,
    onResponseBytes,
    ...identity
  } = options;
  const previews = new Set<PreviewHandler>();
  const pointers = new Map<PreviewHandler, PointerHandler>();
  const socket = createConnection(socketPath);
  let sequence = 0;
  const pending = new Map<
    number,
    {
      onDisconnect: ErrorCode;
      resolve: (value: unknown) => void;
      reject: (err: BrowzerError) => void;
    }
  >();
  const streams = new Map<number, (event?: ServiceEvent) => void>();
  const closed = new Promise<void>((resolve) =>
    socket.once("close", () => {
      for (const item of pending.values()) item.reject(new BrowzerError(item.onDisconnect));
      for (const receive of streams.values()) receive();
      resolve();
    }),
  );
  socket.on("error", () => socket.destroy());
  socket.on(
    "data",
    lines(
      maxResponseBytes,
      (line) => {
        try {
          const msg = JSON.parse(line);
          if (msg.jsonrpc !== "2.0") throw new Error();
          if (msg.method === "preview") {
            if (msg.params.pointer) {
              const update = previewPointer.parse(msg.params);
              void Promise.allSettled([...pointers.values()].map(async (notify) => notify(update)));
              return;
            }
            const frame = previewFrame.parse(msg.params);
            void Promise.allSettled([...previews].map(async (handler) => handler(frame))).then(
              () => {
                if (!socket.destroyed)
                  socket.write(
                    `${JSON.stringify({ jsonrpc: "2.0", method: "$/previewAck", params: { subscriptionId: frame.subscriptionId } })}\n`,
                  );
              },
            );
            return;
          }
          if (msg.method === "event") {
            streams.get(msg.params.id)?.(
              operations.events_subscribe.output.parse(msg.params.event),
            );
            return;
          }
          const item = pending.get(msg.id);
          if (!item) return;
          onResponseBytes?.(Buffer.byteLength(line) + 1);
          if (msg.error) {
            const { code, ...details } = rpcError.parse(msg.error.data);
            item.reject(Object.assign(new BrowzerError(code), details));
          } else {
            item.resolve(msg.result);
            if (msg.cancelTooLate) onCancelTooLate?.(msg.cancelTooLate);
          }
        } catch {
          socket.destroy();
        }
      },
      () => socket.destroy(),
    ),
  );

  function cancel(id: number) {
    if (!socket.destroyed)
      socket.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id } })}\n`,
      );
  }

  async function send(id: number, method: string, params: unknown, signal?: AbortSignal) {
    if (signal?.aborted || socket.destroyed) throw new BrowzerError("cancelled");
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    if (Buffer.byteLength(line) > maxRequestBytes) throw new BrowzerError("invalid_request");
    const abort = () => cancel(id);
    const timer = setTimeout(() => socket.destroy(), method === "hello" ? 5000 : 45000);
    try {
      return await new Promise<unknown>((resolve, reject) => {
        const uncertain =
          method === "action_run" &&
          ["click", "drag", "submit"].includes((params as Input<"action_run">)?.action?.kind);
        pending.set(id, {
          resolve,
          reject,
          onDisconnect: uncertain
            ? "outcome_unknown"
            : method === "action_run" || method === "tab_create"
              ? "action_failed"
              : "cancelled",
        });
        signal?.addEventListener("abort", abort, { once: true });
        socket.write(`${line}\n`);
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      pending.delete(id);
    }
  }

  async function* subscribe(params: Input<"events_subscribe"> = {}, signal?: AbortSignal) {
    const id = ++sequence;
    const queue: ServiceEvent[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    const end = () => {
      ended = true;
      wake?.();
    };
    streams.set(id, (event) => {
      if (!event || queue.length >= 1024) return end();
      queue.push(event);
      wake?.();
    });
    signal?.addEventListener("abort", end, { once: true });
    try {
      await send(id, "events_subscribe", params, signal);
      while (!ended) {
        const item = queue.shift();
        if (item) yield item;
        else
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
      }
      if (!signal?.aborted) throw new BrowzerError("cancelled");
    } finally {
      signal?.removeEventListener("abort", end);
      streams.delete(id);
      cancel(id);
    }
  }

  try {
    const info = welcome.parse(await send(++sequence, "hello", identity));
    const methods = Object.fromEntries(
      Object.entries(operations).map(([name, op]) => [
        name,
        async (params: unknown = {}, signal?: AbortSignal) => {
          const value = await send(++sequence, name, params, signal).catch((error) => {
            // Older services reject new fields before handling the request.
            if (!(error instanceof BrowzerError) || error.code !== "invalid_request") throw error;
            if (name === "handoff_request") {
              const ask = operations.handoff_request.input.safeParse(params);
              if (!ask.success || !ask.data.suggestedFile) throw error;
              const { tabId, reason } = ask.data;
              return send(++sequence, name, { tabId, reason }, signal);
            }
            if (name !== "tab_list") throw error;
            const parsed = operations.tab_list.input.safeParse(params);
            if (!parsed.success || !parsed.data.details) throw error;
            return send(++sequence, name, { sessionId: parsed.data.sessionId }, signal);
          });
          const result = op.output.safeParse(value);
          if (!result.success) throw new BrowzerError("invalid_request");
          return result.data;
        },
      ]),
    );
    async function close() {
      socket.end();
      await closed;
    }
    return {
      ...info,
      ...methods,
      closed,
      events_subscribe: subscribe,
      onPreview(handler: PreviewHandler, pointer?: PointerHandler) {
        previews.add(handler);
        if (pointer) pointers.set(handler, pointer);
        return () => {
          pointers.delete(handler);
          previews.delete(handler);
        };
      },
      close,
      async reconnect() {
        await close();
        return connect({ ...options, resumeToken: info.resumeToken });
      },
    } as unknown as Client;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
export { openSession, type Page, type Session } from "./page.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
export { type ParallelResult, type ParallelTask, runParallel } from "./parallel.ts";
