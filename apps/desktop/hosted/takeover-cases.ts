import assert from "node:assert/strict";
import { nativeImage } from "electron";
import type { createHostedSession } from "./windows";

type Page = Awaited<ReturnType<ReturnType<typeof createHostedSession>["openPage"]>>;

export async function checkTakeover(
  page: Page,
  until: (predicate: () => boolean) => Promise<void>,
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
}
