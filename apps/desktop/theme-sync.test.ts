import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preset, sharePack } from "./appearance";
import { defaults, type Preferences } from "./model";
import { publish, pull, readThemeFile } from "./theme-files";
import { portableLook, ThemeSync } from "./theme-sync";

function device(folder: string) {
  const entries = new Map<string, unknown>([["themeFolder", folder]]);
  const store = {
    get: (k: string) => entries.get(k),
    set: (k: string, v: unknown) => {
      entries.set(k, v);
    },
  };
  const prefs: Preferences = {
    ...defaults,
    layout: "horizontal",
    appearance: {
      wallpaper: crypto.randomUUID(),
      workspaces: { [crypto.randomUUID()]: { icon: "Leaf" } },
    },
  };
  const profile = { store, prefs };
  return { profile, sync: new ThemeSync(profile, () => {}) };
}
test("automatic sync preserves device-only settings, handles restarts and pauses on divergence", async () => {
  const folder = await mkdtemp(join(tmpdir(), "browzer-sync-"));
  const a = device(folder),
    b = device(folder);
  const wall = b.profile.prefs.appearance?.wallpaper;
  const restarted = new ThemeSync(b.profile, () => {});
  try {
    await a.sync.check();
    await expect(pull(folder)).rejects.toThrow();
    await a.sync.enable();
    await b.sync.enable();
    a.profile.prefs.theme = "dark";
    await a.sync.check();
    await b.sync.check();
    expect(b.profile.prefs.theme).toBe("dark");
    expect(b.profile.prefs.appearance?.wallpaper).toBe(wall);
    expect(b.profile.prefs.layout).toBe("horizontal");
    expect((await pull(folder)).appearance).not.toHaveProperty("wallpaper");
    b.sync.stop();
    b.profile.prefs.appearance!.theme = preset("Glass");
    await restarted.check();
    await a.sync.check();
    expect(a.profile.prefs.appearance?.theme?.preset).toBe("Glass");
    a.profile.prefs.theme = "light";
    b.profile.prefs.theme = "system";
    await Promise.all([a.sync.check(), restarted.check()]);
    await Promise.all([a.sync.check(), restarted.check()]);
    expect(a.profile.prefs.theme).toBe("light");
    expect(b.profile.prefs.theme).toBe("system");
    expect([a.sync.status, restarted.status]).toContain("conflict");
    const c = device(folder);
    await c.sync.enable();
    expect(c.sync.status).toBe("conflict");
    c.sync.disable();
  } finally {
    a.sync.stop();
    b.sync.stop();
    restarted.stop();
    await rm(folder, { recursive: true, force: true });
  }
});
test("missing or invalid remote data and disconnect never overwrite local changes", async () => {
  const folder = await mkdtemp(join(tmpdir(), "browzer-sync-"));
  const a = device(folder);
  try {
    await a.sync.enable();
    const file = join(folder, "Browzer Appearance.json");
    await writeFile(file, "{}");
    await a.sync.check();
    expect(a.sync.status).toBe("offline");
    await rm(file);
    await a.sync.check();
    expect(a.sync.status).toBe("offline");
    a.profile.prefs.theme = "dark";
    const pending = a.sync.check();
    a.sync.disable();
    await pending;
    expect(a.sync.status).toBe("off");
    await expect(pull(folder)).rejects.toThrow();
  } finally {
    a.sync.stop();
    await rm(folder, { recursive: true, force: true });
  }
});
test("independent cloud replicas do not erase a locally published change on reconciliation", async () => {
  const folder = await mkdtemp(join(tmpdir(), "browzer-replicas-"));
  const other = await mkdtemp(join(tmpdir(), "browzer-replicas-"));
  const a = device(folder),
    b = device(other);
  const file = (dir: string) => join(dir, "Browzer Appearance.json");
  try {
    await a.sync.enable();
    await copyFile(file(folder), file(other));
    await b.sync.enable();
    a.profile.prefs.theme = "dark";
    b.profile.prefs.theme = "light";
    await Promise.all([a.sync.check(), b.sync.check()]);
    await copyFile(file(other), file(folder));
    await a.sync.check();
    expect(a.sync.status).toBe("conflict");
    expect(a.profile.prefs.theme).toBe("dark");
  } finally {
    a.sync.stop();
    b.sync.stop();
    for (const dir of [folder, other]) await rm(dir, { recursive: true, force: true });
  }
});
test("first sync retries after the chosen folder becomes available", async () => {
  const folder = await mkdtemp(join(tmpdir(), "browzer-retry-"));
  const path = join(folder, "mount"),
    a = device(path);
  try {
    await a.sync.enable();
    expect(a.sync.status).toBe("offline");
    await mkdir(path);
    await a.sync.check();
    expect(a.sync.status).toBe("synced");
    expect((await pull(path)).mode).toBe("system");
  } finally {
    a.sync.stop();
    await rm(folder, { recursive: true, force: true });
  }
});

test("manual Send stays readable by previous releases and reaches an unchanged automatic peer", async () => {
  const folder = await mkdtemp(join(tmpdir(), "browzer-mixed-"));
  const a = device(folder),
    b = device(folder);
  try {
    await a.sync.enable();
    await b.sync.enable();
    const file = join(folder, "Browzer Appearance.json");
    expect(sharePack.parse(await readThemeFile(file)).mode).toBe("system");
    a.sync.disable();
    a.profile.prefs.theme = "dark";
    await publish(folder, portableLook(a.profile.prefs));
    expect(sharePack.parse(await readThemeFile(file)).mode).toBe("dark");
    await b.sync.check();
    expect(b.sync.status).toBe("synced");
    expect(b.profile.prefs.theme).toBe("dark");
  } finally {
    a.sync.stop();
    b.sync.stop();
    await rm(folder, { recursive: true, force: true });
  }
});

test("first pairing cannot replace a file created during pairing", async () => {
  const folder = await mkdtemp(join(tmpdir(), "browzer-first-"));
  const a = device(folder);
  try {
    const first = portableLook(a.profile.prefs);
    await publish(folder, first);
    await expect(publish(folder, { ...first, mode: "dark" }, () => true, null)).rejects.toThrow();
    expect(await pull(folder)).toEqual(first);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
test("a peer that received settings before history can send a single edit back", async () => {
  const folder = await mkdtemp(join(tmpdir(), "browzer-early-"));
  const other = await mkdtemp(join(tmpdir(), "browzer-late-"));
  const a = device(folder),
    b = device(other);
  try {
    await a.sync.enable();
    const copy = async (from: string, to: string, name: string) =>
      copyFile(join(from, name), join(to, name));
    await copy(folder, other, "Browzer Appearance.json");
    await b.sync.enable();
    b.profile.prefs.theme = "dark";
    await b.sync.check();
    await copy(other, folder, "Browzer Appearance.json");
    await a.sync.check();
    expect(a.profile.prefs.theme).toBe("system");
    await copy(other, folder, "Browzer Appearance.sync.json");
    await a.sync.check();
    expect(a.profile.prefs.theme).toBe("dark");
    expect(a.sync.status).toBe("synced");
  } finally {
    a.sync.stop();
    b.sync.stop();
    for (const dir of [folder, other]) await rm(dir, { recursive: true, force: true });
  }
});

test("reverting to an earlier appearance is an independent edit on offline replicas", async () => {
  const aDir = await mkdtemp(join(tmpdir(), "browzer-revert-"));
  const bDir = await mkdtemp(join(tmpdir(), "browzer-branch-"));
  const a = device(aDir),
    b = device(bDir);
  async function replicate(from: string, to: string) {
    for (const name of ["Browzer Appearance.json", "Browzer Appearance.sync.json"])
      await copyFile(join(from, name), join(to, name));
  }
  try {
    await a.sync.enable();
    a.profile.prefs.theme = "dark";
    await a.sync.check();
    await replicate(aDir, bDir);
    b.profile.prefs.theme = "dark";
    await b.sync.enable();
    a.profile.prefs.theme = "system";
    b.profile.prefs.theme = "light";
    await Promise.all([a.sync.check(), b.sync.check()]);
    await replicate(bDir, aDir);
    await a.sync.check();
    expect(a.profile.prefs.theme).toBe("system");
    expect(a.sync.status).toBe("conflict");
    expect((await pull(aDir)).mode).toBe("light");
  } finally {
    a.sync.stop();
    b.sync.stop();
    for (const dir of [aDir, bDir]) await rm(dir, { recursive: true, force: true });
  }
});

test("published revert conflicts with unsent edits even when it matches the earlier colors", async () => {
  const folder = await mkdtemp(join(tmpdir(), "browzer-reverted-"));
  const a = device(folder),
    b = device(folder);
  try {
    await a.sync.enable();
    await b.sync.enable();
    b.profile.prefs.theme = "light";
    a.profile.prefs.theme = "dark";
    await a.sync.check();
    a.profile.prefs.theme = "system";
    await a.sync.check();
    await b.sync.check();
    expect(b.sync.status).toBe("conflict");
    expect(b.profile.prefs.theme).toBe("light");
    expect((await pull(folder)).mode).toBe("system");
  } finally {
    a.sync.stop();
    b.sync.stop();
    await rm(folder, { recursive: true, force: true });
  }
});
