import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { startService } from "../apps/service";
import { type Client, connect, openSession, type Page, runParallel } from "../packages/sdk";
import { until } from "./client";
import { startFixtureServer } from "./fixtures/server";

let dir: string;
let socketPath: string;
let service: Awaited<ReturnType<typeof startService>>;
let site: Awaited<ReturnType<typeof startFixtureServer>>;
let agent: Client;
let owner: Client;

beforeAll(async () => {
  dir = mkdtempSync("/tmp/browzer-sdk-");
  socketPath = `${dir}/service.sock`;
  const controlToken = crypto.randomUUID();
  site = await startFixtureServer();
  service = await startService({ socketPath, controlToken, downloads: dir });
  agent = await connect({ name: "page", socketPath });
  owner = await connect({ name: "owner", socketPath, controlToken });
});

afterEach(async () => {
  await owner.stop_all();
});

afterAll(async () => {
  await Promise.all([agent?.close(), owner?.close()]);
  await service?.close();
  await site?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test("register through snapshot refs and one owner-approved submit", async () => {
  const session = await openSession(agent, {
    objective: "Register for a workshop",
    localOrigins: [site.url],
    waitForApproval: true,
  });
  const page = await session.newPage();
  await page.goto(`${site.url}/form`);
  await page.snapshot();
  await page.fill(page.find({ role: "textbox", name: "Full name" }), "Ada");
  await page.fill(page.find({ role: "textbox", name: "Email" }), "ada@example.org");
  await page.click(page.find({ role: "button", name: "Next" }));
  await page.snapshot();
  await page.select(page.find({ role: "combobox" }), "birds");
  await page.click(page.find({ name: "Review" }));
  await page.snapshot();
  expect(await page.text()).toContain("Bird count");
  const ref = page.find({ role: "button", text: "Submit registration" });
  await Promise.all([
    page.submit(ref),
    until(async () => {
      const [approval] = await owner.approvals_list();
      if (!approval) return false;
      expect(approval.review.request).toMatchObject({ action: { kind: "submit", ref } });
      await owner.approval_decide({ approvalId: approval.id, decision: "approve_once" });
      return true;
    }),
  ]);
  expect(await page.wait({ text: "Registration confirmed" })).toEqual({ met: true });
  await session.complete("Registered");
  expect(await owner.session_list()).toEqual([]);
}, 30000);

test("six article readers in groups of three leave no sessions", async () => {
  const tasks = Array.from({ length: 6 }, (_, i) => ({
    objective: `Read report ${i}`,
    localOrigins: [site.url],
    async run(page: Page) {
      await page.goto(`${site.url}/article`);
      return (await page.text()).includes("Where the terns went at low tide") ? i : -1;
    },
  }));
  const result = await runParallel({ name: "readers", socketPath }, tasks, { limit: 3 });
  expect(result).toEqual(tasks.map((_, value) => ({ status: "done", value })));
  expect(await owner.session_list()).toEqual([]);
}, 30000);
