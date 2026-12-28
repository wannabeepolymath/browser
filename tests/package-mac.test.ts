import { expect, test } from "bun:test";
import { servicePaths } from "../apps/desktop/service-paths";
import { version } from "../package.json";
import { manifest, plist } from "../scripts/package-mac";

test("the packaged manifest retains the startup Keychain name", () => {
  expect(manifest).toEqual({
    name: "browzer",
    version,
    productName: "Pool",
    main: "dist/main.cjs",
  });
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
