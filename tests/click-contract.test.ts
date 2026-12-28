import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { type AgentSession, Runtime } from "../packages/browser-runtime";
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
});
