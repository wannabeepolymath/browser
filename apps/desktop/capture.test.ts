import { expect, test } from "bun:test";
import { action, agentAction, canCapture, captureFits, captureName, captures } from "./contract";
import { filePath } from "./download";

test("readable, bounded names keep private titles out and avoid active and finished files", () => {
  const now = new Date("2026-12-24T10:00:00Z");
  const name = captureName("../Field\u0000notes:\\A/B", false, now);
  expect(name).toBe("Field notes A B 2026-12-24 10-00-00 UTC");
  expect(captureName("My bank · bank.example", true, now)).toBe("Page 2026-12-24 10-00-00 UTC");
  expect(Buffer.byteLength(captureName("🌞".repeat(256), false, now))).toBeLessThan(240);
  const taken = new Set([`/tmp/${name}.png`, `/tmp/${name} (1).png`]);
  expect(filePath("/tmp", `${name}.png`, (p) => taken.has(p))).toBe(`/tmp/${name} (2).png`);
});

test("only the visible, committed owner page, never agent actions", () => {
  const url = "https://example.org/";
  expect(canCapture(url, url, true, false)).toBeTrue();
  for (const page of ["browzer://settings/", "browzer://agents/", `view-source:${url}`])
    expect(canCapture(page, page, true, false)).toBeFalse();
  expect(canCapture(url, url, false, false)).toBeFalse();
  expect(canCapture(url, url, true, true)).toBeFalse();
  expect(canCapture(url, `${url}new`, true, false)).toBeFalse();
  for (const c of [...captures, "palette", "print", "downloads"]) {
    expect(action.safeParse(["command", c]).success).toBeTrue();
    expect(agentAction.safeParse([c]).success).toBeFalse();
  }
});

test("full-page dimensions include the exact height and area limits", () => {
  expect(captureFits(2000, 12000)).toBeTrue();
  expect(captureFits(0, 1)).toBeFalse();
  expect(captureFits(1, 0)).toBeFalse();
  expect(captureFits(900, 12001)).toBeFalse();
  expect(captureFits(2001, 12000)).toBeFalse();
});
