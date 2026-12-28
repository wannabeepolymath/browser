import assert from "node:assert/strict";
import { join } from "node:path";
import { BrowserWindow, nativeImage } from "electron";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { DestinationChanged } from "../../../packages/browser-runtime/destinations.ts";
import type { PageEvent } from "../../../packages/browser-runtime/driver";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { hostedDriver } from "./driver.ts";
// @ts-expect-error Native type stripping requires the explicit TypeScript extension.
import { observations } from "./observe.ts";

export async function checkDriver(
  root: string,
  url: string,
  until: (check: () => boolean) => Promise<void>,
) {
  const source = process.env.BROWZER_SOURCE;
  assert(source);
  const viewport = { width: 720, height: 480 };
  const session = hostedDriver(join(root, crypto.randomUUID()), {
    localOrigins: [url, source],
    viewport,
  });
  const events: PageEvent[] = [];
  const page = await session.openPage((event) => events.push(event));
  const wc = BrowserWindow.getAllWindows()[0]?.webContents;
  assert(wc);
  const stale = { code: "stale" };
  const denied = { code: "denied" };
  let generation = 0;
  const run = (action: Parameters<typeof page.execute>[1]) => page.execute(generation, action);
  async function ref(id: string) {
    const snapshot = await run({ kind: "snapshot" });
    assert(snapshot && typeof snapshot === "object" && "elements" in snapshot);
    const node = snapshot.elements.find((e) => e.testId === id);
    assert(node, id);
    return node.ref;
  }
  const go = (path: string) => run({ kind: "goto", url: url + path });
  async function review(path: string, handler = "", form = false) {
    await run({ kind: "goto", url: `${source}/` });
    const to = `/review/${path}`;
    const body = form
      ? `<form action="${to}" method="post"><input name="quantity" value="1"><button data-testid="buy" ${handler}>Buy</button></form>`
      : `<a data-testid="buy" href="${to}" ${handler}>Buy</a>`;
    await wc?.executeJavaScript(`document.body.innerHTML=${JSON.stringify(body)}`);
    const target = await ref("buy");
    const facts = await page.inspectClick(generation, target);
    assert.equal(facts.destination, source + to);
    assert.equal(facts.method, form ? "post" : "");
    assert(!("area" in facts || "backendNodeId" in facts));
    await assert.rejects(page.activate(generation + 1, target, facts), stale);
    return page.activate(generation, target, facts);
  }
  try {
    const result = await review("hover", `onmouseenter="this.href='/review/changed'"`);
    assert.equal(result?.changed.destination, `${source}/review/changed`);
    assert.equal(await review("link"), null);
    assert.equal(await review("form", "", true), null);
    for (const event of ["mousedown", "click"])
      await assert.rejects(
        review(event, `on${event}="this.href='/review/changed'"`),
        DestinationChanged,
      );
    await assert.rejects(
      review("method", `onclick="this.form.method='get'"`, true),
      DestinationChanged,
    );
    await assert.rejects(
      review("origin", `onclick="this.href='${process.env.BROWZER_SINK}/review/origin'"`),
      DestinationChanged,
    );
    assert.equal(await review("redirect"), null);
    assert.equal(wc.getURL(), `${source}/review/final`);
    await review("blocked");
    console.log("PASS hosted reviewed clicks and redirects");
    async function inspect(html: string) {
      await go("/article");
      await wc?.executeJavaScript(`document.body.innerHTML = ${JSON.stringify(html)};
        window.input = [];
        for (const type of ["pointerdown","click"])
          window.addEventListener(type, e => input.push([type, e.clientX]), true);`);
      const target = await ref("send");
      const facts = await page.inspectClick(0, target);
      return { facts, click: () => page.activate(0, target, facts) };
    }
    const { identifier } = await wc.debugger.sendCommand("Page.addScriptToEvaluateOnNewDocument", {
      source: `window.presses = [];
        for (const type of ["pointerdown", "pointerup", "click"])
          window.addEventListener(type, e => presses.push([type, e.composedPath()[0].dataset.testid]), true);`,
    });
    const outcomes = [];
    for (const scenario of ["preview", "renamed", "enabled", "disabled"]) {
      const browse = scenario === "preview" || scenario === "renamed";
      // Give the child its own accessibility ref, independent of the button.
      const html = browse
        ? '<button data-testid="send">Preview</button>'
        : `<button ${scenario === "disabled" ? "disabled" : ""}><span role="img" aria-label="Send" data-testid="send">Send</span></button>`;
      await go("/article");
      await wc.executeJavaScript(`document.body.innerHTML = ${JSON.stringify(html)}`);
      const target = await ref("send");
      const facts = await page.inspectClick(0, target);
      assert.equal(facts.name, browse ? "Preview" : "Send");
      if (scenario === "renamed") await wc.executeJavaScript("get('send').textContent='Send'");
      const result = await page
        .activate(0, target, browse ? undefined : facts)
        .catch((error) => error.code);
      outcomes.push([scenario, result, await wc.executeJavaScript("presses")]);
    }
    await wc.debugger.sendCommand("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    const delivered = ["pointerdown", "pointerup", "click"].map((type) => [type, "send"]);
    assert.deepEqual(outcomes, [
      ["preview", null, delivered],
      ["renamed", "stale", []],
      ["enabled", null, delivered],
      ["disabled", "denied", []],
    ]);
    console.log("PASS hosted rechecks browse names and native disabled ancestors before pressing");
    for (const covered of [true, false]) {
      const { click } = await inspect(`
        <button data-testid="send" style="position:fixed;top:${covered ? 100 : 200}px;left:100px;margin:0;width:100px;height:40px"
          onmouseenter="this.style.width='300px';this.nextElementSibling.hidden=false">Send</button>
        <div hidden style="position:fixed;top:0;bottom:0;left:${covered ? 140 : 240}px;width:20px"></div>`);
      if (covered) await assert.rejects(click(), denied);
      else assert.equal(await click(), null);
      assert.equal(await wc.executeJavaScript("get('send').offsetWidth"), 300);
      assert.deepEqual(
        await wc.executeJavaScript("input"),
        covered
          ? []
          : [
              ["pointerdown", 150],
              ["click", 150],
            ],
      );
    }
    console.log("PASS hosted rechecks and presses the original point after hover");
    for (const [parent, own, disabled] of [
      ["", 'aria-disabled="true"', true],
      ['aria-disabled="true"', "", true],
      ['aria-disabled="true"', 'aria-disabled="false"', false],
      ["", "onpointermove=\"this.ariaDisabled='true'\"", true],
      ["", "", false],
    ] as const) {
      const { click } = await inspect(
        `<div ${parent}><button data-testid="send" ${own}>Send</button></div>`,
      );
      if (disabled) await assert.rejects(click(), denied);
      else assert.equal(await click(), null);
      assert.deepEqual(
        await wc.executeJavaScript("input.map(e => e[0])"),
        disabled ? [] : ["pointerdown", "click"],
      );
    }
    const area = (disabled: boolean) =>
      inspect(`
      <img width="100" height="100" alt="Map" usemap="#m" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E">
      <map name="m"><area href="#ok" data-testid="send" shape="rect" coords="0,0,100,100" aria-disabled="${disabled}"></map>`);
    await assert.rejects(area(true), denied);
    assert.deepEqual(await wc.executeJavaScript("input"), []);
    assert.equal(await (await area(false)).click(), null);
    assert.deepEqual(await wc.executeJavaScript("input.map(e => e[0])"), ["click"]);
    console.log("PASS hosted respects the nearest explicit aria-disabled");
    const { facts } = await inspect(`<dialog open>Transfer to Alice, code private123
      <input name="amount" value="50"><input type="password" value="private123">
      <button data-testid="send">Send</button></dialog>`);
    const [text] = JSON.parse(facts.details);
    assert.match(text, /Transfer to Alice, code …/);
    assert.match(text, /amount: 50/);
    assert(!JSON.stringify(facts).includes("private123"));
    console.log("PASS hosted review includes field values and masks private echoes");
    for (const change of ["submit", "rename", "unchanged"]) {
      await go("/article");
      await wc.executeJavaScript(`document.body.innerHTML =
        '<form id="post" method="post" action="/send" onsubmit="return false"></form>' +
        '<button data-testid="send" onclick="document.title+=1">Send</button>'; document.title = ""`);
      const target = await ref("send");
      const approved = await page.inspectClick(0, target);
      if (change === "submit")
        await wc.executeJavaScript("get('send').setAttribute('form','post')");
      if (change === "rename") await wc.executeJavaScript("get('send').textContent='Delete'");
      const result = await page.activate(0, target, approved);
      if (change === "submit") assert.equal(result?.changed.method, "post");
      if (change === "rename") assert.equal(result?.changed.name, "Delete");
      if (change === "unchanged") assert.equal(result, null);
      assert.equal(await wc.executeJavaScript("document.title"), change === "unchanged" ? "1" : "");
    }
    for (const change of ["main", "roundtrip", "removed", "other", "text", "read", "child"]) {
      await go("/article");
      await wc.executeJavaScript(`new Promise(done => {
        document.body.innerHTML = '<button data-testid="keep">Keep</button><button data-testid="other">Other</button>';
        document.body.onclick = () => document.title = "Clicked";
        const f = document.createElement("iframe");
        f.onload = () => done(true);
        f.src = "/form";
        document.body.append(f);
      })`);
      const view = await run({ kind: "snapshot" });
      assert(view && typeof view === "object" && "elements" in view);
      const keep = view.elements.find((e) => e.testId === "keep");
      const other = view.elements.find((e) => e.testId === "other");
      assert(keep && other);
      await page.inspectClick(0, keep.ref);
      await wc.executeJavaScript(`new Promise(done => {
        const w = ${change === "main" || change === "roundtrip" ? "window" : "frames[0]"};
        w.addEventListener("hashchange", () => done(true), {once:true});
        w.location.hash = "changed";
      })`);
      if (change === "roundtrip") {
        await wc.executeJavaScript("history.replaceState({}, '', location.pathname)");
        assert.equal(wc.getURL(), view.url);
      }
      if (change === "removed") await wc.executeJavaScript("get('keep').remove()");
      if (change === "other") await assert.rejects(page.activate(0, other.ref), stale);
      if (change === "text") await run({ kind: "text" });
      if (change === "read") await page.diagnostics();
      const clicks = change === "child" || change === "read";
      if (clicks) assert.equal(await page.activate(0, keep.ref), null);
      await assert.rejects(page.activate(0, keep.ref), stale);
      assert.equal(wc.getTitle() === "Clicked", clicks, change);
    }
    console.log("PASS hosted click survives only unrelated iframe navigation for one action");
    const observed = observations(wc);
    const button = (await observed.snapshot()).elements.find((e) => e.testId === "keep");
    assert(button);
    observed.retain(button.ref, wc.getURL() + "#different");
    assert.throws(() => observed.consume(button.ref), stale);
    await go("/article");
    assert.deepEqual(events.at(-1), { type: "navigation", origin: url });
    const link = await ref("findings-link");
    const original = await page.inspectClick(0, link);
    assert.equal(await page.activate(0, link, original), null);
    assert.equal(new URL(wc.getURL()).hash, "#findings");
    const contents = await ref("contents");
    assert.match(String(await run({ kind: "text", ref: contents })), /Findings/);
    const scope = await run({ kind: "snapshot", ref: contents });
    assert.match(JSON.stringify(scope), /Findings/);
    assert(!JSON.stringify(scope).includes("North Pier"));
    await assert.rejects(run({ kind: "text", ref: contents }), stale);
    await run({ kind: "hover", ref: await ref("related") });
    await run({ kind: "scroll", x: 0, y: -100 });
    assert.deepEqual(
      await wc.executeJavaScript("({width:innerWidth,height:innerHeight})"),
      viewport,
    );
    const capture = await run({ kind: "screenshot" });
    assert(Buffer.isBuffer(capture));
    assert.deepEqual(nativeImage.createFromBuffer(capture).getSize(), viewport);
    const image = await run({ kind: "screenshot", width: 200 });
    assert(Buffer.isBuffer(image));
    assert.equal(nativeImage.createFromBuffer(image).getSize().width, 200);
    await assert.rejects(run({ kind: "screenshot", fullPage: true, width: 400 }), denied);
    await run({ kind: "hover", ref: await ref("contents") });
    assert(Buffer.isBuffer(await run({ kind: "screenshot", ref: await ref("contents") })));
    let received: typeof viewport | undefined;
    const stop = await page.preview({ width: 400, height: 300, quality: 60 }, (f) => {
      if (f.data.length) received = { width: f.viewportWidth, height: f.viewportHeight };
    });
    await wc.executeJavaScript(
      `(async()=>{for(let i=0;i<10;i++){document.body.style.background=i%2?"red":"white";await new Promise(requestAnimationFrame)}})()`,
    );
    await until(() => !!received);
    await stop();
    assert.deepEqual(received, viewport);
    await go("/media");
    await run({ kind: "back" });
    await run({ kind: "forward" });
    await run({ kind: "reload" });
    assert(await wc.executeJavaScript("Object.isFrozen(navigator.clipboard)"));
    await wc.executeJavaScript('navigator.clipboard.writeText("sample")');
    await run({ kind: "fill", ref: await ref("clipboard"), value: "" });
    assert.deepEqual(await run({ kind: "paste", ref: await ref("clipboard") }), {
      sourceOrigin: url,
      targetOrigin: url,
    });
    await wc.executeJavaScript(
      `new Promise(done=>{const f=document.createElement("iframe");f.src="/form";f.onload=()=>done();document.body.append(f)})`,
    );
    const child = await ref("name");
    await assert.rejects(page.inspectClick(generation, child), denied);
    await assert.rejects(run({ kind: "paste", ref: child }), denied);
    await assert.rejects(run({ kind: "fill", ref: child, value: "test" }), denied);
    await go("/form");
    assert(Buffer.isBuffer(await run({ kind: "screenshot", fullPage: true })));
    await wc.executeJavaScript('get("step-2").hidden=false');
    await run({ kind: "select", ref: await ref("workshop"), value: "birds" });
    await wc.executeJavaScript('console.log("check", location.href + "?private#token")');
    const log = await page.diagnostics();
    assert(log?.console.some((e) => e.text === "check " + url + "/form"));
    assert(log?.network.some((e) => e.url === url + "/form" && e.status === 200));
    await page.setControl(1, true);
    assert.equal(await page.diagnostics(), undefined);
    await assert.rejects(page.inspectClick(0, link), stale);
    await assert.rejects(page.activate(0, link, original), stale);
    await assert.rejects(run({ kind: "snapshot" }), stale);
    await assert.rejects(page.setControl(0, false), stale);
    await assert.rejects(page.humanInput(0, { kind: "text", text: "old" }), stale);
    await wc.executeJavaScript('get("name").focus()');
    await page.humanInput(1, { kind: "text", text: "private-canary" });
    await wc.executeJavaScript('get("error").textContent=get("name").value');
    await page.setControl(2, false);
    assert.equal(await page.diagnostics(), undefined);
    generation = 2;
    await assert.rejects(run({ kind: "text" }), stale);
    await ref("name");
    assert.match(String(await run({ kind: "text" })), /…/);
    await assert.rejects(run({ kind: "screenshot" }), denied);
    await go("/files");
    await page.setControl(3, true);
    await wc.executeJavaScript('single.accept=".txt";single.click()', true);
    await until(() => events.some((e) => e.type === "chooser"));
    const request = events.find((e) => e.type === "chooser")?.request;
    assert(request);
    assert.deepEqual(request.extensions, ["txt"]);
    await assert.rejects(page.answerFiles(1, request.id, null), stale);
    await page.answerFiles(3, request.id, null);
    await session.stopDiagnostics();
    assert.equal(await page.diagnostics(), undefined);
    await page.close();
    assert.equal(events.at(-1)?.type, "closed");
    await session.openPage((event) => events.push(event));
    BrowserWindow.getAllWindows()[0]?.webContents.debugger.detach();
    await until(() => events.at(-1)?.type === "lost");
    await assert.rejects(run({ kind: "snapshot" }), { code: "closed" });
  } finally {
    await session.close();
  }
  const limits = hostedDriver(join(root, crypto.randomUUID()), {
    localOrigins: [url],
    viewport: { width: 1, height: 4096 },
  });
  try {
    const narrow = await limits.openPage(() => {});
    await narrow.execute(0, { kind: "goto", url: url + "/article" });
    const [window] = BrowserWindow.getAllWindows();
    assert(window && !window.isVisible() && !window.isFocused());
    assert.deepEqual(
      await window.webContents.executeJavaScript("[innerWidth, innerHeight]"),
      [1, 4096],
    );
  } finally {
    await limits.close();
  }
  console.log("PASS hosted driver reads, ownership, privacy, input, files and close");
}
