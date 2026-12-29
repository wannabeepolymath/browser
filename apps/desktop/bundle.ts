import { cp, mkdir } from "node:fs/promises";
import { release } from "node:os";
import { join } from "node:path";
import { $ } from "bun";

export async function copyLists(source: string, target: string) {
  for (const file of ["easylist.txt", "easyprivacy.txt", "NOTICE.txt"])
    await cp(join(source, "lists", file), join(target, "lists", file));
}

if (import.meta.main) {
  await mkdir("dist", { recursive: true });
  await copyLists(".", "dist");
  // Darwin 24 is macOS 15, the first release with TranslationSession.
  // A distributable always needs a fresh helper, even when cross-compiling on an older Mac.
  if (
    process.platform === "darwin" &&
    (process.argv.includes("--package") || Number.parseInt(release(), 10) >= 24)
  ) {
    const target = `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macos15.0`;
    const contents = "dist/Translate.app/Contents";
    await mkdir(join(contents, "MacOS"), { recursive: true });
    await Bun.write(
      join(contents, "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.wannabeepolymath.browzer.translate</string>
<key>CFBundleName</key><string>Translate Page</string>
<key>CFBundleExecutable</key><string>Translate</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSMinimumSystemVersion</key><string>15.0</string>
<key>LSUIElement</key><true/>
</dict></plist>`,
    );
    await $`xcrun swiftc -parse-as-library -target ${target} translate.swift -o ${contents}/MacOS/Translate`;
  }
  const extractor = await Bun.build({
    entrypoints: ["reader.ts"],
    target: "browser",
    format: "iife",
    minify: true,
  });
  if (!extractor.success || !extractor.outputs[0]) throw new AggregateError(extractor.logs);
  const reader = await extractor.outputs[0].text();
  for (const target of ["node", "browser"] as const) {
    const main = target === "node";
    const result = await Bun.build({
      entrypoints: main ? ["main.ts", "preload.ts", "page.ts"] : ["chrome.tsx"],
      target,
      outdir: "dist",
      format: main ? "cjs" : "esm",
      naming: main ? "[name].cjs" : "[name].js",
      external: ["electron"],
      minify: true,
      define: {
        READER_CODE: JSON.stringify(`${reader}\nextract()`),
        "process.env.NODE_ENV": JSON.stringify("production"),
      },
    });
    if (!result.success) throw new AggregateError(result.logs);
  }
  await $`tailwindcss -i style.css -o dist/style.css --minify`;
}
