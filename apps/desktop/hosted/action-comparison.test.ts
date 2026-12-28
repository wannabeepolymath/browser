import { test } from "bun:test";
import assert from "node:assert/strict";
import { startFixtureServer } from "../../../tests/fixtures/server";
import { exercise } from "./action-cases";

test("headless action results and effects match the hosted fixtures", async () => {
  const site = await startFixtureServer();
  const { Runtime } = await import("../../../packages/browser-runtime/index");
  const { sendInput } = await import("../../../packages/browser-runtime/input");
  const runtime = await Runtime.launch();

  try {
    let info: unknown;
    const agent = { id: "a" };
    const s = await runtime.session(agent, {
      localOrigins: [site.url],
      classifyClick: (_, __, facts) => {
        info = facts;
        return "browse";
      },
    });
    const tabId = await s.open();
    // biome-ignore lint/complexity/useLiteralKeys: independent browser observations in tests
    const page = s["context"].pages()[0];
    assert(page);
    const run = (action: unknown) => s.run(agent, { tabId, generation: 0, action });
    await exercise(
      site.url,
      () => run({ kind: "snapshot" }) as Promise<import("@browzer/protocol").Observation>,
      async (action) => {
        if (action.kind === "type")
          return sendInput(page, { kind: "text", text: action.text }, () => {});
        if (action.kind === "press") {
          for (const kind of ["keyDown", "keyUp"] as const)
            await sendInput(page, { kind, key: action.key }, () => {});
          return;
        }
        return run(action);
      },
      (code) => page.evaluate(code),
      () => info,
    );
  } finally {
    await runtime.close();
    await site.close();
  }
}, 30000);
