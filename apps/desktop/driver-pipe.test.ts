import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { text } from "node:stream/consumers";
import { maxDownloads, maxRequestBytes, maxResponseBytes } from "@browzer/protocol";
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

test("diagnostics replies admit only bounded logs with sanitized network URLs", () => {
  const accepts = (result: object, dispatched = false) =>
    fromDesktop.schema.safeParse({ v: 1, id: "c", dispatched, result }).success;
  const text = "x".repeat(1024);
  const url = "http://127.0.0.1:9000/".padEnd(2048, "a");
  const line = { type: "log", text };
  const entry = { url, method: "GET", status: null, durationMs: 5, failure: text };
  const log = { console: [line], errors: [text], network: [entry] };
  expect(accepts(log)).toBe(true);
  expect(accepts(log, true)).toBe(false);
  for (const [key, rows] of Object.entries(log)) {
    expect(accepts({ ...log, [key]: Array(100).fill(rows[0]) })).toBe(true);
    expect(accepts({ ...log, [key]: Array(101).fill(rows[0]) })).toBe(false);
  }
  const item = {
    state: "completed",
    name: "report.csv",
    bytes: 42,
    downloadId: crypto.randomUUID(),
  };
  expect(accepts({ ...log, downloads: Array(maxDownloads).fill(item) })).toBe(true);
  expect(accepts({ ...log, downloads: Array(maxDownloads + 1).fill(item) })).toBe(false);
  expect(accepts({ ...log, downloads: [{ ...item, path: "/private" }] })).toBe(false);
  expect(accepts({ ...log, errors: [`${text}!`] })).toBe(false);
  for (const extra of [{ args: [] }, { text: `${text}!` }])
    expect(accepts({ ...log, console: [{ ...line, ...extra }] })).toBe(false);
  const network = (extra: object) => accepts({ ...log, network: [{ ...entry, ...extra }] });
  const label = "X".repeat(32);
  for (const type of [label, `${label}!`]) {
    expect(accepts({ ...log, console: [{ ...line, type }] })).toBe(type === label);
    expect(network({ method: type })).toBe(type === label);
  }
  expect(network({ url: "data:", status: 200, failure: null })).toBe(true);
  expect(network({ headers: {} })).toBe(false);
  expect(network({ failure: `${text}!` })).toBe(false);
  for (const raw of [
    `${url}x`,
    `${"a".repeat(2048)}:`,
    "data:,private",
    "http://user@127.0.0.1/",
    "http://127.0.0.1/?secret",
    "http://127.0.0.1/#secret",
    "invalid",
  ])
    expect(network({ url: raw })).toBe(false);
});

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
  const drag = { kind: "drag", from: "card", to: "zone" };
  expect(fromService.schema.safeParse({ ...call, ref: drag }).success).toBe(true);
  for (const bad of [
    "bad json\n",
    `${JSON.stringify(frame)}\n`,
    "a".repeat(maxRequestBytes + 1),
    ...[
      { ...call, expected: null },
      { ...call, script: "private" },
      { ...execute, action: { kind: "click", ref } },
      { ...execute, action: { kind: "click", ref, offset: { x: 80, y: 60 } } },
      { ...execute, action: drag },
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

test("the private pipe accepts unreviewed clicks and only supported session options", () => {
  const { expected, ...plain } = call;
  const open = { v: 1, op: "openSession", id: "c", sessionId: "s" };
  const options = { localOrigins: ["http://localhost:5000"] };
  const accepts = (message: unknown) => fromService.schema.safeParse(message).success;
  expect(accepts(plain)).toBe(true);
  const point = { kind: "click", ref: "drawing", offset: { x: 80, y: 60 } };
  for (const op of ["inspectClick", "activate"]) {
    expect(accepts({ ...plain, op, ref: point })).toBe(true);
    const submit =
      op === "inspectClick" ? { submit: true } : { expected: { ...expected, submit: true } };
    expect(accepts({ ...plain, op, ...submit })).toBe(true);
    expect(accepts({ ...plain, op, ...submit, ref: point })).toBe(false);
    expect(accepts({ ...plain, op, ref: { ...point, offset: { x: 80, y: -1 } } })).toBe(false);
  }
  expect(accepts({ ...plain, expected: { ...expected, method: 1 } })).toBe(false);
  expect(accepts({ ...open, options })).toBe(true);
  for (const viewport of [
    { width: 640, height: 480 },
    { width: 4096, height: 1 },
  ])
    expect(accepts({ ...open, options: { ...options, viewport } })).toBe(true);
  for (const extra of [
    { dialogs: "accept" },
    { viewport: { width: 0, height: 480 } },
    { viewport: { width: 640, height: 4097 } },
    { viewport: { width: 640.1, height: 480 } },
    { identity: "me" },
  ])
    expect(accepts({ ...open, options: { ...options, ...extra } })).toBe(false);
  const stop = { ...ack, op: "stopPreview" };
  expect(accepts(stop)).toBe(false);
  expect(accepts({ ...stop, id: "c" })).toBe(true);
  expect(accepts({ ...ack, id: "c" })).toBe(false);
});

test("chooser ownership and loss of a session with no pages are explicit", () => {
  const accepts = (message: unknown) => fromDesktop.schema.safeParse(message).success;
  const chooser = {
    v: 1,
    sequence: 1,
    event: "chooser",
    pageId: "p",
    requestId: "r",
    multiple: false,
    extensions: [".txt"],
  };
  expect(accepts({ ...chooser, generation: 0 })).toBe(true);
  expect(accepts(chooser)).toBe(false);
  const lost = { v: 1, sequence: 2, event: "sessionLost" };
  expect(accepts({ ...lost, sessionId: "s" })).toBe(true);
  expect(accepts({ ...lost, pageId: "p" })).toBe(false);
});

test("a native destination refusal always follows input, changed facts always precede it", () => {
  const accepts = (message: unknown) => fromDesktop.schema.safeParse(message).success;
  const reply = { v: 1, id: "c" };
  const denied = { ...reply, error: "permission_denied" };
  expect(accepts({ ...denied, dispatched: false })).toBe(true);
  expect(accepts(denied)).toBe(false);
  const changed = { ...denied, destinationChanged: true, dispatched: true };
  expect(accepts(changed)).toBe(true);
  expect(accepts({ ...changed, dispatched: false })).toBe(false);
  expect(accepts({ ...changed, error: "cancelled" })).toBe(false);
  expect(accepts({ ...reply, result: null, dispatched: true })).toBe(true);
  expect(accepts({ ...reply, result: null })).toBe(false);
  const facts = {
    ...call.expected,
    name: "…",
    nameConsequence: "submit",
    site: "https://example.test",
    url: "https://example.test",
    testId: null,
    ambiguous: false,
    link: false,
    submits: true,
    implicitWrite: false,
    password: false,
    payment: false,
  };
  const refresh = { ...reply, dispatched: false, result: { changed: facts } };
  expect(accepts(refresh)).toBe(true);
  expect(accepts({ ...refresh, dispatched: true })).toBe(false);
  const inspect = { ...reply, dispatched: false, result: facts };
  expect(accepts(inspect)).toBe(true);
  expect(accepts({ ...inspect, result: { ...facts, nameConsequence: null } })).toBe(true);
  expect(accepts({ ...inspect, result: { ...facts, nameConsequence: "account" } })).toBe(true);
  expect(accepts({ ...inspect, result: { ...facts, url: "about:blank" } })).toBe(true);
  for (const extra of [
    { url: "https://example.test/?private" },
    { testId: "submit" },
    { nameConsequence: "private text" },
    { nameConsequence: undefined },
    { maskedName: "…" },
    { area: true },
  ])
    expect(accepts({ ...inspect, result: { ...facts, ...extra } })).toBe(false);
});

test("one frame per stream until ack, oversized previews drop and screenshots fail", async () => {
  const stream = new PassThrough();
  const writer = pipeWriter(fromDesktop, stream);
  const huge = "a".repeat(maxResponseBytes);
  expect(await writer.send({ ...frame, frame: { ...frame.frame, base64: huge } })).toBe(false);
  await expect(
    writer.send({ v: 1, id: "c", dispatched: false, result: { base64: huge } }),
  ).rejects.toThrow();
  expect(await writer.send(frame)).toBe(true);
  expect(await writer.send(frame)).toBe(false);
  writer.ack("other");
  expect(await writer.send(frame)).toBe(false);
  writer.ack("stream");
  expect(await writer.send(frame)).toBe(true);
  const screenshot = { v: 1, id: "c", dispatched: false, result: { base64: "YWJj" } } as const;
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

test("a paused child cannot exceed the ordinary write budget", async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>process.stdin.resume(),250)"]);
  const exit = once(child, "exit");
  console.log("paused child", child.pid);
  const writer = pipeWriter(fromService, child.stdin);
  const large = { ...call, expected: { ...call.expected, details: "x".repeat(700000) } };
  const result = await Promise.allSettled([writer.send(large), writer.send(large)]);
  child.stdin.end();
  await exit;
  expect(result[0]).toEqual({ status: "fulfilled", value: true });
  expect(result[1]?.status).toBe("rejected");
});

test("only smoke runs can override the service child's approval lifetime", () => {
  const script = `
    import { mock } from "bun:test";
    mock.module("@browzer/service", () => ({
      identitySecrets() {},
      startService({ approvalMs }) {
        console.log(approvalMs ?? "default");
        process.exit(0);
      },
    }));
    await import("./service-child.ts");
  `;
  const smoke = { BROWZER_SMOKE_DIR: tmpdir() };
  const override = { BROWZER_SMOKE_APPROVAL_MS: "60000" };
  for (const [env, expected] of [
    [smoke, "5000"],
    [{ ...smoke, ...override }, "60000"],
    [override, "default"],
  ] as const) {
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: import.meta.dir,
      env,
      stdin: Buffer.from("test-token\n"),
    });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(child.stdout.toString().trim()).toBe(expected);
  }
});

test("service releases its socket and lock on loss of the parent before or after ready", async () => {
  const dir = mkdtempSync(join(tmpdir(), "browzer-pipe-"));
  const socket = join(dir, "s");
  try {
    for (const early of [true, false]) {
      const child = spawn(process.execPath, [join(import.meta.dir, "service-child.ts")], {
        env: { ...process.env, BROWZER_TEST_SERVICE: "1", BROWZER_SOCKET: socket, TMPDIR: dir },
        stdio: ["pipe", "pipe", "inherit"],
      });
      console.log("service child", child.pid, dir);
      const exit = once(child, "exit");
      child.stdin.write("test-token\n");
      if (early) child.stdout.destroy();
      const ready = early ? undefined : await once(child.stdout, "data");
      child.stdin.end();
      const [status] = await exit;
      if (ready) expect(String(ready[0])).toBe("ready\n");
      expect(status).toBe(0);
      expect(existsSync(socket)).toBe(false);
      const db = new Database(join(dir, "service.lock"), { create: false });
      db.run("BEGIN IMMEDIATE");
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("shared pipe messages admit canonical HTTPS origins only", () => {
  const origin = "https://example.org:8443";
  const session = { v: 1, id: "id", sessionId: "s" };
  const options = (options: object) =>
    fromService.schema.safeParse({ ...session, op: "openSession", options }).success;
  expect(options({ shared: true, localOrigins: [] })).toBeTrue();
  for (const extra of [
    { shared: 1 },
    { shared: true, localOrigins: ["http://localhost"] },
    { partition: "persist:regular" },
  ])
    expect(options(extra)).toBeFalse();
  const allow = { ...session, op: "allowOrigin", origin };
  const blocked = { v: 1, sequence: 1, pageId: "p", event: "siteBlocked", origin };
  expect(fromService.schema.safeParse(allow).success).toBeTrue();
  expect(fromDesktop.schema.safeParse(blocked).success).toBeTrue();
  const invalid = [
    undefined,
    "http://example.org",
    "https://EXAMPLE.org",
    "https://a:b@example.org",
    `${origin}/`,
    `${origin}?q=secret`,
    `${origin}#hash`,
    "file:///tmp",
    "null",
    " https://example.org",
  ];
  for (const extra of [...invalid.map((origin) => ({ origin })), { url: "x" }]) {
    expect(fromService.schema.safeParse({ ...allow, ...extra }).success).toBeFalse();
    expect(fromDesktop.schema.safeParse({ ...blocked, ...extra }).success).toBeFalse();
  }
});
