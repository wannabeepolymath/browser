import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewText } from "../apps/desktop/agent-model";
import { startService } from "../apps/service";
import { classifyClick } from "../apps/service/policy";
import { type AgentSession, Runtime } from "../packages/browser-runtime";
import type { Action, Observation } from "../packages/protocol";
import { type Client, connect } from "../packages/sdk";
import { openStore } from "../packages/storage";
import { client } from "./client";

const send = '<button type="button" data-testid="go">Send</button>';
const shadow = (html: string) => `<div><template shadowrootmode="open">${html}</template></div>`;
const amount = '<input name="amount" value="50">';
const order = (
  code: string,
) => `<form method="post" action="/order?code=${code}" onsubmit="return false">
  <input type="password" value="sample-493"><input type="password" value="sample-825">
  <button data-testid="go">Confirm</button></form>`;
const serve = (html: string) =>
  Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(html, { headers: { "Content-Type": "text/html" } }),
  });

describe("headless approval", () => {
  let runtime: Runtime, session: AgentSession, site: ReturnType<typeof serve>;
  beforeAll(async () => {
    runtime = await Runtime.launch();
  });
  afterEach(async () => {
    await session?.close();
    await site?.stop(true);
  });
  afterAll(async () => {
    await runtime?.close();
  });

  async function visit(html: string) {
    site = serve(html);
    const agent = { id: "sender" };
    session = await runtime.session(agent, {
      localOrigins: [site.url.origin],
      classifyClick: (_url, _id, info) => classifyClick(info),
    });
    const id = await session.open();
    const c = client(session, id, agent);
    // biome-ignore lint/complexity/useLiteralKeys: observe actual page input independently of the driver
    const [page] = session["context"].pages();
    assert(page);
    await page.addInitScript(() => {
      for (const type of ["pointerdown", "pointerup", "click"])
        window.addEventListener(
          type,
          (event) => {
            const target = event.composedPath()[0] as Element;
            const input = JSON.parse(sessionStorage.input ?? "[]");
            input.push(`${type}:${target.getAttribute("data-testid") ?? target.localName}`);
            sessionStorage.input = JSON.stringify(input);
          },
          true,
        );
    });
    await c.goto(site.url.origin);
    page.setDefaultTimeout(3000);
    const ref = (await c.observe())("go");
    const click = () => c.click(ref);
    const input = () => page.evaluate(() => JSON.parse(sessionStorage.input ?? "[]") as string[]);
    async function approve() {
      const result = await click().catch((error) => error);
      expect({ code: result?.code, input: await input() }).toEqual({
        code: "approval_required",
        input: [],
      });
      const review = session.pending;
      assert(review);
      session.approve(review, Date.now() + 15000);
      return reviewText(review.details).text;
    }
    async function activate() {
      await click();
      expect(await input()).toEqual(["pointerdown:go", "pointerup:go", "click:go"]);
    }
    return { page, id, click, input, approve, activate };
  }

  for (const [name, open, close] of [
    ["dialog", "<dialog open>", "</dialog>"],
    ["role=dialog", '<div role="dialog">', "</div>"],
    ["form", "<form>", "</form>"],
  ] as const) {
    test(`shadow button rechecks visible ${name} terms`, async () => {
      const { page, approve, activate } = await visit(
        `${open}<p>Transfer to Alice</p>${amount}${shadow(send)}${close}`,
      );
      const initial = await approve();
      await page.locator("p").evaluate((p) => {
        p.textContent = "Transfer to Bob";
      });
      const next = await approve();
      expect(initial).toContain("Transfer to Alice");
      expect(next).toContain("Transfer to Bob");
      await activate();
    });

    test(`${name} rechecks an editable field inside a shadow root`, async () => {
      const { page, approve, activate } = await visit(`${open}${shadow(amount)}${send}${close}`);
      const initial = await approve();
      await page.locator("input").fill("5000");
      const next = await approve();
      expect(initial).toContain("amount: 50");
      expect(next).toContain("amount: 5000");
      await activate();
    });
  }

  test("shadow button rechecks its light DOM dialog field", async () => {
    const { page, approve, activate } = await visit(
      `<dialog open>${amount}${shadow(send)}</dialog>`,
    );
    expect(await approve()).toContain("amount: 50");
    await page.locator("input").fill("5000");
    expect(await approve()).toContain("amount: 5000");
    await activate();
  });

  test("shadow button ignores edits outside its dialog", async () => {
    const { page, approve, activate } = await visit(
      `<input name="search"><dialog open>${amount}${shadow(send)}</dialog>`,
    );
    await approve();
    await page.locator('[name="search"]').fill("weather");
    await activate();
  });

  test("unchanged shadow field and dialog terms permit one approved click", async () => {
    const { approve, activate } = await visit(
      `<dialog open>Transfer to Alice${shadow(amount)}${send}</dialog>`,
    );
    expect(await approve()).toContain("Transfer to Alice");
    await activate();
  });

  test("changing only the private part of a destination requires fresh approval", async () => {
    const { page, approve, activate } = await visit(order("sample-493"));
    await approve();
    await page.locator("form").evaluate((form) => {
      form.setAttribute("action", "/order?code=sample-825");
    });
    await approve();
    await activate();
  });

  test("browsing Preview refuses a rename to Send before pressing", async () => {
    const { click, input, page } = await visit(
      `<button data-testid="go" onpointermove="this.textContent='Send'">Preview</button>`,
    );
    await expect(click()).rejects.toMatchObject({ code: "stale" });
    expect(await page.locator("button").textContent()).toBe("Send");
    expect(await input()).toEqual([]);
  });

  test("unchanged Preview permits one browse click", async () => {
    const { activate } = await visit('<button data-testid="go">Preview</button>');
    await activate();
  });

  test("takeover stops a click waiting for a detached target within 300 ms", async () => {
    const { id, page, click, input } = await visit('<button data-testid="go">Preview</button>');
    await page.locator("button").evaluate((button) => button.remove());
    const pending = click().catch((error) => error);
    await Bun.sleep(50);
    const start = performance.now();
    const transfer = session.takeover(id);
    const result = await pending;
    const elapsed = performance.now() - start;
    const { settled } = await transfer;
    expect(result).toBeInstanceOf(Error);
    expect(await input()).toEqual([]);
    expect(
      elapsed,
      `click ended after ${Math.round(elapsed)} ms, takeover settled=${settled}`,
    ).toBeLessThan(300);
    expect(settled).toBe(true);
  });

  test("takeover settles after a click on a present target", async () => {
    const { id, activate } = await visit('<button data-testid="go">Preview</button>');
    await activate();
    expect((await session.takeover(id)).settled).toBe(true);
  });
});

describe("stored approval", () => {
  let directory: string;
  let service: Awaited<ReturnType<typeof startService>>;
  let owner: Client, caller: Client;
  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), "click-"));
    const socketPath = join(directory, "browzer.sock");
    const controlToken = crypto.randomUUID();
    service = await startService({ socketPath, controlToken });
    owner = await connect({ name: "owner", socketPath, controlToken });
    caller = await connect({ name: "sender", socketPath });
  });
  afterAll(async () => {
    try {
      await caller?.close();
      await owner?.close();
      await service?.close();
    } finally {
      if (directory) rmSync(directory, { recursive: true, force: true });
    }
  });

  for (const code of ["public", "sample-493"]) {
    test(`owner and stored destination ${code === "public" ? "retain public text" : "mask password echoes"}`, async () => {
      const site = serve(order(code));
      try {
        const { origin } = site.url;
        const { id: sessionId } = await caller.session_create({
          localOrigins: [origin],
          engine: "headless",
        });
        const { id: tabId } = await caller.tab_create({ sessionId });
        const run = (action: Action) => caller.action_run({ tabId, generation: 0, action });
        await run({ kind: "goto", url: origin });
        const observation = (await run({ kind: "snapshot" })) as Observation;
        const ref = observation.elements.find((e) => e.testId === "go")?.ref;
        assert(ref);
        await expect(run({ kind: "click", ref })).rejects.toMatchObject({
          code: "approval_required",
        });
        const [shown] = await owner.approvals_list();
        assert(shown);
        const store = openStore(join(directory, "browzer.sqlite"));
        try {
          const stored = store.approvals.get(shown.id);
          assert(stored);
          const destinations = [shown.review.destination, stored.review.destination];
          if (code === "public") {
            const url = `${origin}/order?code=public`;
            expect(destinations).toEqual([url, url]);
          } else {
            expect(destinations.map((url) => url.includes(code))).toEqual([false, false]);
            expect(JSON.stringify([shown, stored])).not.toContain(code);
          }
        } finally {
          store.close();
        }
      } finally {
        await owner.stop_all();
        await site.stop(true);
      }
    });
  }
});
