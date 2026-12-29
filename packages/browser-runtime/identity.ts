import fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { Refusal } from "@browzer/core";
import type { BrowserContext } from "playwright-core";
import * as crypt from "./identity-crypt";

export type Identity = { id: string; profileDir: string; secrets: crypt.IdentitySecrets };
function parse(bytes: Buffer): Awaited<ReturnType<BrowserContext["storageState"]>> {
  try {
    const state = JSON.parse(bytes.toString());
    if (Array.isArray(state?.cookies) && Array.isArray(state?.origins)) return state;
  } catch {}
  throw new crypt.IdentityError("This saved sign-in contains invalid browser data.");
}

function safe(error: unknown): never {
  throw error instanceof crypt.IdentityError ? error : new crypt.IdentityError();
}

// ponytail: storage state is not a full Chromium profile. Move to a dedicated persistent
// context per identity if an application needs other profile data.
export async function reserve(
  { id, profileDir: dir, secrets }: Identity,
  active: Set<string>,
  io: Pick<typeof fs, "writeFile" | "rename" | "unlink"> & {
    readFile(path: string): Promise<Buffer>;
  } = fs,
) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const path = await fs.realpath(dir);
  if (active.has(path)) throw new Refusal("denied", "Identity already in use");
  active.add(path);
  const file = join(path, crypt.filename);
  const plain = join(path, "state.json");
  const key = () => crypt.identityKey(secrets, dirname(path));
  async function write(bytes: Buffer) {
    const temp = join(path, crypto.randomUUID());
    try {
      await io.writeFile(temp, bytes, { mode: 0o600, flag: "wx" });
      await io.rename(temp, file);
    } finally {
      await fs.rm(temp, { force: true });
    }
  }
  async function load() {
    await fs.chmod(path, 0o700);
    const secret = await key();
    const entries = await fs.readdir(path);
    const legacy = entries.includes("state.json") ? await fs.readFile(plain) : undefined;
    if (!entries.includes(crypt.filename)) {
      if (!legacy) return {};
      parse(legacy);
      await write(crypt.seal(secret, id, legacy));
    }
    await fs.chmod(file, 0o600);
    const bytes = crypt.unseal(secret, id, await io.readFile(file));
    // This also finishes migration after a crash between rename and unlink.
    if (legacy) {
      if (!bytes.equals(legacy)) throw new crypt.IdentityError();
      await io.unlink(plain);
    }
    return { storageState: parse(bytes) };
  }
  let pending = Promise.resolve();
  return {
    load: () => load().catch(safe),
    save(context: Pick<BrowserContext, "storageState">) {
      const saving = pending
        .then(async () => {
          const secret = await key();
          const state = await context.storageState({ indexedDB: true });
          await write(crypt.seal(secret, id, Buffer.from(JSON.stringify(state))));
        })
        .catch(safe);
      pending = saving.catch(() => {});
      return saving;
    },
    async release() {
      await pending;
      active.delete(path);
    },
  };
}
