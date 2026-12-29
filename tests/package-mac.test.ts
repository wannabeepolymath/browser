import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyLists } from "../apps/desktop/bundle";
import { servicePaths } from "../apps/desktop/service-paths";
import { version } from "../package.json";
import { manifest, plist, stageDesktop } from "../scripts/package-mac";

test("the packaged manifest retains the startup Keychain name", () => {
  expect(manifest).toEqual({
    name: "browzer",
    version,
    productName: "Pool",
    main: "dist/main.cjs",
  });
});

test("Browzer declares web links only and leaves local files alone", () => {
  expect(plist.CFBundleURLTypes).toEqual([
    {
      CFBundleURLName: "com.wannabeepolymath.browzer.web",
      CFBundleTypeRole: "Viewer",
      CFBundleURLSchemes: ["http", "https"],
    },
  ]);
  expect(plist).not.toHaveProperty("CFBundleDocumentTypes");
});

test("development inherits Playwright settings and uses the checkout", () => {
  expect(servicePaths("/repo/apps/desktop")).toEqual({
    bun: "/repo/node_modules/.bin/bun",
    entry: "/repo/apps/desktop/service-child.ts",
    env: {},
  });
});

test("the packaged child and browser live outside the asar", () => {
  expect(servicePaths("/Resources/app.asar", "/Resources")).toEqual({
    bun: "/Resources/service/bun",
    entry: "/Resources/service/service-child.js",
    env: { PLAYWRIGHT_BROWSERS_PATH: "/Resources/service/browsers" },
  });
});

test("Squirrel can compare versions without an App Transport Security exception", () => {
  expect(plist).toMatchObject({
    CFBundleIdentifier: "com.wannabeepolymath.browzer",
    CFBundleVersion: version,
    CFBundleShortVersionString: manifest.version,
    ElectronSquirrelPreventDowngrades: true,
  });
  expect(plist.NSAppTransportSecurity).toEqual({});
});

test("the bundle and macOS staging preserve both lists and the notice byte for byte", async () => {
  const dir = await mkdtemp(join(tmpdir(), "stage-"));
  try {
    const desktop = join(import.meta.dir, "../apps/desktop");
    const dist = join(dir, "dist");
    const target = join(dir, "app/dist");
    await copyLists(desktop, dist);
    for (const file of ["main.cjs", "preload.cjs", "page.cjs", "chrome.js", "style.css"])
      await writeFile(join(dist, file), "");
    await stageDesktop(dist, target);
    for (const file of ["easylist.txt", "easyprivacy.txt", "NOTICE.txt"]) {
      const original = await readFile(join(desktop, "lists", file));
      expect((await readFile(join(target, "lists", file))).equals(original)).toBeTrue();
    }
  } finally {
    await rm(dir, { recursive: true });
  }
});
