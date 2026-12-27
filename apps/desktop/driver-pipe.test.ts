import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { text } from "node:stream/consumers";
import { maxRequestBytes, maxResponseBytes } from "@pool/protocol";
import { fromDesktop, fromService, pipeReader, pipeWriter } from "./driver-pipe";

const call = {
  v: 1,
  id: "c",
  sessionId: "s",
  pageId: "p",
  generation: 3,
  op: "activate",
  ref: "r",
  expected: { details: "José", destination: "https://example.test/", method: "POST" },
} as const;
const ack = { v: 1, op: "ack", subscriptionId: "stream" } as const;
const frame = {
  v: 1,
  event: "frame",
  sequence: 1,
  frame: {
    tabId: "p",
    subscriptionId: "stream",
    timestamp: 1,
    viewportWidth: 320,
    viewportHeight: 180,
    base64: "YWJj",
  },
} as const;

test("split handshake, split UTF-8 and coalesced messages in both directions", () => {
  const received: unknown[] = [];
  const save = (value: unknown) => received.push(value);
  const fail = () => {
    throw Error("unexpected close");
  };
  const read = pipeReader(fromService, save, save, fail);
  const bytes = Buffer.from(`ready\n${JSON.stringify(call)}\n${JSON.stringify(ack)}\n`);
  const split = bytes.indexOf("é") + 1;
  read(bytes.subarray(0, 2));
  read(bytes.subarray(2, split));
  read(bytes.subarray(split));
  const replies = pipeReader(fromDesktop, save, save, fail);
  replies(Buffer.from(`token\n${JSON.stringify(frame)}\n`));
  expect(received).toEqual(["ready", call, ack, "token", frame]);
});

test("bad or oversized input ends the channel once, discarding trailing messages", () => {
  const { ref, expected, ...base } = call;
  const execute = { ...base, op: "execute", action: { kind: "hover", ref } };
  expect(fromService.schema.safeParse(execute).success).toBe(true);
  for (const bad of [
    "bad json\n",
    `${JSON.stringify(frame)}\n`,
    "a".repeat(maxRequestBytes + 1),
    ...[
      { ...call, expected: undefined },
      { ...call, script: "private" },
      { ...execute, action: { kind: "click", ref } },
    ].map((x) => `${JSON.stringify(x)}\n`),
  ]) {
    const events: string[] = [];
    const read = pipeReader(
      fromService,
      () => {},
      () => events.push("unexpected"),
      () => events.push("closed"),
    );
    read(Buffer.from(`ready\n${bad}`));
    read(Buffer.from(`${JSON.stringify(call)}\n`));
    expect(events).toEqual(["closed"]);
  }
});

test("one frame per stream until ack, oversized previews drop and screenshots fail", async () => {
  const stream = new PassThrough();
  const writer = pipeWriter(fromDesktop, stream);
  const huge = "a".repeat(maxResponseBytes);
  expect(await writer.send({ ...frame, frame: { ...frame.frame, base64: huge } })).toBe(false);
  await expect(writer.send({ v: 1, id: "c", result: { base64: huge } })).rejects.toThrow();
  expect(await writer.send(frame)).toBe(true);
  expect(await writer.send(frame)).toBe(false);
  writer.ack("other");
  expect(await writer.send(frame)).toBe(false);
  writer.ack("stream");
  expect(await writer.send(frame)).toBe(true);
  const screenshot = { v: 1, id: "c", result: { base64: "YWJj" } } as const;
  expect(await writer.send(screenshot)).toBe(true);
  stream.end();
  const messages = await text(stream);
  expect(
    messages
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toEqual([frame, frame, screenshot]);
  stream.destroy();
});

test("bounded writes resume on drain without losing cancellation", async () => {
  const stream = new PassThrough({ highWaterMark: 1 });
  const writer = pipeWriter(fromService, stream);
  const sending = writer.send(call);
  expect(stream.writableNeedDrain).toBe(true);
  const cancel = { v: 1, op: "cancel", id: "c" } as const;
  const cancelling = writer.send(cancel);
  const messages: unknown[] = [];
  stream.on("data", (data) => messages.push(JSON.parse(data.toString())));
  expect(await Promise.all([sending, cancelling])).toEqual([true, true]);
  expect(messages).toEqual([call, cancel]);
  stream.destroy();
});
