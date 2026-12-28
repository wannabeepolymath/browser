import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { hostedDiagnostics } from "./diagnostics";

async function page(session = hostedDiagnostics()) {
  let human = false;
  const commands: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    async sendCommand(name: string) {
      commands.push(name);
    },
  });
  const wc = Object.assign(new EventEmitter(), { debugger: client, isDestroyed: () => false });
  const logs = await session.watch(wc as unknown as WebContents, () => human);
  const emit = (method: string, data: object, target = "") =>
    client.emit("message", {}, method, data, target);
  const log = (value: string) =>
    emit("Runtime.consoleAPICalled", { type: "log", args: [{ type: "string", value }] });
  const request = (url: string, requestId = "a", timestamp = 1) =>
    emit("Network.requestWillBeSent", {
      requestId,
      timestamp,
      request: { url, method: "POST", headers: { token: "private" }, postData: "private" },
    });
  return {
    commands,
    logs,
    read: () => logs?.read(),
    log,
    emit,
    request,
    control: (value: boolean) => {
      human = value;
    },
  };
}

const url = "https://user:private@shop.test/cart?token=private#private";

test("exception messages retain sanitized lines up to the cap and omit stack frames", async () => {
  const { emit, read } = await page();
  for (const description of [
    `TypeError: failed\n  retry at ${url}\n    at send (private:1:2)\n    at private`,
    "Error: one\r\ntwo\r\n    at private",
    `Error: a\n${"b".repeat(1200)}`,
  ])
    emit("Runtime.exceptionThrown", {
      exceptionDetails: { exception: { subtype: "error", description } },
    });
  expect(read()?.errors).toEqual([
    "failed\n  retry at https://shop.test/cart",
    "one\r\ntwo",
    `a\n${"b".repeat(1022)}`,
  ]);
});

test("diagnostics copy only sanitized messages and matched, completed requests", async () => {
  const { read, emit, request } = await page();
  emit("Runtime.consoleAPICalled", {
    type: "warning",
    args: [
      { type: "string", value: url },
      { type: "number", value: 5 },
      { type: "object", description: "private" },
    ],
  });
  emit("Runtime.exceptionThrown", {
    exceptionDetails: {
      exception: { subtype: "error", description: `Error: failed ${url}\n at private` },
    },
  });
  request(url);
  emit("Network.responseReceived", {
    requestId: "a",
    response: { status: 500, headers: { token: "private" } },
  });
  expect(read()?.network).toEqual([]);
  emit("Network.loadingFinished", { requestId: "a", timestamp: 1.25 });
  request("data:text/plain,private");
  emit("Network.loadingFailed", { requestId: "a", timestamp: 2, errorText: "net::ERR_FAILED" });
  emit("Network.loadingFinished", { requestId: "a", timestamp: 3 });
  const copy = read();
  expect(copy).toEqual({
    console: [{ type: "warning", text: "https://shop.test/cart 5" }],
    errors: ["failed https://shop.test/cart"],
    network: [
      {
        url: "https://shop.test/cart",
        method: "POST",
        status: 500,
        durationMs: 250,
        failure: null,
      },
      { url: "data:", method: "POST", status: null, durationMs: 1000, failure: "net::ERR_FAILED" },
    ],
  });
  copy?.network.pop();
  expect(read()?.network).toHaveLength(2);
});

test("foreign sessions, unmatched events and raw object details stay out of the log", async () => {
  const { read, emit, request } = await page();
  emit("Runtime.exceptionThrown", { exceptionDetails: { text: "Uncaught" } });
  emit("Runtime.consoleAPICalled", {
    type: "log",
    args: [{ type: "object", value: { secret: "private" } }],
  });
  emit("Runtime.exceptionThrown", {
    exceptionDetails: { exception: { type: "object", description: "private" } },
  });
  emit(
    "Runtime.consoleAPICalled",
    { type: "log", args: [{ type: "string", value: "private" }] },
    "child",
  );
  request(url);
  emit("Network.loadingFailed", { requestId: "a", timestamp: 2, errorText: "private" }, "child");
  emit("Network.loadingFinished", { requestId: "missing", timestamp: 2 });
  request("not a URL");
  emit("Network.loadingFinished", { requestId: "a", timestamp: 2 });
  expect(read()).toEqual({ console: [], errors: ["object"], network: [] });
});

test("thrown objects expose only their bounded class, subtype or type", async () => {
  const { read, emit } = await page();
  const object = {
    type: "object",
    description: "private",
    value: { code: 42 },
    preview: { properties: [{ name: "code", value: "42" }] },
  };
  for (const exception of [
    { ...object, className: "Object" },
    { ...object, className: "Array", subtype: "array" },
    { ...object, subtype: "map" },
    { ...object, className: "X".repeat(33) },
    { type: "function", description: "function private() {}" },
    { type: "object", subtype: "null", value: null },
  ])
    emit("Runtime.exceptionThrown", { exceptionDetails: { exception } });
  expect(read()?.errors).toEqual(["Object", "Array", "map", "X".repeat(32), "function", "null"]);
});

test("console collection stops at the message cap including spaces", async () => {
  const { emit, read } = await page();
  const text = "x".repeat(1018);
  const args = [
    { type: "string", value: "order" },
    { type: "string", value: text },
    {
      type: "string",
      get value() {
        throw Error("read beyond cap");
      },
    },
  ];
  emit("Runtime.consoleAPICalled", { type: "info", args });
  expect(read()?.console).toEqual([{ type: "info", text: `order ${text}` }]);
});

test("oversized console arguments are clipped before URL cleanup without exposing credentials", async () => {
  const { log, read } = await page();
  log(`${url} ${"x".repeat(2000)}`);
  log(`open https://${"private".repeat(200)}@shop.test/cart`);
  expect(read()?.console.map((row) => row.text)).toEqual([
    `https://shop.test/cart ${"x".repeat(1024 - url.length - 1)}`,
    "open [url]",
  ]);
});

test("requests are bounded even if the server never finishes them", async () => {
  const { read, request, emit } = await page();
  for (let i = 0; i < 101; i++) request(url, String(i));
  for (const requestId of ["0", "1"]) emit("Network.loadingFinished", { requestId, timestamp: 2 });
  expect(read()?.network).toHaveLength(1);
});

test("redirects reuse one request ID without merging the two responses", async () => {
  const { read, request, emit } = await page();
  request(url);
  emit("Network.requestWillBeSent", {
    requestId: "a",
    timestamp: 2,
    redirectResponse: { status: 303 },
    request: { url: "https://shop.test/checkout?private", method: "GET" },
  });
  emit("Network.responseReceived", { requestId: "a", response: { status: 200 } });
  emit("Network.loadingFinished", { requestId: "a", timestamp: 2.5 });
  expect(read()?.network.map(({ url, status, durationMs }) => [url, status, durationMs])).toEqual([
    ["https://shop.test/cart", 303, 1000],
    ["https://shop.test/checkout", 200, 500],
  ]);
});

test("each list retains the last 100 entries and caps URLs and messages", async () => {
  const { read, log, emit, request } = await page();
  for (let i = 0; i < 101; i++) {
    const text = i + "x".repeat(2200);
    log(text);
    emit("Runtime.exceptionThrown", {
      exceptionDetails: { exception: { subtype: "error", description: text } },
    });
    request("https://shop.test/" + text);
    emit("Network.loadingFinished", { requestId: "a", timestamp: 2 });
  }
  const copy = read();
  if (!copy) throw Error("missing log");
  for (const rows of [copy.console, copy.errors, copy.network]) expect(rows).toHaveLength(100);
  expect(copy.console[0]?.text).toBe("1" + "x".repeat(1023));
  expect(copy.errors[0]).toBe(copy.console[0]?.text);
  expect(copy.network[0]?.url).toBe(("https://shop.test/1" + "x".repeat(2100)).slice(0, 2048));
});

test("a queued handback cannot reopen a newer takeover or complete a pre-takeover request", async () => {
  const { logs, read, emit, log, request } = await page();
  log("agent");
  request(url);
  logs?.pause(3);
  logs?.pause(1);
  logs?.resume(2);
  expect(read()).toBeUndefined();
  emit("Runtime.consoleAPICalled", {
    timestamp: Date.now() + 5,
    type: "log",
    args: [{ type: "string", value: "private" }],
  });
  logs?.resume(4);
  emit("Network.loadingFinished", { requestId: "a", timestamp: 2 });
  expect(read()).toEqual({ console: [{ type: "log", text: "agent" }], errors: [], network: [] });
});

test("handback excludes fractional timestamps in the cutoff millisecond and invalid times", async () => {
  const { logs, emit, read } = await page();
  logs?.pause(1);
  const during = Date.now() + 0.75;
  logs?.resume(2);
  for (const timestamp of [during, Infinity, undefined, Date.now() + 1]) {
    emit("Runtime.exceptionThrown", {
      timestamp,
      exceptionDetails: { exception: { type: "boolean", value: false } },
    });
    emit("Network.requestWillBeSent", {
      requestId: "a",
      timestamp: 1,
      wallTime: timestamp && timestamp / 1000,
      request: { url, method: "GET" },
    });
    emit("Network.loadingFinished", { requestId: "a", timestamp: 2 });
  }
  expect(read()?.errors).toEqual(["false"]);
  expect(read()?.network).toHaveLength(1);
});

test("special primitives match Playwright's console previews and thrown values", async () => {
  const { emit, read } = await page();
  const args = [
    { type: "number", unserializableValue: "-0" },
    { type: "number", unserializableValue: "Infinity" },
    { type: "bigint", unserializableValue: "52n", description: "52n" },
    { type: "symbol", description: "Symbol(probe)" },
  ];
  emit("Runtime.consoleAPICalled", { type: "log", args });
  for (const exception of args)
    emit("Runtime.exceptionThrown", { exceptionDetails: { exception } });
  expect(read()?.console[0]?.text).toBe("0 Infinity undefined Symbol(probe)");
  expect(read()?.errors).toEqual(["-0", "Infinity", "52n", "Symbol(probe)"]);
});

test("pointer-only control hides reads and events until handback", async () => {
  const session = hostedDiagnostics();
  const p = await page(session);
  p.log("before");
  p.request(url, "old");
  p.control(true);
  p.emit("Network.responseReceived", { requestId: "old", response: { status: 201 } });
  expect(p.read()).toBeUndefined();
  p.log("private");
  p.request(url);
  session.before({ kind: "down", x: 1, y: 2 })();
  session.before({ kind: "options", x: 1, y: 2 })();
  session.before(null)();
  p.control(false);
  p.emit("Network.loadingFinished", { requestId: "old", timestamp: 2 });
  p.emit("Network.loadingFinished", { requestId: "a", timestamp: 2 });
  p.log("after");
  expect(p.read()?.console.map((e) => e.text)).toEqual(["before", "after"]);
  expect(p.read()?.network).toEqual([]);
});

test("rejected dispatch leaves the session readable, explicit stop clears it", async () => {
  const session = hostedDiagnostics();
  const p = await page(session);
  const before = session.before({ kind: "text", text: "private" }, () => {
    throw Error("cancelled");
  });
  expect(before).toThrow("cancelled");
  p.log("active");
  expect(p.read()?.console).toHaveLength(1);
  session.stop();
  expect(p.read()).toBeUndefined();
});

for (const input of [
  { kind: "keyDown", key: "Shift" },
  { kind: "keyUp", key: "Shift" },
  { kind: "paste", text: "secret" },
  { kind: "text", text: "secret" },
  { kind: "select", index: 0, x: 1, y: 1, menuId: "menu" },
  ["/tmp/photo.png"],
] as const) {
  test(`${"kind" in input ? input.kind : "file answer"} stops this session before dispatch`, async () => {
    const session = hostedDiagnostics();
    const a = await page(session),
      b = await page(session),
      other = await page();
    b.log("buffered");
    a.control(true);
    const before = session.before(input);
    before(false);
    expect(b.read()?.console).toHaveLength(1);
    before();
    expect(b.read()).toBeUndefined();
    expect(b.commands).toEqual(["Network.enable", "Network.disable"]);
    b.log("private");
    a.control(false);
    expect(a.read()).toBeUndefined();
    const later = await page(session);
    expect(later.read()).toBeUndefined();
    expect(later.commands).toEqual([]);
    other.log("active");
    expect(other.read()?.console).toHaveLength(1);
  });
}
