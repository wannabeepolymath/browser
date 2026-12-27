import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { type AgentSession, Runtime } from "../packages/browser-runtime";
import { Scheduler } from "../packages/core";
import { client, until } from "./client";
import { startFixtureServer } from "./fixtures/server";

const scheduler = new Scheduler({ tasks: 1, pages: 2 });
const agent = { id: "owner" };
let runtime: Runtime, server: Awaited<ReturnType<typeof startFixtureServer>>, s: AgentSession;
beforeAll(async () => {
  server = await startFixtureServer();
  runtime = await Runtime.launch(scheduler);
});
afterEach(async () => {
  await s.close();
});
afterAll(async () => {
  await runtime.close();
  await server.close();
});

async function pair() {
  s = await runtime.session(agent, { localOrigins: [server.url] });
  const id = await s.open(),
    sibling = await s.open();
  const first = client(s, id, agent),
    other = client(s, sibling, agent);
  await first.goto(`${server.url}/form`);
  await other.goto(`${server.url}/popup`);
  // biome-ignore lint/complexity/useLiteralKeys: independent fixture actions
  const [page, popup] = s["context"].pages();
  if (!page || !popup) throw Error("Missing pages");
  const overflow = async () => {
    await popup.getByTestId("open-one").click();
    await until(() => s.state === "paused");
  };
  return { id, sibling, first, other, page, overflow };
}

test("closing during popup overflow preserves an unresolved submit and releases all resources", async () => {
  const { page, first, overflow } = await pair();
  await page.setContent(
    '<form action="/slow/api/never"><button data-testid="submit">Send</button></form>',
  );
  const ref = (await first.observe())("submit");
  await expect(first.click(ref)).rejects.toMatchObject({ code: "approval_required" });
  const review = s.pending;
  if (!review) throw Error("Missing review");
  s.approve(review, Date.now() + 5000);
  const sent = page.waitForRequest("**/slow/api/never*");
  const dispatch = first.click(ref).catch((error) => error);
  await sent;
  await overflow();
  try {
    await s.close();
    await dispatch;
    expect(s.state).toBe("outcome_unknown");
    expect(s.tabs).toHaveLength(0);
    expect(existsSync(s.directory)).toBe(false);
    const slots = [scheduler.tasks, scheduler.pages, scheduler.pages].map((pool) =>
      pool.tryAcquire(),
    );
    for (const release of slots) release?.();
    expect(slots.every(Boolean)).toBe(true);
  } finally {
    // Even a failed shutdown proof must release its stalled fixture request.
    await page.context().close();
    await dispatch;
  }
}, 15000);

test("closing the reviewed tab unblocks siblings, closing an unrelated one preserves review", async () => {
  const { id, sibling, first, other } = await pair();
  const next = (await first.observe())("next");
  await expect(first.click(next)).rejects.toMatchObject({ code: "approval_required" });
  const review = s.pending;
  if (!review) throw Error("Missing review");
  await s.closeTab(sibling);
  expect(s.pending).toEqual(review);
  await expect(first.text()).rejects.toThrow("waiting_approval");
  s.reject(review);
  const replacement = await s.open();
  const reader = client(s, replacement, agent);
  await reader.goto(`${server.url}/article`);
  await expect(first.click((await first.observe())("next"))).rejects.toMatchObject({
    code: "approval_required",
  });
  await s.closeTab(id);
  expect(s.pending).toBeUndefined();
  expect(await reader.text()).toContain("terns");
  await expect(other.text()).rejects.toThrow("No such tab");
});

test("overflow pauses at capacity and permits an explicit resume only after capacity returns", async () => {
  const { id, other, overflow } = await pair();
  await overflow();
  await expect(other.text()).rejects.toThrow("paused");
  expect(() => s.resume()).toThrow("capacity");
  expect(s.state).toBe("paused");
  await s.closeTab(id);
  s.resume();
  expect(await other.text()).toContain("Open one window");
});

test("repeat takeover keeps an active click in its period and drops input behind the transfer", async () => {
  const { id, page } = await pair();
  const { generation } = await s.takeover(id);
  const name = page.getByTestId("name");
  const box = await name.boundingBox();
  if (!box) throw Error("Missing name field");
  const point = { x: box.x + 5, y: box.y + 5 };
  const moved = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const move = page.mouse.move.bind(page.mouse);
  let whenPressed: number | undefined;
  page.mouse.move = async (...args) => {
    await move(...args);
    moved.resolve();
    await resume.promise;
    whenPressed = s.tabs.find((t) => t.id === id)?.ownership.generation;
  };
  const down = s.humanInput(id, { kind: "down", ...point }, generation);
  await moved.promise;
  const type = () => s.humanInput(id, { kind: "text", text: "late" }, generation).catch((e) => e);
  const earlier = type();
  const repeat = s.takeover(id);
  const queued = type();
  resume.resolve();
  await down;
  const next = await repeat;
  expect(next).toEqual({ generation: generation + 1, settled: true });
  expect(whenPressed).toBe(generation);
  expect(await earlier).toMatchObject({ code: "stale" });
  expect(await queued).toMatchObject({ code: "stale" });
  await s.humanInput(id, { kind: "up", ...point }, next.generation);
  await s.humanInput(id, { kind: "text", text: "Current" }, next.generation);
  expect(await name.inputValue()).toBe("Current");
});
