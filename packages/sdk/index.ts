import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type ErrorCode,
  errorCode,
  type Input,
  lines,
  maxRequestBytes,
  maxResponseBytes,
  type Operation,
  type Output,
  operations,
  type ServiceEvent,
  welcome,
} from "@pool/protocol";

export function defaultSocketPath() {
  return process.env.POOL_SOCKET ?? join(homedir(), ".pool", "service.sock");
}

export class PoolError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode) {
    super(code);
    this.code = code;
  }
}

type Options = {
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
  connectionId: string;
  agentId: string;
  resumeToken: string;
  events_subscribe(
    params?: Input<"events_subscribe">,
    signal?: AbortSignal,
  ): AsyncIterableIterator<ServiceEvent>;
  close(): Promise<void>;
  reconnect(): Promise<Client>;
};

export async function connect(options: Options): Promise<Client> {
  const { socketPath = defaultSocketPath(), ...identity } = options;
  const socket = createConnection(socketPath);
  let sequence = 0;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: PoolError) => void }
  >();
  const streams = new Map<number, (event?: ServiceEvent) => void>();
  const closed = new Promise<void>((resolve) =>
    socket.once("close", () => {
      for (const item of pending.values()) item.reject(new PoolError("cancelled"));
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
          if (msg.method === "event") {
            streams.get(msg.params.id)?.(
              operations.events_subscribe.output.parse(msg.params.event),
            );
            return;
          }
          const item = pending.get(msg.id);
          if (!item) return;
          if (msg.error) item.reject(new PoolError(errorCode.parse(msg.error.data.code)));
          else item.resolve(msg.result);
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
    if (signal?.aborted || socket.destroyed) throw new PoolError("cancelled");
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    if (Buffer.byteLength(line) > maxRequestBytes) throw new PoolError("invalid_request");
    const abort = () => cancel(id);
    const timer = setTimeout(() => socket.destroy(), method === "hello" ? 5000 : 45000);
    try {
      return await new Promise<unknown>((resolve, reject) => {
        pending.set(id, { resolve, reject });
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
      if (!signal?.aborted) throw new PoolError("cancelled");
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
          const result = op.output.safeParse(await send(++sequence, name, params, signal));
          if (!result.success) throw new PoolError("invalid_request");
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
      events_subscribe: subscribe,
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
