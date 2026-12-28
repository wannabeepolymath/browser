import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { passwordSmoke } from "./passwords";

test("password test inputs require an injected provider and the active hidden temp profile", () => {
  const dir = join(tmpdir(), "browzer-hidden-example");
  const unused = async () => {
    throw new Error("Unexpected crypto access");
  };
  const provider = {
    isAsyncEncryptionAvailable: unused,
    encryptStringAsync: unused,
    decryptStringAsync: unused,
  };
  expect(passwordSmoke(undefined, dir, provider)).toBeUndefined();
  expect(passwordSmoke(dir, "/normal-profile", provider)).toBeUndefined();
  expect(passwordSmoke(dir, dir)).toBeUndefined();
  expect(passwordSmoke(dir, dir, provider)?.provider).toBe(provider);
});
