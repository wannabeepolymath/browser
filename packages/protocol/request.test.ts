import { expect, test } from "bun:test";
import { actionRequest } from ".";

test("clients can request bounded browser actions, only the host supplies authority", () => {
  const parse = (action: unknown) =>
    actionRequest.safeParse({ tabId: "tab", generation: 0, action }).success;
  for (const action of [
    { kind: "goto", url: "https://store.example/orders" },
    { kind: "click", ref: "r3" },
    { kind: "screenshot", width: 640, height: 480 },
    { kind: "wait", ms: 200 },
  ])
    expect(parse(action)).toBe(true);
  for (const action of [
    { kind: "goto", url: "file:///etc/hosts" },
    { kind: "click", ref: "r3", approved: true },
    { kind: "fill", value: "missing target" },
    { kind: "wait", ms: -1 },
    { kind: "screenshot", width: 50000 },
    { kind: "evaluate" },
  ])
    expect(parse(action)).toBe(false);
});
