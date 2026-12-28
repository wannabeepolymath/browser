import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ClickInfo, Runtime } from "../../packages/browser-runtime";
import type { PageDriver, SessionDriver } from "../../packages/browser-runtime/driver";
import { client, until } from "../../tests/client";
import { classifyClick } from "../service/policy";
import { grantableOrigin } from "../service/tasks";
import { driverClient } from "./driver-client";
import { fromDesktop, pipeReader } from "./driver-pipe";

const classify = (url: string, info: ClickInfo) => [
  classifyClick(info),
  grantableOrigin(url, info),
];
const targets = (site: string, source: string) =>
  [
    [`${site}/form`, "next"],
    [`${site}/article`, "findings-link"],
    [`${source}/pipe`, "purchase"],
    [`${source}/pipe`, "cross"],
  ] as const;

// The launcher awaits teardown of the headless engine before starting Electron.
export async function baseline(site: string, source: string) {
  const runtime = await Runtime.launch();
  console.log("Headless PID", runtime.pid);
  try {
    const agent = { id: "comparison" },
      results: ReturnType<typeof classify>[] = [];
    const session = await runtime.session(agent, {
      localOrigins: [site, source],
      classifyClick(url, _, info) {
        results.push(classify(url, info));
        return "submit";
      },
    });
    const c = client(session, await session.open(), agent);
    for (const [url, id] of targets(site, source)) {
      await c.goto(url);
      await assert.rejects(c.click((await c.observe())(id)), { code: "approval_required" });
      assert(session.pending);
      session.reject(session.pending, false);
    }
    assert.deepEqual(results.slice(-2), [
      ["purchase", source],
      ["browse", null],
    ]);
    return { pid: runtime.pid, results: JSON.stringify(results) };
  } finally {
    await runtime.close();
  }
}

async function exercise(page: PageDriver, site: string, source: string, dir: string) {
  const go = (url: string) => page.execute(0, { kind: "goto", url });
  async function ref(id: string) {
    const view = await page.execute(0, { kind: "snapshot" });
    assert(view && typeof view === "object" && "elements" in view);
    const target = view.elements.find((e) => e.testId === id);
    assert(target, id);
    return target.ref;
  }
  const results = [];
  for (const [url, id] of targets(site, source)) {
    await go(url);
    const facts = await page.inspectClick(0, await ref(id));
    assert.equal(facts.testId, null);
    assert.equal(facts.url, new URL(url).origin);
    results.push(classify(facts.url, facts));
  }
  assert.equal(JSON.stringify(results), process.env.BROWZER_BASELINE);
  await assert.rejects(page.execute(0, { kind: "text" }), {
    code: "action_failed",
    dispatched: false,
  });
  assert.match(String(await page.execute(0, { kind: "text" })), /Buy/);
  assert(Buffer.isBuffer(await page.execute(0, { kind: "screenshot", width: 150 })));
  await assert.rejects(page.execute(1, { kind: "goto", url: `${source}/review/stale` }), {
    code: "stale_snapshot",
    dispatched: false,
  });

  async function interrupt(ref: string, n: number) {
    const { details, destination, method } = await page.inspectClick(0, ref);
    const expected = n === 1 ? undefined : { details, destination, method };
    const ctrl = new AbortController();
    const result = page
      .activate(0, ref, expected, undefined, { signal: ctrl.signal, check() {}, defer() {} })
      .catch((e) => e);
    for (let i = 0; i < 500 && !existsSync(join(dir, `point${n}`)); i++) await Bun.sleep(10);
    assert(existsSync(join(dir, `point${n}`)), `missing cancellation point ${n}`);
    ctrl.abort();
    const outcome = await result;
    if (outcome instanceof Error) throw outcome;
    return outcome;
  }
  const area = await ref("area");
  await assert.rejects(interrupt(area, 1), { code: "cancelled", dispatched: false });
  await page.inspectClick(0, area);
  assert.equal(await page.activate(0, area), null);
  await go(`${source}/pipe`);
  const link = await ref("link");
  await assert.rejects(interrupt(link, 3), { code: "cancelled", dispatched: false });
  assert.equal(await interrupt(link, 4), null);
  await page.setControl(1, false);
  assert(await page.execute(1, { kind: "snapshot" }));
}

async function diagnostics(session: SessionDriver, page: PageDriver, source: string, dir: string) {
  const url = `${source}/diagnostics`;
  const visit = { kind: "goto", url: `${url}?token=private` } as const;
  await page.execute(1, visit);
  const agent = await page.diagnostics();
  assert(agent);
  assert(agent.console.some((line) => line.text === `ready ${url}`));
  assert(agent.network.some((r) => r.url === url && r.status === 200));
  assert(!JSON.stringify(agent).includes("private"));

  await page.setControl(2, true);
  await page.humanInput(2, { kind: "move", x: 50, y: 60 });
  assert.equal(await page.diagnostics(), undefined);
  await page.setControl(3, false);
  const view = await page.execute(3, { kind: "snapshot" });
  assert(view && typeof view === "object" && "title" in view && view.title === "moved");
  assert.deepEqual((await page.diagnostics())?.console, agent.console);

  const sibling = await session.openPage(() => {});
  await sibling.execute(0, visit);
  await page.setControl(4, true);
  assert((await sibling.diagnostics())?.console.length);
  const edit = page.humanInput(4, { kind: "text", text: "private" });
  await until(() => existsSync(join(dir, "editing")));
  assert.equal(await sibling.diagnostics(), undefined);
  await sibling.close(); // Releases the held Input.insertText.
  await edit;
  await page.setControl(5, false);
  assert.equal(await page.diagnostics(), undefined);
  const later = await session.openPage(() => {});
  assert.equal(await later.diagnostics(), undefined);
  await page.close();
}

async function check() {
  const { BROWZER_FIXTURE: site, BROWZER_SOURCE: source, BROWZER_SMOKE_DIR: dir } = process.env;
  const mode = process.argv[2];
  assert(site && source && dir && mode);
  const proxy = driverClient(process.stdout);
  const lost = () => proxy.close();
  const token = Promise.withResolvers<string>();
  process.stdin.on("data", pipeReader(fromDesktop, token.resolve, proxy.receive, lost));
  process.stdin.once("end", lost).once("error", lost).once("close", lost);
  process.stdout.once("error", lost);
  assert.equal(await token.promise, "test");
  process.stdout.write("ready\n");
  let losses = 0,
    closed = 0;
  const session = await proxy.session([site, source], () => losses++);
  const page = await session.openPage((event) => {
    if (event.type === "closed") closed++;
  });
  if (mode === "normal") {
    await exercise(page, site, source, dir);
    await diagnostics(session, page, source, dir);
    await session.close();
    assert.equal(losses, 0);
  } else {
    const effect = page.execute(0, { kind: "goto", url: `${site}/slow/api/never` });
    const read = page.execute(0, { kind: "text" });
    await Promise.all([
      assert.rejects(effect, { code: "outcome_unknown" }),
      assert.rejects(read, { code: "engine_unavailable" }),
    ]);
    assert.equal(losses, 1);
    assert(!proxy.available);
    await assert.rejects(
      proxy.session([], () => {}),
      { code: "engine_unavailable" },
    );
  }
  assert.equal(closed, 1);
  writeFileSync(join(dir, `${mode}.passed`), String(process.pid));
}

if (import.meta.main)
  check().then(
    () => process.exit(0),
    (error) => {
      console.error(error);
      process.exit(1);
    },
  );
