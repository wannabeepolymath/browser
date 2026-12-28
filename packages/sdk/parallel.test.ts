import { expect, test } from "bun:test";
import { BrowzerError, type Client, type ParallelTask, runParallel } from ".";

function service(reported = 2) {
  const live = new Set<string>();
  const done: string[] = [];
  const stopped: string[] = [];
  let peak = 0;
  const client = {
    status: async () => ({ limits: { tasks: reported } }),
    async session_create({ objective }: { objective: string }) {
      live.add(objective);
      peak = Math.max(peak, live.size);
      return { id: `session-${objective}`, task: { id: objective } };
    },
    tab_create: async () => ({ id: "tab", ownership: { generation: 1 } }),
    async task_complete({ taskId }: { taskId: string }) {
      done.push(taskId);
      live.delete(taskId);
    },
    async stop_task({ taskId }: { taskId: string }) {
      stopped.push(taskId);
      live.delete(taskId);
    },
  } as unknown as Client;
  return { client, done, stopped, live, peak: () => peak };
}

const tasks = (run: ParallelTask<string>["run"]) =>
  Array.from({ length: 6 }, (_, i) => ({ objective: String(i), run }));

for (const [limit, reported, expected] of [
  [undefined, 2, 2],
  [3, 5, 3],
  [undefined, 0, 5],
] as const) {
  test(`parallel limit ${expected} includes cleanup and preserves order`, async () => {
    const s = service(reported);
    const gate = Promise.withResolvers<void>();
    const result = await runParallel(
      s.client,
      tasks(async (_, session) => {
        if (session.taskId === "0") await gate.promise;
        else gate.resolve();
        if (session.taskId === "2") throw Error("one failure");
        if (session.taskId === "4") await session.complete("Verified");
        return session.taskId;
      }),
      limit ? { limit } : {},
    );
    expect(s.peak()).toBe(expected);
    const values = result.map((r) => (r.status === "done" ? r.value : String(r.error)));
    expect(values).toEqual(["0", "1", "Error: one failure", "3", "4", "5"]);
    expect(s.done).toHaveLength(5);
    expect(s.stopped).toEqual(["2"]);
    expect(s.live.size).toBe(0);
  });
}

test("busy retries admission, never the task", async () => {
  const s = service();
  const open = s.client.session_create;
  let attempts = 0;
  s.client.session_create = async (args) => {
    if (++attempts === 1) throw new BrowzerError("busy");
    return open(args);
  };
  const result = await runParallel(
    s.client,
    [
      { objective: "read", run: () => 42 },
      {
        objective: "write",
        run: () => {
          throw new BrowzerError("busy");
        },
      },
    ],
    { limit: 1 },
  );
  expect(result[0]).toEqual({ status: "done", value: 42 });
  expect(result[1]).toMatchObject({ status: "failed", error: { code: "busy" } });
  expect(attempts).toBe(3);
  expect(s.stopped).toEqual(["write"]);
});

test("abort stops all open sessions even if callbacks never settle", async () => {
  const s = service();
  const controller = new AbortController();
  let started = 0;
  const result = await runParallel(
    s.client,
    tasks(async () => {
      if (++started === 2) controller.abort(Error("stop"));
      return new Promise<string>(() => {});
    }),
    { signal: controller.signal },
  );
  expect(started).toBe(2);
  expect(s.stopped.sort()).toEqual(["0", "1"]);
  expect(s.live.size).toBe(0);
  expect(result).toEqual(Array(6).fill({ status: "failed", error: controller.signal.reason }));
});

test("a session admitted during cancellation is stopped before opening a page", async () => {
  const s = service();
  const controller = new AbortController();
  const open = s.client.session_create;
  s.client.session_create = (args) => {
    controller.abort();
    return open(args);
  };
  const queued = tasks(() => "unused");
  await runParallel(s.client, queued, { limit: 1, signal: controller.signal });
  expect(s.stopped).toEqual(["0"]);
  expect(s.live.size).toBe(0);
});

test("invalid limits fail before admission", async () => {
  const s = service();
  const queued = tasks(() => "unused");
  for (const limit of [0, -1, 1.5, NaN])
    await expect(runParallel(s.client, queued, { limit })).rejects.toThrow("limit");
  expect(s.peak()).toBe(0);
});
