import { copyFile, cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { packager } from "@electron/packager";
import { $ } from "bun";
import { copyLists } from "../apps/desktop/bundle";
import { devDependencies, main, productName } from "../apps/desktop/package.json";
import { version } from "../package.json";

export const manifest = { name: "browzer", version, productName, main };
export const plist = {
  // Keep the bundle ID and Developer ID stable so Squirrel can authenticate replacements.
  CFBundleIdentifier: "com.wannabeepolymath.browzer",
  CFBundleURLTypes: [
    {
      CFBundleURLName: "com.wannabeepolymath.browzer.web",
      CFBundleTypeRole: "Viewer",
      CFBundleURLSchemes: ["http", "https"],
    },
  ],
  CFBundleShortVersionString: version,
  CFBundleVersion: version,
  ElectronSquirrelPreventDowngrades: true,
  NSAppTransportSecurity: {}, // Replace Electron's arbitrary loads exception for the local feed.
  // Preserve LSMinimumSystemVersion from Electron's own Info.plist.
  NSCameraUsageDescription: "Allow websites you approve to use your camera.",
  NSMicrophoneUsageDescription: "Allow websites you approve to use your microphone.",
  NSLocationUsageDescription: "Allow websites you approve to use your location.",
};
export const out = resolve(import.meta.dir, "../artifacts/mac");
export const app = join(out, "Browzer-darwin-arm64/Browzer.app");

export async function stageDesktop(source: string, target: string) {
  for (const file of ["main.cjs", "preload.cjs", "page.cjs", "chrome.js", "style.css"])
    await cp(join(source, file), join(target, file));
  await copyLists(source, target);
}

export async function stageMcp(service: string) {
  const workspace = resolve(import.meta.dir, "../apps/mcp");
  const result = await Bun.build({
    entrypoints: [join(workspace, "mcp.ts"), join(workspace, "../cli/connections.ts")],
    naming: "[name].js",
    outdir: service,
    target: "bun",
    external: ["sharp"],
  });
  if (!result.success) throw new AggregateError(result.logs);

  // sharp exports its entry in dist, but doesn't export package.json.
  const sharp = resolve(dirname(Bun.resolveSync("sharp", workspace)), "..");
  const modules = join(service, "node_modules");
  await cp(sharp, join(modules, "sharp"), { recursive: true });
  // ponytail: only the pinned sharp runtime and Apple silicon binaries ship.
  for (const name of [
    "@img/colour",
    "detect-libc",
    "semver",
    "@img/sharp-darwin-arm64",
    "@img/sharp-libvips-darwin-arm64",
  ]) {
    const manifest = name.startsWith("@img/sharp-") ? "package" : "package.json";
    const source = dirname(Bun.resolveSync(`${name}/${manifest}`, sharp));
    await cp(source, join(modules, name), { recursive: true });
  }
}

async function packageMac(stage: string) {
  const desktop = resolve(import.meta.dir, "../apps/desktop");
  const dir = join(stage, "app");
  const service = join(stage, "service");
  const bun = resolve(import.meta.dir, "../node_modules/.bin/bun");
  // Resolve from the desktop workspace, which declares it: the root may not have it hoisted.
  const playwright = dirname(Bun.resolveSync("playwright-core/package.json", desktop));

  await $`${bun} run bundle --package`.cwd(desktop);
  await mkdir(dir);
  await Bun.write(join(dir, "package.json"), JSON.stringify(manifest));
  await stageDesktop(join(desktop, "dist"), join(dir, "dist"));

  const result = await Bun.build({
    entrypoints: [join(desktop, "service-child.ts")],
    outdir: service,
    target: "bun",
    external: ["playwright-core"],
  });
  if (!result.success) throw new AggregateError(result.logs);
  await stageMcp(service);
  await copyFile(bun, join(service, "bun"));
  await cp(playwright, join(service, "node_modules/playwright-core"), { recursive: true });
  const browsers = join(service, "browsers");
  await $`PLAYWRIGHT_BROWSERS_PATH=${browsers} ${bun} ${playwright}/cli.js install --only-shell chromium`;
  // Installer metadata points to the build machine and isn't used for launching.
  await rm(join(browsers, ".links"), { recursive: true, force: true });

  await packager({
    dir,
    out,
    name: "Browzer",
    platform: "darwin",
    arch: "arm64",
    appBundleId: plist.CFBundleIdentifier,
    electronVersion: devDependencies.electron,
    appVersion: plist.CFBundleShortVersionString,
    buildVersion: plist.CFBundleVersion,
    icon: join(import.meta.dir, "Browzer.icns"),
    overwrite: true,
    prune: false,
    extraResource: [service],
    asar: true,
    asarIntegrityDigest: false, // Leave the framework untouched until the separate signing step.
    tmpdir: stage,
    extendInfo: plist,
  });
  // Keep the native app outside ASAR. signApp signs nested executables and bundles inside out.
  await cp(join(desktop, "dist/Translate.app"), join(app, "Contents/Helpers/Translate.app"), {
    recursive: true,
  });
}

if (import.meta.main) {
  if (process.platform !== "darwin" || process.arch !== "arm64")
    throw Error("Use an Apple silicon Mac");
  await mkdir(out, { recursive: true });
  const stage = await mkdtemp(join(out, "stage-"));
  try {
    await packageMac(stage);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
