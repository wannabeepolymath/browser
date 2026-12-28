import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { actionResult, failure } from "../../apps/mcp/result";
import { sharp } from "../../apps/mcp/test-client";
import { errorCode, rpcError } from "../../packages/protocol";
import { PoolError } from "../../packages/sdk";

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
  const error = new PoolError("busy");
  expect(failure(error.code, {}, error.capacity).structuredContent).toEqual({
    code: "busy",
    message: "Check service status and available capacity before retrying.",
  });
});

test("text and snapshots retain usable data and flag truncation", async () => {
  const text = "x".repeat(16000);
  expect((await actionResult(text)).structuredContent).toEqual({ result: text, truncated: false });
  expect((await actionResult(`${text}!`)).structuredContent).toEqual({
    result: text,
    truncated: true,
  });
  const el = { ref: "r1", label: "Example", tag: "p", testId: null };
  const page = {
    url: "https://example.com",
    title: "Example",
    text: "Example",
    truncated: false,
    elements: [el],
  };
  expect((await actionResult(page)).structuredContent).toEqual({ result: page, truncated: false });
  const big = await actionResult({ ...page, elements: [el, { ...el, label: text }] });
  expect(big.structuredContent).toEqual({ result: page, truncated: true });
  expect(JSON.stringify(big.content)).not.toContain(text);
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
