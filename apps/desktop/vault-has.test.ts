import { expect, test } from "bun:test";
import { DatabaseSync } from "node:sqlite";
import { openVault } from "./vault";

test("key visibility checks exact canonical origins without decrypting logins", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    let reads = 0;
    const vault = openVault(
      db,
      {
        isAsyncEncryptionAvailable: async () => true,
        encryptStringAsync: async (text) => Buffer.from(text),
        decryptStringAsync: async (bytes) => {
          reads++;
          return { result: bytes.toString(), shouldReEncrypt: false };
        },
      },
      Date.now,
    );
    const origin = "https://shop.example";
    const login = { origin, username: "ada", password: "synthetic" };
    const first = await vault.save(login);
    const second = await vault.save({ ...login, username: "sam" });
    reads = 0;
    expect(vault.has(origin)).toBeTrue();
    expect(vault.has("https://SHOP.example:443/sign-in")).toBeTrue();
    for (const other of [
      "https://shop.example:8443",
      "https://www.shop.example",
      "http://shop.example",
    ])
      expect(vault.has(other)).toBeFalse();
    expect(reads).toBe(0);
    await vault.remove(first.id);
    expect(vault.has(origin)).toBeTrue();
    await vault.remove(second.id);
    expect(vault.has(origin)).toBeFalse();
  } finally {
    db.close();
  }
});
