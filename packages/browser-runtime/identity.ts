import { chmod, mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Refusal } from "@browzer/core";
import type { BrowserContext } from "playwright-core";

// ponytail: storage state is not a full Chromium profile. Move to a dedicated persistent
// context per identity if an application needs other profile data.
export async function reserve(dir: string, active: Set<string>) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = await realpath(dir);
  if (active.has(path)) throw new Refusal("denied", "Identity already in use");
  active.add(path);
  const file = join(path, "state.json");
  let pending = Promise.resolve();
  return {
    async load() {
      await chmod(path, 0o700);
      if (!(await Bun.file(file).exists())) return {};
      await chmod(file, 0o600);
      return { storageState: file };
    },
    save(context: BrowserContext) {
      const saving = pending.then(async () => {
        const state = await context.storageState({ indexedDB: true });
        const temp = join(path, crypto.randomUUID());
        try {
          await writeFile(temp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
          await rename(temp, file);
        } finally {
          await rm(temp, { force: true });
        }
      });
      pending = saving.catch(() => {});
      return saving;
    },
    async release() {
      await pending;
      active.delete(path);
    },
  };
}
