import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { identity, sign, signApp } from "../scripts/sign";

const hash = "0123456789ABCDEFFEDCBA987654321001234567";
const team = "ABCDEF1234";
const one = `  1) ${hash} "Developer ID Application: Example, Inc. (${team})"`;
const other = one.replace(team, "OTHER12345");
const installer = one.replace("Application", "Installer");

test("select one Developer ID Application by exact team and pass the fingerprint", () => {
  const cert = identity(team, (...args) => {
    expect(args).toEqual(["security", "find-identity", "-v", "-p", "codesigning"]);
    return [other, one, installer, "     3 valid identities found"].join("\n");
  });
  expect(cert).toBe(hash);
  for (const output of [
    "  0 valid identities found",
    other,
    installer,
    `${one}\n${one.replace(hash, "A".repeat(40))}`,
  ])
    expect(() => identity(team, () => output)).toThrow("exactly one");
});

test("sign only real Mach-O code and seal each enclosing bundle last", () => {
  const dir = mkdtempSync(join(tmpdir(), "browzer-sign-"));
  const app = join(dir, "Browzer.app");
  const calls: string[][] = [];
  const exec = (...args: string[]) => {
    calls.push(args);
    return "";
  };
  try {
    const squirrel = "Frameworks/Squirrel.framework";
    const renderer = "Frameworks/Browzer Helper (Renderer).app";
    const files = [
      "Resources/service/bun",
      "Resources/browsers/chrome-headless-shell",
      "Resources/browsers/libEGL.dylib",
      "MacOS/Browzer",
      "Frameworks/Browzer Helper (Plugin).app/Contents/MacOS/Browzer Helper (Plugin)",
      `${renderer}/Contents/MacOS/Browzer Helper (Renderer)`,
      `${squirrel}/Versions/A/Resources/ShipIt`,
    ];
    for (const file of files) {
      const path = join(app, "Contents", file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.from(file.endsWith("bun") ? "cafebabe" : "cffaedfe", "hex"));
    }
    writeFileSync(join(app, "Contents", "ignored"), "data");
    symlinkSync("A", join(app, "Contents", squirrel, "Versions/Current"));
    signApp(hash, exec, app);
    const paths = calls.map((call) => call.at(-1));
    expect(paths).toHaveLength(files.length + 4);
    for (const file of files) expect(paths).toContain(join(app, "Contents", file));
    expect(paths.at(-1)).toBe(app);
    for (const bundle of [renderer, squirrel]) {
      const path = join(app, "Contents", bundle);
      expect(paths.indexOf(path)).toBeGreaterThan(
        paths.findIndex((p) => p?.startsWith(`${path}/`)),
      );
    }
    for (const call of calls)
      expect(call.slice(0, 7)).toEqual([
        "codesign",
        "--force",
        "--sign",
        hash,
        "--timestamp",
        "--options",
        "runtime",
      ]);
    const role = (suffix: string) => calls.find((c) => c.at(-1)?.endsWith(suffix))?.at(-2);
    expect(role("Browzer.app")).toEndWith("/desktop.plist");
    expect(role("bun")).toEndWith("/jit-memory.plist");
    expect(role("(Plugin).app")).toEndWith("/jit-memory.plist");
    expect(role("(Renderer).app")).toEndWith("/jit.plist");
    expect(role("chrome-headless-shell")).toEndWith("/jit.plist");
    expect(role("ShipIt")).toBe("runtime");
    sign("Browzer.dmg", hash, exec);
    expect(calls.at(-1)).toEqual([
      "codesign",
      "--force",
      "--sign",
      hash,
      "--timestamp",
      "Browzer.dmg",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
