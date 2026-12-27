import { expect, test } from "bun:test";
import { workload } from "./workload";

test.skipIf(process.platform !== "darwin")(
  "five agents on twenty tabs leave the desktop and sibling tasks alone",
  async () => {
    const result = await workload();
    console.log(JSON.stringify(result));
    const { desktop } = result;
    expect(desktop.frontUnchanged).toBe(true);
    expect(desktop.noPoolWindows).toBe(true);
    expect(desktop.cursorChangesWithoutHID).toBe(0);
    expect(desktop.clipboardUnchanged).toBe(true);
    if (desktop.noPoolAudio === null) console.warn("Core Audio output metadata unavailable");
    else expect(desktop.noPoolAudio).toBe(true);
  },
  60000,
);
