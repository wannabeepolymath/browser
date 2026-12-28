import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from ".";
import { moveData } from "./rename";

let root: string, old: string, current: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "browzer-move-"));
  old = join(root, "previous");
  current = join(root, "current");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("the profile moves in place, keeping its files", () => {
  mkdirSync(old);
  const inode = statSync(old).ino;
  writeFileSync(join(old, "browser.sqlite"), "saved");
  moveData(old, current);
  expect(existsSync(old)).toBeFalse();
  expect(statSync(current).ino).toBe(inode);
  expect(readFileSync(join(current, "browser.sqlite"), "utf8")).toBe("saved");
});

test("existing profiles stay separate, even if the new one is empty", () => {
  mkdirSync(old);
  mkdirSync(current);
  writeFileSync(join(old, "profile"), "saved");
  moveData(old, current);
  expect(readFileSync(join(old, "profile"), "utf8")).toBe("saved");
  expect(existsSync(join(current, "profile"))).toBeFalse();
});

test("a fresh start needs no migration", () => {
  moveData(old, current);
  expect(existsSync(old) || existsSync(current)).toBeFalse();
});

test("a failed move stops startup with the original profile intact", () => {
  mkdirSync(old);
  writeFileSync(join(old, "profile"), "saved");
  expect(() => moveData(old, join(current, "missing"))).toThrow("Browzer could not move data");
  expect(readFileSync(join(old, "profile"), "utf8")).toBe("saved");
  expect(existsSync(current)).toBeFalse();
});

test("a service move preserves uncheckpointed identities and rebases only managed paths", () => {
  mkdirSync(old);
  const previous = join(old, "previous.sqlite");
  // Snapshot an idle WAL database before close can checkpoint the last writes.
  const source = join(root, "fixture.sqlite");
  const fixture = openStore(source);
  try {
    for (const [id, profileDir] of [
      ["work", join(old, "profiles/work")],
      ["other", join(old, "custom")],
    ] as const)
      fixture.identities.create({
        id,
        name: id,
        colour: "red",
        profileDir,
        allowedSites: [],
        allowedAgents: [],
        lastUsed: null,
        provisional: false,
      });
    for (const suffix of ["", "-wal", "-shm"])
      writeFileSync(previous + suffix, readFileSync(source + suffix));
  } finally {
    fixture.close();
  }
  expect(statSync(`${previous}-wal`).size).toBeGreaterThan(0);
  moveData(old, current);
  const path = join(current, "browzer.sqlite");
  moveData(join(current, "previous.sqlite"), path, true);
  for (const suffix of ["", "-wal", "-shm"]) expect(existsSync(path + suffix)).toBeTrue();
  const store = openStore(path, old);
  try {
    expect(store.identities.get("work")?.profileDir).toBe(join(current, "profiles/work"));
    expect(store.identities.get("other")?.profileDir).toBe(join(old, "custom"));
  } finally {
    store.close();
  }
});

test("conflicting recovery data stops the move before replacing either WAL", () => {
  writeFileSync(old, "original");
  writeFileSync(`${old}-wal`, "saved");
  writeFileSync(`${current}-wal`, "existing");
  expect(() => moveData(old, current, true)).toThrow("Browzer could not move data");
  expect(readFileSync(`${current}-wal`, "utf8")).toBe("existing");
  expect(readFileSync(`${old}-wal`, "utf8")).toBe("saved");
  expect(readFileSync(old, "utf8")).toBe("original");
});
