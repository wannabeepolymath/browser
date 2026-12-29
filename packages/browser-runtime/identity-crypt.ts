import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { Refusal } from "@browzer/core";

export type IdentitySecrets = { get(): Promise<string | null>; set(value: string): Promise<void> };
export class IdentityError extends Refusal {
  constructor(message = "Browzer could not read or save this saved sign-in.") {
    super("denied", message);
  }
}
const missing = "This saved sign-in cannot be opened without its key. Please sign in again.";
export const filename = "state.enc";

// The service owns the directory lock. Serialize first use across its independent sessions.
let pending = Promise.resolve();
export function identityKey(store: IdentitySecrets, root: string) {
  const read = pending.then(async () => {
    try {
      let value = await store.get();
      if (value === null) {
        for (const entry of await readdir(root, { withFileTypes: true })) {
          if (entry.isDirectory() && (await readdir(join(root, entry.name))).includes(filename))
            throw new IdentityError(missing);
        }
        value = randomBytes(32).toString("hex");
        await store.set(value);
      }
      if (!/^[0-9a-f]{64}$/.test(value)) throw new IdentityError(missing);
      return Buffer.from(value, "hex");
    } catch (error) {
      if (error instanceof IdentityError) throw error;
      throw new IdentityError(
        "Browzer could not unlock saved sign-ins from the macOS Keychain. Check Keychain access and try again.",
      );
    }
  });
  pending = read.then(
    () => undefined,
    () => undefined,
  );
  return read;
}

export function seal(key: Buffer, id: string, state: Buffer) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(id));
  const header = Buffer.from("BZID\x01");
  return Buffer.concat([header, nonce, cipher.update(state), cipher.final(), cipher.getAuthTag()]);
}

export function unseal(key: Buffer, id: string, file: Buffer) {
  if (file.length < 34) throw new IdentityError("This saved sign-in is truncated.");
  if (file.toString("latin1", 0, 4) !== "BZID")
    throw new IdentityError("Unknown saved sign-in format.");
  if (file[4] !== 1) throw new IdentityError("Unsupported saved sign-in version.");
  try {
    const cipher = createDecipheriv("aes-256-gcm", key, file.subarray(5, 17));
    cipher.setAAD(Buffer.from(id));
    cipher.setAuthTag(file.subarray(-16));
    return Buffer.concat([cipher.update(file.subarray(17, -16)), cipher.final()]);
  } catch {
    throw new IdentityError("This saved sign-in failed authentication.");
  }
}
