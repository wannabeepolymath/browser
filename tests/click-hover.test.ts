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

test("a translated frame keeps the verified press point", async () => {
  const { approve, click, inputs } = await visit(
    `<iframe style="transform: translateX(5px)" srcdoc='${button}'></iframe>`,
  );
  await approve();
  await click();
  expect(await inputs()).toHaveLength(3);
});

for (const transform of ["rotate(5deg)", "scale(1.1)", "skewX(5deg)"]) {
  test(`a frame with ${transform} refuses before input`, async () => {
    const { approve, click, inputs } = await visit(
      `<iframe style="transform:${transform}" srcdoc='${button}'></iframe>`,
    );
    await approve();
    await expect(click()).rejects.toMatchObject({ code: "stale" });
    expect(await inputs()).toEqual([]);
  });
}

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

for (const disabled of [true, false]) {
  test(`an image-map link with aria-disabled=${disabled} respects its enabled state`, async () => {
    const { approve, click, inputs } = await visit(`
      <map name="map"><area data-testid="go" aria-disabled="${disabled}" shape="default"
        href="#ok" onclick="event.preventDefault()"></map>
      <img alt="map" usemap="#map" width="40" height="40" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">`);
    await approve();
    if (disabled) await expect(click()).rejects.toMatchObject({ code: "stale" });
    else await click();
    expect(await inputs()).toHaveLength(disabled ? 0 : 1);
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

for (const type of ["button", "submit"]) {
  test(`${type} reviews show changed pairs, omit secrets and ignore unrelated edits`, async () => {
    const { approve, click, page, inputs } = await visit(`
      <dialog open><form id="pay" method="post" onsubmit="event.preventDefault()">
        Send money <span>private-pan</span> <input name="amount" value="50">
        <input name="pin" type="password" value="private-password">
        <input name="pan" autocomplete="cc-number" value="private-pan">
        <input name="cvv" inputmode="numeric" value="private-cvv">
        <input type="file"><input type="hidden" value="private-token">
        ${button.replace("<button", `<button type="${type}"`)}
      </form><input name="outside" value="private-outside"></dialog>
      <input form="pay" name="recipient" value="Alice">`);
    await page.locator("[type=file]").setInputFiles({
      name: "private-file.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("test"),
    });
    const first = await approve();
    await page.locator("[name=recipient]").fill("Bob");
    await page.locator("[name=amount]").fill("5000");
    const next = await approve();
    await page.locator("[name=pin]").fill("private-new");
    const changed = await approve();
    for (const [text, amount, recipient] of [
      [first, "50", "Alice"],
      [next, "5000", "Bob"],
      [changed, "5000", "Bob"],
    ] as const) {
      expect(text).toContain("Confirm");
      expect(text).toContain("Send money");
      expect(text).toContain(`amount: ${amount}`);
      expect(text).toContain(`recipient: ${recipient}`);
      expect(text).not.toContain("private-");
    }
    await page.locator("[name=outside]").fill("other");
    await page.locator("[type=hidden]").evaluate((el: HTMLInputElement) => {
      el.value = "rotated";
    });
    await page.locator("button").evaluate((el) => el.classList.add("active"));
    await click();
    expect(await inputs()).toHaveLength(3);
  });
}

test("dialog review excludes other fields and still binds terms beyond the readable limit", async () => {
  const { page, approve, click, inputs } = await visit(`
    <input name="query" value="elsewhere">
    <dialog open><span>${"a".repeat(4200)} Alice</span>${button}</dialog>`);
  const original = await approve();
  expect(original).toHaveLength(4096);
  await page.locator("dialog > span").evaluate((el) => {
    el.textContent = el.textContent?.replace("Alice", "Bob") ?? "";
  });
  expect(await approve()).toBe(original);
  await page.locator("input").fill("other");
  await click();
  expect(await inputs()).toHaveLength(3);
});

test("a checked choice and every selected option belong to the approval", async () => {
  const { page, approve, click, inputs } = await visit(`
    <dialog open>
      <input type="checkbox" name="notify" value="buyer" checked>
      <select name="order" multiple><option selected>Tea</option><option>Milk</option></select>
      ${button}
    </dialog>`);
  expect(await approve()).toContain("notify: buyer (checked)");
  await page.locator("input").evaluate((e: HTMLInputElement) => {
    e.checked = false;
  });
  expect(await approve()).toContain("notify: buyer (unchecked)");
  await page.locator("select").selectOption(["Tea", "Milk"]);
  expect(await approve()).toContain("order: Tea, Milk");
  await click();
  expect(await inputs()).toHaveLength(3);
});
