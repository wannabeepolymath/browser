import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewText } from "../apps/desktop/agent-model";
import { startService } from "../apps/service";
import { type AgentSession, Runtime } from "../packages/browser-runtime";
import type { Action, Observation } from "../packages/protocol";
import { type Client, connect } from "../packages/sdk";
import { client } from "./client";

const agent = { id: "owner" };
const target =
  'data-testid="go" onclick="sessionStorage.handled = Number(sessionStorage.handled || 0) + 1"';
const button = `<button type="button" ${target}>Send</button>`;
const cover = '<div id="cover" style="position:fixed;inset:0"></div>';
type Input = { type: string; time: number };

describe("agent clicks", () => {
  let runtime: Runtime;
  let session: AgentSession | undefined;
  let server: ReturnType<typeof Bun.serve>;

  beforeAll(async () => {
    runtime = await Runtime.launch();
  });
  afterEach(async () => {
    await session?.close();
    await server.stop(true);
  });
  afterAll(async () => {
    await runtime?.close();
  });

  async function visit(html: string, mode: "browse" | "granted" | "approved") {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        return new Response(path === "/" ? html : path === "/child" ? button : "Done", {
          headers: { "Content-Type": "text/html" },
        });
      },
    });
    const { origin } = server.url;
    const s = await runtime.session(agent, {
      localOrigins: [origin],
      classifyClick: () => (mode === "approved" ? "send" : mode),
    });
    session = s;
    const id = await s.open();
    const c = client(s, id, agent);
    // biome-ignore lint/complexity/useLiteralKeys: independent browser observations in tests
    const [page] = s["context"].pages();
    if (!page) throw Error("Missing page");
    // Listen before page scripts in every frame. Same-origin session storage survives navigation.
    await page.addInitScript(() => {
      for (const type of ["pointerdown", "pointerup", "click"])
        window.addEventListener(
          type,
          (event) => {
            const events = JSON.parse(sessionStorage.events ?? "[]");
            events.push({ type, time: event.timeStamp });
            sessionStorage.events = JSON.stringify(events);
          },
          true,
        );
    });
    await c.goto(origin);
    const ref = (await c.observe())("go");
    const observed = () =>
      page.evaluate(() => ({
        events: JSON.parse(sessionStorage.events ?? "[]") as Input[],
        handled: Number(sessionStorage.handled ?? 0),
      }));
    if (mode === "approved") {
      await expect(c.click(ref)).rejects.toMatchObject({ code: "approval_required" });
      const review = s.pending;
      if (!review) throw Error("Missing review");
      s.approve(review, Date.now() + 15000);
      expect(await observed()).toEqual({ events: [], handled: 0 });
    }
    const click = (signal?: AbortSignal) =>
      s.run(agent, { tabId: id, generation: 0, action: { kind: "click", ref } }, signal);
    return { s, id, page, click, observed };
  }

  for (const mode of ["browse", "granted", "approved"] as const) {
    for (const [name, html] of Object.entries({
      button,
      "form button": `<form>${button}</form>`,
      submit: `<form method="post" action="/send"><button type="submit" ${target}>Send</button></form>`,
      link: `<a href="/send" ${target}>Send</a>`,
      iframe: '<iframe src="/child"></iframe>',
      shadow: `<div><template shadowrootmode="open">${button}</template></div>`,
    })) {
      test(`${mode} ${name} delivers one press, release and click`, async () => {
        const { click, observed } = await visit(html, mode);
        await click();
        const { events, handled } = await observed();
        expect({ events: events.map((e) => e.type), handled }).toEqual({
          events: ["pointerdown", "pointerup", "click"],
          handled: 1,
        });
      });
    }
  }

  test("a permanently covered button refuses without a press, release or click", async () => {
    const { page, click, observed } = await visit(button + cover, "approved");
    page.setDefaultTimeout(1000);
    await expect(click()).rejects.toBeInstanceOf(Error);
    expect(await observed()).toEqual({ events: [], handled: 0 });
  });

  test("an edited draft requires approval again without a press, release or click", async () => {
    const { page, click, observed } = await visit(
      `<textarea>Hello</textarea>${button}`,
      "approved",
    );
    await page.locator("textarea").fill("Different message");
    await expect(click()).rejects.toMatchObject({ code: "approval_required" });
    expect(await observed()).toEqual({ events: [], handled: 0 });
  });

  for (const interruption of ["takeover", "abort"]) {
    for (const delay of [null, 0, 10, 30, 60, 100, 200]) {
      const when = delay === null ? "initially covered" : `covered after ${delay} ms`;
      test(`${interruption} stops late approved input when ${when}`, async () => {
        const { s, id, page, click, observed } = await visit(
          button + (delay === null ? cover : cover.replace("<div", "<div hidden")),
          "approved",
        );
        const cancel = new AbortController();
        const running = click(cancel.signal).catch((error) => error);
        // Let the page uncover itself even if takeover has to drain the click.
        await page.evaluate(async (delay) => {
          const overlay = document.getElementById("cover");
          if (!overlay) throw Error("Missing overlay");
          if (delay !== null) {
            await new Promise<void>((resolve) => setTimeout(resolve, delay));
            overlay.hidden = false;
          }
          setTimeout(() => overlay.remove(), delay === null ? 20 + 300 : 1000);
          await new Promise<void>((resolve) => setTimeout(resolve, 20));
        }, delay);
        if (interruption === "takeover") await s.takeover(id);
        else cancel.abort();
        const resolved = await page.evaluate(() => performance.now());
        const result = await running;
        await page.locator("#cover").waitFor({ state: "detached" });
        // Observe past the next retry even if the caller already saw a refusal.
        await Bun.sleep(600);
        const { events, handled } = await observed();
        const late = events
          .map(({ type, time }) => ({ type, afterMs: time - resolved }))
          .filter(({ afterMs }) => afterMs > 100);
        expect(late).toEqual([]);
        if (handled) expect(result).toBeUndefined();
        if (result !== undefined || delay === null) {
          expect(result).toBeInstanceOf(Error);
          expect({ events, handled }).toEqual({ events: [], handled: 0 });
        }
        if (delay === null) expect(s.state).toBe("running");
      });
    }
  }
});

describe("transaction approval", () => {
  let directory: string;
  let service: Awaited<ReturnType<typeof startService>>;
  let human: Client, caller: Client;

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), "click-"));
    const socketPath = join(directory, "pool.sock");
    const controlToken = crypto.randomUUID();
    service = await startService({ socketPath, controlToken });
    human = await connect({ name: "owner", socketPath, controlToken });
    caller = await connect({ name: "sender", socketPath });
  });
  afterAll(async () => {
    try {
      await caller?.close();
      await human?.close();
      await service?.close();
    } finally {
      if (directory) rmSync(directory, { recursive: true, force: true });
    }
  });

  for (const [container, open, close] of [
    ["dialog", "<dialog open>", "</dialog>"],
    ["role=dialog", '<div role="dialog">', "</div>"],
    ["form in dialog", "<dialog open><form>", "</form></dialog>"],
  ] as const) {
    for (const terms of ["visible text", "editable fields"]) {
      test(`${container} requires a new approval for changed ${terms}`, async () => {
        const text = terms === "visible text";
        const initial = "Transfer 50 to Alice";
        const replacement = "Transfer 5000 to Bob";
        const content = text
          ? `<span id="terms">${initial}</span>`
          : 'Transfer <input name="amount" value="50"> to <input name="recipient" value="Alice">';
        const change = Promise.withResolvers<void>();
        const changed = Promise.withResolvers<void>();
        let handled = 0;
        // The page changes its own transaction after approval, without a new observation.
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(req) {
            const path = new URL(req.url).pathname;
            if (path === "/change") await change.promise;
            if (path === "/changed") changed.resolve();
            if (path === "/confirmed") handled++;
            if (path !== "/") return new Response("OK");
            return new Response(
              `${open}${content} <button type="button">Confirm</button>${close}
              <script>
                document.querySelector("button").onclick = () => {
                  const xhr = new XMLHttpRequest();
                  xhr.open("POST", "/confirmed", false);
                  xhr.send();
                };
                fetch("/change").then(() => {
                  const terms = document.querySelector("#terms");
                  if (terms) terms.textContent = "${replacement}";
                  else {
                    document.querySelector("[name=amount]").value = "5000";
                    document.querySelector("[name=recipient]").value = "Bob";
                  }
                  fetch("/changed");
                });
              </script>`,
              { headers: { "Content-Type": "text/html" } },
            );
          },
        });
        try {
          const { origin } = server.url;
          const { id: sessionId } = await caller.session_create({ localOrigins: [origin] });
          const { id: tabId } = await caller.tab_create({ sessionId });
          const run = (action: Action) => caller.action_run({ tabId, generation: 0, action });
          await run({ kind: "goto", url: origin });
          const snapshot = (await run({ kind: "snapshot" })) as Observation;
          const ref = snapshot.elements.find((e) => e.label === "Confirm")?.ref;
          if (!ref) throw Error("Missing Confirm");
          const click = () => run({ kind: "click", ref });
          await expect(click()).rejects.toMatchObject({ code: "approval_required" });
          const [original] = await human.approvals_list();
          if (!original) throw Error("Missing approval");
          const approvalId = original.id;
          await human.approval_decide({ approvalId, decision: "approve_once" });
          change.resolve();
          await changed.promise;
          const retry = await click().catch((e) => e);
          const [next] = await human.approvals_list();
          const old = await caller.approval_status({ approvalId });
          expect({
            result: retry?.code,
            handled,
            originalUsable: old.status === "approved" || old.status === "pending",
            ...(text && {
              before: reviewText(original.review.details).text,
              after: next && reviewText(next.review.details).text,
            }),
          }).toEqual({
            result: "approval_required",
            handled: 0,
            originalUsable: false,
            ...(text && {
              before: expect.stringContaining(initial),
              after: expect.stringContaining(replacement),
            }),
          });
          expect(next).toMatchObject({ id: retry.approvalId, status: "pending" });
          expect(next?.id).not.toBe(approvalId);
        } finally {
          change.resolve();
          await human.stop_all();
          await server.stop(true);
        }
      });
    }
  }
});
