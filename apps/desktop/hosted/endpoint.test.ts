import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { AgentSession } from "../../../packages/browser-runtime";
import type { PageDriver } from "../../../packages/browser-runtime/driver";
import { Refusal, Scheduler } from "../../../packages/core";
import { driverClient } from "../driver-client";
import { fromDesktop, fromService, pipeReader } from "../driver-pipe";
import { driverEndpoint } from "./endpoint";

const fail = () => {
  throw Error("broken pipe");
};
async function pipe(create: Parameters<typeof driverEndpoint>[2]) {
  const requests = new PassThrough(),
    replies = new PassThrough();
  const client = driverClient(requests);
  const endpoint = driverEndpoint(replies, fail, create);
  requests.on(
    "data",
    pipeReader(fromService, () => {}, endpoint.receive, fail),
  );
  replies.on(
    "data",
    pipeReader(fromDesktop, () => {}, client.receive, fail),
  );
  requests.write("ready\n");
  replies.write("token\n");
  return { session: await client.session([], fail), endpoint };
}

test("parallel pages serialize locally and cancellation and control overtake queued input", async () => {
  const held = Promise.withResolvers<void>();
  let hits = 0,
    started = 0,
    closed = 0;
  const { session, endpoint } = await pipe(() => ({
    async openPage(_receive, effect) {
      return {
        async activate(_generation: number, ref: string) {
          started++;
          if (ref === "early") await held.promise;
          effect?.();
          hits++;
          return null;
        },
        async setControl() {},
        async execute(_generation: number, action: { kind: string }) {
          return action.kind === "text" ? "ok" : undefined;
        },
      } as unknown as PageDriver;
    },
    async close() {
      closed++;
    },
    async stopDiagnostics() {},
  }));
  const a = await session.openPage(() => {}),
    b = await session.openPage(() => {});
  expect(await b.execute(0, { kind: "back" })).toBeUndefined();
  const early = a.activate(0, "early");
  const queued = a.activate(0, "queued");
  expect(await b.execute(0, { kind: "text" })).toBe("ok");
  expect(started).toBe(1);
  session.cancelEffects?.();
  const stale = a.activate(0, "stale");
  const control = a.setControl(1, false);
  held.resolve();
  for (const call of [early, queued])
    await expect(call).rejects.toMatchObject({ dispatched: false, code: "cancelled" });
  await expect(stale).rejects.toMatchObject({ dispatched: false, code: "stale_snapshot" });
  await control;
  expect(hits).toBe(0);
  expect(await a.activate(1, "current")).toBeNull();
  expect(hits).toBe(1);
  await session.close();
  await endpoint.close();
  expect(closed).toBe(1);
});

for (const reason of ["cancel", "generation"]) {
  test(`a refused activation consumes only its page's inspected target on ${reason}`, async () => {
    const { session, endpoint } = await pipe(() => ({
      async openPage(_, effect) {
        let retained = true;
        return {
          discardClick() {
            retained = false;
          },
          async activate() {
            if (!retained) throw new Refusal("stale", "Observe again");
            effect?.();
            return null;
          },
        } as unknown as PageDriver;
      },
      async close() {},
      async stopDiagnostics() {},
    }));
    try {
      const a = await session.openPage(() => {});
      const b = await session.openPage(() => {});
      const attempt = a.activate(reason === "cancel" ? 0 : 1, "keep");
      if (reason === "cancel") session.cancelEffects?.();
      await expect(attempt).rejects.toMatchObject({
        code: reason === "cancel" ? "cancelled" : "stale_snapshot",
        dispatched: false,
      });
      expect(await b.activate(0, "keep")).toBeNull();
      await expect(a.activate(0, "keep")).rejects.toMatchObject({
        code: "stale_snapshot",
        dispatched: false,
      });
    } finally {
      await endpoint.close();
    }
  });
}

const agent = { id: "a" };
let current: AgentSession;
afterEach(async () => current?.close());

async function remote() {
  const held = Promise.withResolvers<void>();
  const both = Promise.withResolvers<void>();
  const first = Promise.withResolvers<void>();
  const effects: number[] = [];
  const reads: number[] = [];
  let pending = 0;
  const { session } = await pipe(() => ({
    async openPage(_, effect) {
      return {
        async setControl() {},
        async execute(generation: number, action: { kind: string; y: number }) {
          if (action.kind === "snapshot") {
            reads.push(generation);
            return { url: "http://localhost", title: "", text: "", elements: [], truncated: false };
          }
          if (++pending === 1) first.resolve();
          else both.resolve();
          await held.promise;
          effect?.();
          effects.push(action.y);
        },
      } as unknown as PageDriver;
    },
    async close() {},
    async stopDiagnostics() {},
  }));
  const s = new AgentSession(
    () => session,
    fail,
    agent,
    new Scheduler(),
    async () => true,
    {},
    mkdtempSync(join(tmpdir(), "pool-remote-")),
    0,
    async () => {},
  );
  current = s;
  const a = await s.open(),
    b = await s.open();
  const scroll = (tabId: string, y: number, signal?: AbortSignal) =>
    s
      .run(agent, { tabId, generation: 0, action: { kind: "scroll", x: 0, y } }, signal)
      .catch((error) => error);
  return {
    s,
    a,
    b,
    scroll,
    first: first.promise,
    both: both.promise,
    release: held.resolve,
    effects,
    reads,
  };
}

test("an ahead generation is refused until its queued ownership update arrives", async () => {
  const { s, a, reads } = await remote();
  const wait = s.run(agent, { tabId: a, generation: 0, action: { kind: "wait", ms: 50 } });
  await Bun.sleep(0);
  let generation = s.transfer(a, "human");
  for (let i = 0; i < 4; i++) generation = s.transfer(a, agent);
  const read = () => s.run(agent, { tabId: a, generation, action: { kind: "snapshot" } });
  await expect(read()).rejects.toMatchObject({ code: "stale_snapshot", dispatched: false });
  expect(reads).toEqual([]);
  await wait;
  await read();
  expect(reads).toEqual([5]);
});

test("aborting a local wait leaves a sibling scroll in flight", async () => {
  const { s, a, b, scroll, first, release, effects } = await remote();
  const cancel = new AbortController();
  const wait = s.run(
    agent,
    { tabId: a, generation: 0, action: { kind: "wait", ms: 50 } },
    cancel.signal,
  );
  const other = scroll(b, 2);
  await first;
  cancel.abort();
  release();
  await wait;
  expect(await other).toBeUndefined();
  expect(effects).toEqual([2]);
});

const cancelled = { code: "cancelled", dispatched: false };
for (const reason of ["abort", "takeover", "close"] as const) {
  for (const sibling of [false, true]) {
    test(`${reason} stops its own scroll${sibling ? (reason === "close" ? " and its sibling" : " without stopping its sibling") : ""}`, async () => {
      const { s, a, b, scroll, first, both, release, effects } = await remote();
      const cancel = new AbortController();
      const own = scroll(a, 1, cancel.signal);
      const other = sibling ? scroll(b, 2) : undefined;
      await (sibling ? both : first);
      const done =
        reason === "abort" ? cancel.abort() : reason === "close" ? s.close() : s.takeover(a);
      release();
      await done;
      expect(await own).toMatchObject(cancelled);
      if (other && reason === "close") expect(await other).toMatchObject(cancelled);
      else expect(await other).toBeUndefined();
      expect(effects).toEqual(sibling && reason !== "close" ? [2] : []);
    });
  }
}
