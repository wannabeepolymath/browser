import { expect, test } from "bun:test";
import { action } from "./contract";
import { changeMemory, readMemory } from "./memory";
import { defaults, preferences } from "./model";

function profile(privateMode = false) {
  const data = new Map<string, unknown>();
  const reads: string[] = [];
  const store = {
    get(key: string) {
      reads.push(key);
      return data.get(key);
    },
    set: (key: string, value: unknown) => data.set(key, structuredClone(value)),
  };
  return { privateMode, prefs: { ...defaults, chatMemory: true }, store, reads, data };
}

test("new and existing profiles opt in explicitly and turning memory off keeps the entries", () => {
  expect(defaults.chatMemory).toBeFalse();
  expect(preferences.parse({ ...defaults, chatMemory: undefined }).chatMemory).toBeFalse();
  const p = profile();
  changeMemory(p, ["memory", "add", "Use metric units"]);
  changeMemory(p, ["memory", "enabled", false]);
  p.reads.length = 0;
  expect(readMemory(p)).toEqual([]);
  changeMemory(p, ["memory", "clear"]);
  changeMemory(p, ["memory", "add", "Do not store"]);
  expect(p.reads).toEqual([]);
  expect(p.data.get("prefs")).toMatchObject({ chatMemory: false });
  changeMemory(p, ["memory", "enabled", true]);
  expect(readMemory(p).map((e) => e.text)).toEqual(["Use metric units"]);
});

test("private profiles never read or write memory, even with an enabled preference", () => {
  const p = profile(true);
  expect(readMemory(p)).toEqual([]);
  changeMemory(p, ["memory", "add", "Use metric units"]);
  changeMemory(p, ["memory", "enabled", false]);
  expect(p.reads).toEqual([]);
  expect(p.data.size).toBe(0);
});

test("memory trims before checking length and deletes by stable ID, newest first", () => {
  const p = profile();
  const full = "a".repeat(280);
  for (const text of [" ", "", `${full}b`]) {
    expect(action.safeParse(["memory", "add", text]).success).toBeFalse();
    changeMemory(p, ["memory", "add", text]);
  }
  expect(readMemory(p)).toEqual([]);
  expect(action.safeParse(["memory", "add", ` ${full} `]).success).toBeTrue();
  changeMemory(p, ["memory", "add", ` ${full} `]);
  const [first] = readMemory(p);
  if (!first) throw Error("Missing memory entry");
  changeMemory(p, ["memory", "add", "  I’m vegetarian  "]);
  expect(readMemory(p).map((e) => e.text)).toEqual(["I’m vegetarian", full]);
  expect(action.safeParse(["memory", "delete", first.id]).success).toBeTrue();
  expect(action.safeParse(["memory", "delete", "stale"]).success).toBeFalse();
  expect(action.safeParse(["memory", "enabled", "true"]).success).toBeFalse();
  changeMemory(p, ["memory", "delete", first.id]);
  expect(changeMemory(p, ["memory", "delete", first.id])).toBeFalse();
  expect(readMemory(p).map((e) => e.text)).toEqual(["I’m vegetarian"]);
  changeMemory(p, ["memory", "clear"]);
  expect(p.data.get("memory")).toEqual([]);
  expect(p.prefs.chatMemory).toBeTrue();
});

test("both list limits accept the last entry and refuse overflow without dropping older entries", () => {
  for (const [count, length] of [
    [50, 10],
    [16, 250],
  ] as const) {
    const p = profile();
    for (let i = 0; i < count; i++)
      changeMemory(p, ["memory", "add", String(i).padEnd(length, ".")]);
    const kept = readMemory(p);
    expect(kept).toHaveLength(count);
    changeMemory(p, ["memory", "add", "x"]);
    expect(readMemory(p)).toEqual(kept);
    p.store.set("memory", [...kept, { id: crypto.randomUUID(), text: "x" }]);
    expect(readMemory(p)).toEqual([]);
  }
});
