import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { actionResult, failure } from "../../apps/mcp/result";
import { sharp } from "../../apps/mcp/test-client";
import { actionRequest, errorCode, rpcError } from "../../packages/protocol";
import { BrowzerError } from "../../packages/sdk";

test("RPC errors accept service refusals and MCP advice within the message limit", () => {
  const hosted = {
    code: "permission_denied",
    message: "Download export requires a headless session.",
  } as const;
  expect(rpcError.parse(hosted)).toEqual(hosted);
  for (const code of errorCode.options) {
    const extra = code === "approval_required" ? { approvalId: "review" } : {};
    const reply = failure(code, extra).structuredContent;
    expect(reply).toEqual(rpcError.parse(reply));
  }
  const valid = (message: string) => rpcError.safeParse({ ...hosted, message }).success;
  expect(valid("")).toBeFalse();
  expect(valid("x")).toBeTrue();
  expect(valid("x".repeat(512))).toBeTrue();
  expect(valid("x".repeat(513))).toBeFalse();
});

test("startup busy without a capacity detail keeps generic advice", () => {
  const error = new BrowzerError("busy");
  expect(failure(error.code, {}, error.capacity).structuredContent).toEqual({
    code: "busy",
    message: "Check service status and available capacity before retrying.",
  });
});

test("text and table accept non-negative integer offsets", () => {
  const valid = (action: object) =>
    actionRequest.safeParse({ tabId: "tab", generation: 0, action }).success;
  for (const kind of ["text", "table"]) {
    for (const offset of [0, 16000]) expect(valid({ kind, ref: "r1", offset })).toBeTrue();
    for (const offset of [-1, 0.5, "1"]) expect(valid({ kind, offset })).toBeFalse();
  }
  expect(valid({ kind: "snapshot", offset: 0 })).toBeFalse();
  expect(valid({ kind: "snapshot", ref: "r1" })).toBeTrue();
});

test("table continuation counts rows", async () => {
  const more = { truncated: true, nextOffset: 2 };
  const result = { columns: [], rows: [["A"]], total: 3, offset: 1, ...more };
  expect((await actionResult(result)).structuredContent).toEqual({ result, ...more });
});

test("text and snapshots retain usable data and flag truncation", async () => {
  const text = "x".repeat(16000);
  expect((await actionResult(text)).structuredContent).toEqual({ result: text, truncated: false });
  expect((await actionResult(`${text}!`)).structuredContent).toEqual({
    result: text,
    truncated: true,
    nextOffset: 16000,
  });
  const prefix = text.slice(1);
  expect((await actionResult(`${prefix}🌿`, 16000)).structuredContent).toEqual({
    result: prefix,
    truncated: true,
    nextOffset: 31999,
  });
  const el = { ref: "r1", label: "Example", tag: "p", testId: null };
  const page = {
    id: "sample",
    url: "https://example.com",
    title: "Example",
    text: "Example",
    truncated: false,
    elements: [el],
  };
  expect((await actionResult(page)).structuredContent).toEqual({ result: page, truncated: false });
  const big = await actionResult({ ...page, elements: [el, { ...el, label: text }] });
  for (const cut of [big, await actionResult({ ...page, truncated: true })]) {
    expect(cut.structuredContent).toEqual({
      result: { ...page, truncated: true },
      truncated: true,
      notice: expect.stringMatching(/snapshot.*narrower ref/i),
    });
  }
  expect(JSON.stringify(big.content)).not.toContain(text);
  for (const [key, size] of [
    ["url", 1024],
    ["title", 512],
    ["text", 6000],
  ] as const) {
    const view = { ...page, [key]: text.slice(0, size) };
    expect((await actionResult(view)).structuredContent).toEqual({
      result: view,
      truncated: false,
    });
    expect((await actionResult({ ...view, [key]: text })).structuredContent).toMatchObject({
      result: { ...view, truncated: true },
      truncated: true,
      notice: expect.any(String),
    });
  }
});

test("large screenshots reduce detail to stay below the image and envelope budgets", async () => {
  const width = 1500;
  const png = await sharp(randomBytes(width * width * 3), {
    raw: { width, height: width, channels: 3 },
  })
    .png()
    .toBuffer();
  const shot = await actionResult({ base64: png.toString("base64") });
  const image = shot.content[0];
  if (image?.type !== "image") throw new Error("Missing image");
  expect(Buffer.from(image.data, "base64").length).toBeLessThanOrEqual(1024 * 1024);
  expect(Buffer.byteLength(JSON.stringify(shot))).toBeLessThan(2 * 1024 * 1024);
  expect(shot.structuredContent).toMatchObject({ result: { reduced: true } });
});

test("embedded observations use exactly the standalone snapshot budget and notices", async () => {
  const text = "long".repeat(5000);
  const el = { ref: "r1", tag: "button", label: "Continue", testId: null };
  const page = {
    id: "sample",
    url: "http://127.0.0.1:8000",
    title: "Order",
    text: "Continue",
    elements: [el],
    truncated: false,
  };
  for (const observation of [
    page,
    { ...page, truncated: true },
    { ...page, url: text, title: text, text, elements: [el, { ...el, ref: "r2", label: text }] },
  ]) {
    const direct = (await actionResult(observation)).structuredContent;
    if (!direct || typeof direct !== "object" || !("result" in direct))
      throw Error("Missing direct result");
    const { result, ...metadata } = direct;
    const embedded = await actionResult({ actionResult: null, observation });
    const expected = { result: { actionResult: null, observation: result }, ...metadata };
    expect(embedded.structuredContent).toEqual(expected);
    expect(embedded.content).toEqual([{ type: "text", text: JSON.stringify(expected) }]);
    expect(JSON.stringify(embedded)).not.toContain(text);
  }
  const failure = { actionResult: null, observation: null, observationError: "timeout" } as const;
  const embedded = await actionResult(failure);
  expect(embedded.structuredContent).toEqual({ result: failure });
  expect(embedded.isError).toBeFalsy();
});
