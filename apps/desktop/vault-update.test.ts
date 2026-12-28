import { expect, test } from "bun:test";
import { DatabaseSync } from "node:sqlite";
import { answerLogin, offerLogin, type PendingLogin, pendingLogins } from "./login";
import { openVault } from "./vault";

test("an offer cannot overwrite an edit made between the owner check and the vault write", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const vault = openVault(
      db,
      {
        isAsyncEncryptionAvailable: async () => true,
        encryptStringAsync: async (text) => Buffer.from(text),
        decryptStringAsync: async (bytes) => ({ result: bytes.toString(), shouldReEncrypt: false }),
      },
      Date.now,
    );
    const origin = "https://shop.example";
    const binding = { origin, windowId: 1, tabId: "tab", generation: 1 };
    const login = { origin, username: "ada", password: "old" };
    const { id } = await vault.save(login);
    const deps = {
      vault: {
        ...vault,
        async update(...args: Parameters<typeof vault.update>) {
          await vault.update(id, "settings");
          return vault.update(...args);
        },
      },
      pending: pendingLogins<PendingLogin>(Date.now),
      auth: async () => true,
    };
    const offer = await offerLogin(deps, binding, { ...login, password: "offered" });
    if (!offer) throw new Error("Missing offer");
    expect(await answerLogin(deps, offer.id, binding, "update")).toEqual({ error: "conflict" });
    expect(await vault.password(id)).toBe("settings");
    await vault.update(id, "new", "settings");
    expect(await vault.password(id)).toBe("new");
    await vault.remove(id);
    await expect(vault.update(id, "ignored", "new")).rejects.toMatchObject({ code: "conflict" });
    await vault.update(id, "ignored");
    expect(await vault.password(id)).toBeUndefined();
  } finally {
    db.close();
  }
});
