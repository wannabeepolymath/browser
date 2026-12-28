import { expect, test } from "bun:test";
import { canImport, updateAction } from "./contract";
import { updateMessage } from "./update-message";
import type { UpdateState } from "./updater";

test("Settings and menu distinguish progress, access, and restart states", () => {
  const checked = new Date(2026, 0, 1, 9, 34).getTime();
  const label = (status: UpdateState["status"], configured = false) =>
    updateMessage({ version: "0.1.0", configured, status, checked, percent: 71 });
  expect(label("unavailable")).toBe("Unavailable in a development run");
  expect(label("current")).toContain("Up to date · Checked");
  expect(label("current")).toContain("34");
  expect(label("needsToken")).toContain("Add a GitHub token");
  expect(label("needsToken", true)).toContain("access");
  expect(label("rejected")).toContain("expired");
  expect(label("limited")).toContain("rate limit");
  expect(label("offline")).toContain("connect");
  expect(label("downloading")).toContain("71%");
  expect(label("verifying")).toBe("Verifying update…");
  expect(label("ready")).toBe("Ready to restart");
  expect(label("waiting")).toBe("Waiting for agents to finish");
});

test("token changes require regular Settings and accept only a single token", () => {
  const settings = (privateMode: boolean, url = "browzer://settings/") =>
    canImport({ profile: { privateMode }, tabs: { active: { url } } });
  expect(settings(false)).toBe(true);
  expect(settings(true)).toBe(false);
  expect(settings(false, "browzer://history/")).toBe(false);
  expect(updateAction.parse(["token", " github_pat_example "])).toEqual([
    "token",
    "github_pat_example",
  ]);
  expect(updateAction.safeParse(["token", "secret\nmore"]).success).toBe(false);
  expect(updateAction.safeParse(["token", ""]).success).toBe(false);
  expect(updateAction.safeParse(["remove"]).success).toBe(true);
  expect(updateAction.safeParse(["read"]).success).toBe(false);
});
