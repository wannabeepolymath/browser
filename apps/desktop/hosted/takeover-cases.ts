import assert from "node:assert/strict";
import { nativeImage } from "electron";
import type { createHostedSession } from "./windows";

type Page = Awaited<ReturnType<ReturnType<typeof createHostedSession>["openPage"]>>;

export async function checkTakeover(
  page: Page,
  until: (predicate: () => boolean) => Promise<void>,
  unchanged: (name: string, check: () => Promise<void>) => Promise<void>,
) {
  const wc = page.webContents;
  const run = (code: string) => wc.executeJavaScript(code);
  const before = await run("[innerWidth,innerHeight,document.hasFocus()]");
  const gate = Promise.withResolvers<void>();
  const frames: import("../../../packages/browser-runtime/preview").PreviewFrame[] = [];
  const stop = await page.preview({ width: 400, height: 300, quality: 60 }, async (frame) => {
    frames.push(frame);
    await gate.promise;
  });
  const animate = () =>
    run(
      `(async()=>{for(let i=0;i<10;i++){document.body.style.background=i%2?"red":"white";await new Promise(requestAnimationFrame)}})()`,
    );
  await animate();
  await until(() => frames.length > 0);
  assert.equal(frames.length, 1);
  const first = frames[0];
  assert(first);
  assert.deepEqual([first.viewportWidth, first.viewportHeight, wc.isFocused()], before);
  assert.deepEqual(first.data.subarray(0, 2), Buffer.from([255, 216]));
  const { width, height } = nativeImage.createFromBuffer(first.data).getSize();
  assert(width > 0 && height > 0 && width <= 400 && height <= 300);
  gate.resolve();
  await animate();
  await until(() => frames.length > 1);
  await stop();
  await stop();
  const end = frames.length;
  await animate();
  assert.equal(frames.length, end);
  assert.deepEqual(await run("[innerWidth,innerHeight,document.hasFocus()]"), before);
  console.log("PASS bounded preview, acknowledgement, hidden viewport", width, height);
  await wc.loadURL(new URL("/form", wc.getURL()).href);
  const old = (await page.snapshot()).elements.find((el) => el.testId === "name");
  assert(old);
  const point = await run(`window.releases=[]; window.wheels=[];
   onkeyup=e=>releases.push(e.key); onmouseup=e=>releases.push(e.button);
   onmousemove=e=>window.moved=[e.shiftKey,e.ctrlKey,e.buttons];
   onwheel=e=>wheels.push(e.deltaY);
   const r=get('name').getBoundingClientRect(); ({x:r.x+8,y:r.y+8})`);
  const { generation } = await page.takeover();
  assert(!wc.isFocused());
  const input = (action: Parameters<Page["humanInput"]>[0]) => page.humanInput(action, generation);
  await assert.rejects(page.snapshot(), { code: "denied" });
  await assert.rejects(page.act({ kind: "fill", ref: old.ref, value: "wrong" }), {
    code: "denied",
  });
  await assert.rejects(page.resolve(old.ref), { code: "denied" });
  await assert.rejects(page.clickTarget(old.ref), { code: "denied" });
  for (const kind of ["move", "down", "up"] as const) await input({ kind, ...point });
  await assert.rejects(page.humanInput({ kind: "text", text: "obsolete" }, generation - 1), {
    code: "stale",
  });
  await input({ kind: "text", text: "human" });
  await input({ kind: "keyDown", key: "a" });
  await input({ kind: "keyUp", key: "a" });
  assert.equal(await run("get('name').value"), "humana");
  await input({ kind: "paste", text: "OrchidWinter" });
  await run(`const value=get('name').value;
    document.title="Registration "+value;
    get('next').textContent="l".repeat(94)+value+"0123456789";
    get('next').dataset.testid="i".repeat(94)+value+"0123456789";
    get('error').textContent='Public '+value; void 0`);
  assert(await run("Object.isFrozen(navigator.clipboard)"));
  await unchanged("human page write", async () => {
    assert.equal(
      await run("navigator.clipboard.writeText('human-only').then(()=> 'ok',e=>e.name)"),
      "NotAllowedError",
    );
  });
  await run("get('email').focus()");
  await input({ kind: "text", text: "private-canary" });
  await run(`const custom=document.createElement(get('email').value);
    custom.setAttribute('role','button');custom.dataset.testid='custom';
    custom.textContent="Continue"; document.body.append(custom)`);
  await input({ kind: "wheel", ...point, deltaX: 0, deltaY: 80 });
  assert.equal(
    await run(
      "new Promise(resolve=>{function wait(){if(wheels.length)resolve(wheels[0]);else requestAnimationFrame(wait)}wait()})",
    ),
    80,
  );
  for (const key of ["Shift", "Control"]) await input({ kind: "keyDown", key });
  await input({ kind: "down", ...point });
  await input({ kind: "move", x: point.x + 6, y: point.y });
  assert.deepEqual(await run("moved"), [true, true, 1]);
  await assert.rejects(page.handback(generation - 1), { code: "stale" });
  await page.handback(generation);
  await assert.rejects(input({ kind: "text", text: "late" }), { code: "stale" });
  await assert.rejects(page.act({ kind: "scroll", x: 0, y: 10 }), { code: "stale" });
  const masked = await page.snapshot();
  assert.equal(masked.elements.find((el) => el.testId === "email")?.tag, "input");
  assert.equal(masked.elements.find((el) => el.testId === "custom")?.tag, "…");
  assert.doesNotMatch(JSON.stringify(masked), /private-canary/);
  assert.doesNotMatch(JSON.stringify(masked), /humana|Orchid/);
  assert.match(masked.text, /Public …/);
  const button = masked.elements.find((el) => el.testId === "i".repeat(94) + "…01234");
  assert.equal(button?.label, "l".repeat(94) + "…01234");
  assert(button);
  assert.doesNotMatch(JSON.stringify(await page.clickTarget(button.ref)), /humana|Orchid/);
  await run("document.querySelector('form').action = '/order?name=' + get('name').value");
  const destination = await page.clickTarget(button.ref);
  assert.equal(destination.destination, new URL(wc.getURL()).origin);
  assert.equal(destination.maskedDestination, destination.destination + "/order?name=…");
  assert.doesNotMatch(JSON.stringify(destination), /humana|Orchid/);
  assert.equal(await run("get('name').value"), "humanaOrchidWinter");
  const email = masked.elements.find((el) => el.testId === "email");
  assert(email);
  await assert.rejects(page.act({ kind: "hover", ref: old.ref }), { code: "stale" });
  await page.act({ kind: "hover", ref: email.ref });
  assert.deepEqual(await run("moved"), [false, false, 0]);
  assert.deepEqual(await run("releases"), [0, "a", "Shift", "Control", 0]);
  assert(!wc.isFocused());
  const { backendNodeId } = await page.resolve(email.ref);
  await run("get('email').focus()");
  // @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
  const { paste } = await import("./clipboard.ts");
  await assert.rejects(paste(page, backendNodeId), /Paste requires/);
  await wc.loadURL(wc.getURL());
  await run("get('error').textContent='humanaOrchidWinter'");
  assert.match((await page.snapshot()).text, /humanaOrchidWinter/);
  console.log(
    "PASS private edits masked before truncation, clipboard contained, fresh document released",
  );
  console.log("PASS ownership, trusted input and release before agent actions");
  await checkMenu(page);
  await checkFileHints(page, until);
}

async function checkFileHints(page: Page, until: (predicate: () => boolean) => Promise<void>) {
  const { generation } = await page.takeover();
  for (const multiple of [false, true]) {
    const accept = multiple ? " .txt, image/*, .CSV, .tar.gz, ./folder, .mp3 " : "";
    await page.webContents.executeJavaScript(
      `(()=>{
     const file=document.createElement("input");file.type="file";file.multiple=${multiple};
     file.accept=${JSON.stringify(accept)};document.body.append(file);file.click()
   })()`,
      true,
    );
    await until(() => !!page.pendingFiles());
    const request = page.pendingFiles();
    assert(request);
    await page.answerFiles(request.id, generation, async (hints) => {
      assert.deepEqual(hints, { multiple, extensions: multiple ? ["txt", "CSV", "mp3"] : [] });
      return null;
    });
    assert.equal(page.pendingFiles(), undefined);
  }
  await page.handback(generation);
  console.log("PASS chooser receives only simple file extensions");
}

async function checkMenu(page: Page) {
  const run = (code: string) => page.webContents.executeJavaScript(code);
  const { generation } = await page.takeover();
  const at =
    await run(`document.body.insertAdjacentHTML("afterbegin",'<select id="shipping"><option>Choose</option><option value="std">Standard</option><option disabled>Express</option></select>');
    const box=shipping.getBoundingClientRect();({x:box.x+8,y:box.y+8})`);
  const options = async () => {
    const choices = await page.humanInput({ kind: "options", ...at }, generation);
    const menuId = choices?.[1]?.menuId;
    assert(menuId);
    assert.deepEqual(choices[1], {
      label: "Standard",
      value: "std",
      disabled: false,
      selected: false,
      menuId,
    });
    return { kind: "select" as const, ...at, index: 1, menuId };
  };
  const first = await options();
  const current = await options();
  await assert.rejects(page.humanInput(first, generation), { code: "stale" });
  await assert.rejects(page.humanInput({ ...current, menuId: undefined }, generation), {
    code: "invalid_request",
  });
  await assert.rejects(page.humanInput({ ...current, index: 2 }, generation), { code: "denied" });
  await run("shipping.replaceWith(shipping.cloneNode(true))");
  await assert.rejects(page.humanInput(current, generation), { code: "stale" });
  const changed = await options();
  await run("shipping.options[1].label='Overnight'");
  await assert.rejects(page.humanInput(changed, generation), { code: "stale" });
  assert.equal(await run("shipping.value"), "Choose");
  await run("shipping.options[1].removeAttribute('label')");
  const valid = await options();
  await page.humanInput(valid, generation);
  assert.equal(await run("shipping.value"), "std");
  await assert.rejects(page.humanInput(valid, generation), { code: "stale" });
  await page.handback(generation);
  console.log("PASS human dropdown, exact element, option and menu identity");
}
