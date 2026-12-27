import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { type AgentSession, Runtime } from "../packages/browser-runtime";
import { client, until } from "./client";
import { startFixtureServer } from "./fixtures/server";
import { memoryCheck, Probe } from "./probe";

// biome-ignore lint/complexity/useLiteralKeys: test-only access for fault injection and independent DOM checks
const contextOf = (session: AgentSession) => session["context"];

export async function workload() {
  memoryCheck();
  const probe = new Probe();
  const server = await startFixtureServer();
  try {
    await probe.sample();
    const runtime = await Runtime.launch();
    let sampling = true;
    const monitor = (async () => {
      while (sampling) {
        await probe.sample(runtime.pid);
        await Bun.sleep(90);
      }
    })().catch(async (error) => {
      await runtime.close();
      return error;
    });
    const start = performance.now();
    const agents = Array.from({ length: 5 }, (_, i) => ({ id: `worker-${i}` }));
    try {
      const tasks = await Promise.all(
        agents.map(async (agent) => {
          const session = await runtime.session(agent, {
            localOrigins: [server.url],
            classifyClick: (url, id) =>
              url === `${server.url}/form` && id === "next" ? "browse" : "submit",
          });
          const tabs = await Promise.all(Array.from({ length: 4 }, () => session.open()));
          return { agent, session, tabs };
        }),
      );
      assert.equal(
        tasks.reduce((n, t) => n + t.session.tabs.length, 0),
        20,
      );
      probe.loaded = true;
      let violations = 0;
      const timings = await Promise.all(
        tasks.map(async ({ agent, session, tabs }, index) => {
          await Promise.all(
            tabs.map(async (id, n) => {
              const c = client(session, id, agent);
              const wrong = agents[(index + 1) % agents.length];
              assert(wrong);
              await assert.rejects(client(session, id, wrong).text(), { code: "denied" });
              await c.goto(`${server.url}/form`);
              assert.match(String(await c.text()), /Contact details/);
              const ref = await c.observe();
              const name = `${agent.id}-${n}`;
              await c.fill(ref("name"), name);
              await c.fill(ref("email"), `${name}@example.org`);
              await c.click(ref("next"));
              assert.match(String(await c.text()), /Choose a workshop/);
              const shot = await c.run({ kind: "screenshot", width: 480 });
              assert(Buffer.isBuffer(shot) && shot.length > 100);
            }),
          );
          for (const page of contextOf(session).pages()) {
            const name = await page.getByTestId("name").inputValue();
            if (!name.startsWith(`${agent.id}-`)) violations++;
          }
          return {
            id: agent.id,
            completionMs: Math.round(performance.now() - start),
            queueWaitMs: Math.round(session.queueWaitMs),
          };
        }),
      );
      assert.equal(violations, 0);
      const victim = tasks[0],
        survivor = tasks[1];
      assert(victim && survivor);
      const id = survivor.tabs[0];
      assert(id);
      const { session, agent } = survivor;
      const c = client(session, id, agent);
      await c.goto(`${server.url}/form`);
      const ref = (await c.observe())("name");
      await c.fill(ref, "A");
      const delay = c.run({ kind: "wait", ms: 100 });
      const queued = ["Ad", "Ada"].map((v) => assert.rejects(c.fill(ref, v)));
      session.transfer(id, "human");
      await Promise.allSettled([delay]);
      await Promise.all(queued);
      await assert.rejects(c.fill(ref, "Ada Lovelace"), { code: "stale" });
      const fresh = client(session, id, agent, session.transfer(id, agent));
      await assert.rejects(fresh.fill(ref, "Ada"), { code: "stale" });
      const newRef = (await fresh.observe())("name");
      const names = await Promise.all(
        contextOf(session)
          .pages()
          .map((p) => p.getByTestId("name").inputValue()),
      );
      assert(names.includes("A") && !names.includes("Ada") && !names.includes("Ad"));
      await fresh.fill(newRef, "Handed back");
      await fresh.goto(`${server.url}/media`);
      await Bun.sleep(350);
      probe.loaded = false;

      const context = contextOf(victim.session);
      const target = context.pages()[0];
      assert(target);
      const cdp = await context.newCDPSession(target);
      void cdp.send("Page.crash").catch(() => {});
      await until(() => victim.session.state === "failed");
      await Promise.all(
        tasks.slice(1).map(async (t) => {
          const other = t.tabs[1];
          assert(other);
          assert.match(String(await client(t.session, other, t.agent).text()), /Choose a workshop/);
        }),
      );
      await Promise.all(tasks.map((t) => t.session.close()));
      for (const t of tasks) assert(!existsSync(t.session.directory));
      sampling = false;
      const error = await monitor;
      if (error) throw error;
      await runtime.close();
      await probe.sample();
      const report = { agents: 5, pages: 20, violations, timings, ...probe.results() };
      assert.deepEqual(report.leftovers, []);
      return report;
    } finally {
      sampling = false;
      await monitor;
      await runtime.close();
    }
  } finally {
    await probe.close();
    await server.close();
  }
}

if (import.meta.main) console.log(JSON.stringify(await workload()));
