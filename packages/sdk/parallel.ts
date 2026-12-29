import { setTimeout as delay } from "node:timers/promises";
import type { Input } from "@browzer/protocol";
import {
  BrowzerError,
  type Client,
  connect,
  openSession,
  type Page,
  type Session,
} from "@browzer/sdk";

/** profile accepts a saved name or ID from profile_list(). UUID-shaped names require the ID. */
export type ParallelTask<T> = Pick<Input<"session_create">, "mode" | "profile"> & {
  objective: string;
  localOrigins?: string[];
  run(page: Page, session: Session): Promise<T> | T;
};
export type ParallelResult<T> = { status: "done"; value: T } | { status: "failed"; error: unknown };
type Options = { limit?: number; signal?: AbortSignal };

async function admit<T>(open: () => Promise<T>, signal?: AbortSignal) {
  let ms = 50;
  for (;;) {
    signal?.throwIfAborted();
    try {
      return await open();
    } catch (error) {
      if (!(error instanceof BrowzerError) || error.code !== "busy") throw error;
      await delay(ms, undefined, { signal });
      // ponytail: cap admission backoff at one second. Only retry before user work begins.
      ms = Math.min(1000, ms * 2);
    }
  }
}

async function execute<T>(client: Client, task: ParallelTask<T>, signal?: AbortSignal) {
  const { objective, localOrigins, mode, profile } = task;
  // Await admission even on abort so a late session ID always reaches cleanup.
  const session = await admit(
    () => openSession(client, { objective, localOrigins, mode, profile }),
    signal,
  );
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal?.reason);
  let completed = false;
  const complete = session.complete;
  session.complete = async (summary) => {
    const result = await complete(summary);
    completed = true;
    return result;
  };
  try {
    signal?.throwIfAborted();
    signal?.addEventListener("abort", abort, { once: true });
    const work = async () => {
      const page = await admit(session.newPage, signal);
      signal?.throwIfAborted();
      return task.run(page, session);
    };
    const value = await Promise.race([work(), cancelled.promise]);
    signal?.throwIfAborted();
    if (!completed) await session.complete();
    return value;
  } finally {
    signal?.removeEventListener("abort", abort);
    if (!completed) await client.stop_task({ taskId: session.taskId });
  }
}

export async function runParallel<T>(
  source: Client | Parameters<typeof connect>[0],
  tasks: readonly ParallelTask<T>[],
  { limit, signal }: Options = {},
): Promise<ParallelResult<T>[]> {
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
    throw new RangeError("limit must be a positive integer");
  if (!tasks.length) return [];
  let owned: Client | undefined;
  try {
    signal?.throwIfAborted();
    const client = "session_create" in source ? source : await connect(source);
    if (source !== client) owned = client;
    const count = limit ?? ((await client.status?.())?.limits?.tasks || 5);
    const results: ParallelResult<T>[] = [];
    const queue = tasks.entries();
    async function worker() {
      for (const [i, task] of queue) {
        try {
          results[i] = { status: "done", value: await execute(client, task, signal) };
        } catch (error) {
          results[i] = { status: "failed", error: signal?.reason ?? error };
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(tasks.length, count) }, worker));
    return results;
  } catch (error) {
    return tasks.map(() => ({ status: "failed", error }));
  } finally {
    await owned?.close();
  }
}
