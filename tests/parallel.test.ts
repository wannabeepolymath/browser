import { expect, test } from "bun:test";
import type { workload } from "./workload";

test.skipIf(process.platform !== "darwin")(
  "five agents on twenty tabs leave the desktop and sibling tasks alone",
  async () => {
    // Keep deliberate renderer failure and its Playwright transport out of the suite process.
    const proof = Bun.spawn([process.execPath, `${import.meta.dir}/workload.ts`], {
      stdout: "pipe",
      stderr: "inherit",
    });
    const output = await new Response(proof.stdout).text();
    expect(await proof.exited).toBe(0);
    const result: Awaited<ReturnType<typeof workload>> = JSON.parse(output);
    console.log(JSON.stringify(result));
    const { desktop } = result;
    expect(desktop.frontUnchanged).toBe(true);
    expect(desktop.noBrowzerWindows).toBe(true);
    expect(desktop.cursorChangesWithoutHID).toBe(0);
    expect(desktop.clipboardChangesWithoutHID).toBe(0);
    if (desktop.noBrowzerAudio === null) console.warn("Core Audio output metadata unavailable");
    else expect(desktop.noBrowzerAudio).toBe(true);
  },
  60000,
);
