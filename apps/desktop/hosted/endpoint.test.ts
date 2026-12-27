import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import type { PageDriver } from "../../../packages/browser-runtime/driver";
import { driverClient } from "../driver-client";
import { fromDesktop, fromService, pipeReader } from "../driver-pipe";
import { driverEndpoint } from "./endpoint";

test("parallel pages serialize locally and cancellation and control overtake queued input", async () => {
  const requests = new PassThrough(),
    replies = new PassThrough();
  const client = driverClient(requests);
  const held = Promise.withResolvers<void>();
  let hits = 0,
    started = 0,
    closed = 0;
  const fail = () => {
    throw Error("broken pipe");
  };
  const endpoint = driverEndpoint(replies, fail, () => ({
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
  const session = await client.session([], fail);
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
