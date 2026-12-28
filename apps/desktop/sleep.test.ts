import { expect, test } from "bun:test";
import { canSleep, defaults, preferences, restore, snapshot, Tabs } from "./model";

const minute = 60_000;
const now = 120 * minute;
const url = "https://example.com/reading";
const tab = { ...new Tabs().open(url, true), lastSelected: 0 };
const idle = {
  active: false,
  privateMode: false,
  typed: false,
  media: false,
  captured: false,
  downloads: 0,
  devTools: false,
  silentSince: 0,
};

test("sleep follows the live preference, including old profiles and Never", () => {
  const prefs = preferences.parse({ ...defaults, sleep: undefined });
  expect(defaults.sleep).toBe("2 hours");
  expect(prefs.sleep).toBe("2 hours");
  expect(preferences.parse({ ...defaults, sleep: "30 minutes" }).sleep).toBe("30 minutes");
  for (const [setting, minutes] of [
    ["15 minutes", 15],
    ["30 minutes", 30],
    ["1 hour", 60],
    ["2 hours", 120],
  ] as const) {
    expect(canSleep(tab, idle, setting, minutes * minute - 1)).toBeFalse();
    expect(canSleep(tab, idle, setting, minutes * minute)).toBeTrue();
  }
  expect(canSleep(tab, idle, "Never", now)).toBeFalse();
});

for (const [name, change] of Object.entries({
  active: { active: true },
  private: { privateMode: true },
  keyboard: { typed: true },
  "camera or microphone": { media: true },
  "screen capture": { captured: true },
  downloading: { downloads: 1 },
  "developer tools": { devTools: true },
  "recently audible": { silentSince: now - minute + 1 },
})) {
  test(`${name} keeps a tab awake`, () => {
    expect(canSleep(tab, { ...idle, ...change }, defaults.sleep, now)).toBeFalse();
  });
}
for (const [name, change] of Object.entries({
  pinned: { pinned: true },
  audible: { audio: true },
  agents: { url: "browzer://agents/" },
})) {
  test(`${name} stays awake`, () => {
    expect(canSleep({ ...tab, ...change }, idle, defaults.sleep, now)).toBeFalse();
  });
}

test("the clock restarts when a long visit ends, including across workspaces", () => {
  const tabs = new Tabs();
  const first = tabs.active;
  const next = tabs.addSpace("Work", "Blue");
  tabs.select(first.id, 0);
  tabs.select(next.id, now);
  expect(canSleep(first, idle, defaults.sleep, now)).toBeFalse();
  const due = now + 120 * minute;
  expect(canSleep(first, { ...idle, silentSince: due - minute }, defaults.sleep, due)).toBeTrue();
});

test("moving, pinning, closing and reopening preserve the address and discard sleep on restore", () => {
  const tabs = new Tabs();
  const t = tabs.open(url, true);
  t.asleep = true;
  tabs.move(t.id, tabs.active.id);
  expect(tabs.current.tabs[0]).toBe(t);
  t.pinned = true;
  tabs.sort();
  expect(tabs.current.tabs[0]?.asleep).toBeTrue();
  expect(restore([snapshot(tabs.state)])[0]?.spaces[0]?.tabs[0]?.asleep).toBeUndefined();
  tabs.close(t.id);
  expect(tabs.reopen()).toMatchObject({ url, pinned: true });
  expect(tabs.active.asleep).toBeUndefined();
});
