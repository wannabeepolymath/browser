import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { reviewText } from "../apps/desktop/agent-model";
import { type AgentSession, Runtime } from "../packages/browser-runtime";
import { client } from "./client";

const agent = { id: "sender" };
let runtime: Runtime, session: AgentSession, site: ReturnType<typeof Bun.serve>;
beforeAll(async () => {
  runtime = await Runtime.launch();
});
afterEach(async () => {
  await session?.close();
  await site.stop(true);
});
afterAll(async () => {
  await runtime?.close();
});

const button = '<button data-testid="go"><span>Confirm</span></button>';
async function visit(html: string, mode: "send" | "browse" = "send") {
  site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(html, { headers: { "Content-Type": "text/html" } }),
  });
  session = await runtime.session(agent, {
    localOrigins: [site.url.origin],
    classifyClick: () => mode,
  });
  const id = await session.open();
  const c = client(session, id, agent);
  // biome-ignore lint/complexity/useLiteralKeys: record page input before site scripts
  const [page] = session["context"].pages();
  if (!page) throw Error("Missing page");
  await page.addInitScript(() => {
    for (const type of ["pointerdown", "pointerup", "click"])
      window.addEventListener(
        type,
        (event) => {
          if (top) top.document.title += `,${performance.timeOrigin + event.timeStamp}`;
        },
        true,
      );
  });
  await c.goto(site.url.origin);
  await page.evaluate(() => {
    document.title = "input";
  });
  page.setDefaultTimeout(1500);
  const ref = (await c.observe())("go");
  const click = () => c.click(ref);
  const approve = async () => {
    await expect(click()).rejects.toMatchObject({ code: "approval_required" });
    const review = session.pending;
    if (!review) throw Error("Missing review");
    session.approve(review, Date.now() + 15000);
    return reviewText(review.details).text;
  };
  const inputs = async () => (await page.title()).split(",").slice(1).map(Number);
  return { id, page, click, approve, inputs };
}

const cover = '<div id="cover" style="position:fixed;inset:0" hidden></div>';
for (const [name, html] of Object.entries({
  page: button + cover,
  frame: `<iframe srcdoc='${button}'></iframe>${cover}`,
  shadow: `<div><template shadowrootmode="open">${button}${cover}</template></div>`,
})) {
  test(`a ${name} overlay raised on pointer movement receives no press`, async () => {
    const { page, approve, inputs, click } = await visit(html);
    await approve();
    await page
      .frames()
      .at(-1)
      ?.locator("button")
      .evaluate((el) => {
        el.onmousemove = () => {
          const root = el.getRootNode() as Document | ShadowRoot;
          (
            root.getElementById("cover") ?? parent.document.getElementById("cover")
          )?.removeAttribute("hidden");
        };
      });
    await expect(click()).rejects.toMatchObject({ code: "stale" });
    expect(await inputs()).toEqual([]);
  });
}

test("a page cannot supply its own hover coordinates when the real move is hidden", async () => {
  const { approve, click, inputs } = await visit(`${button}<script>
    window.addEventListener("pointermove", event => {
      if (!event.isTrusted) return;
      event.stopImmediatePropagation();
      window.dispatchEvent(new PointerEvent("pointermove", {clientX: 15, clientY: 15}));
    }, true);
  </script>`);
  await approve();
  await expect(click()).rejects.toMatchObject({ code: "stale" });
  expect(await inputs()).toEqual([]);
});

test("a transformed frame refuses when the parent point cannot be verified", async () => {
  const { approve, click, inputs } = await visit(
    `<iframe style="transform: translateX(5px)" srcdoc='${button}'></iframe>`,
  );
  await approve();
  await expect(click()).rejects.toMatchObject({ code: "stale" });
  expect(await inputs()).toEqual([]);
});

test("takeover bounds input from the request even if a cover disappears during transfer", async () => {
  const { page, id, approve, inputs, click } = await visit(button + cover);
  await approve();
  await page.evaluate(() => {
    document.onpointermove = () => {
      const overlay = document.getElementById("cover");
      overlay?.removeAttribute("hidden");
      setTimeout(() => overlay?.remove(), 500);
      console.log("covered");
    };
  });
  const covered = page.waitForEvent("console", (message) => message.text() === "covered");
  const running = click().catch((error) => error);
  await covered;
  const requested = Date.now();
  await session.takeover(id);
  const result = await running;
  await page.locator("#cover").waitFor({ state: "detached" });
  await Bun.sleep(250);
  expect((await inputs()).filter((time) => time > requested + 100)).toEqual([]);
  expect(result).toBeInstanceOf(Error);
});

for (const attr of ["disabled", "aria-disabled", "inert"]) {
  test(`a button made ${attr} by hover gets no input`, async () => {
    const { approve, click, inputs } = await visit(
      button.replace("<button", `<button onmousemove="this.setAttribute('${attr}', 'true')"`),
    );
    await approve();
    await expect(click()).rejects.toMatchObject({ code: "stale" });
    expect(await inputs()).toEqual([]);
  });
}

test("a disabled button waits for enablement before moving the pointer", async () => {
  const { page, approve, click, inputs } = await visit(
    button.replace("<button", "<button disabled"),
  );
  await approve();
  await page.evaluate(() => {
    const el = document.querySelector("button");
    if (!el) throw Error("Missing button");
    el.onpointermove = () => {
      if (el.disabled) el.remove();
    };
    setTimeout(() => {
      el.disabled = false;
    }, 300);
  });
  await click();
  expect(await inputs()).toHaveLength(3);
});

for (const mode of ["browse", "send"] as const) {
  test(`${mode} replacement on press never reports a refusal`, async () => {
    const { click, approve, inputs } = await visit(
      button.replace("<button", '<button onpointerdown="this.replaceWith(this.cloneNode(true))"'),
      mode,
    );
    if (mode === "send") await approve();
    const result = await click().catch((error) => error);
    expect((await inputs()).length).toBeGreaterThan(0);
    if (result !== undefined) expect(result).toMatchObject({ code: "outcome_unknown" });
  });
}

test("a browse click interrupted during navigation has an unknown outcome", async () => {
  const { id, click, page } = await visit('<a href="/read" data-testid="go">Read</a>', "browse");
  const requested = Promise.withResolvers<void>();
  await page.route("**/read", () => requested.resolve());
  const result = click().catch((e) => e);
  await requested.promise;
  await session.closeTab(id);
  expect(await result).toMatchObject({ code: "outcome_unknown" });
});
