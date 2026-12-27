import { mkdir } from "node:fs/promises";
import { $ } from "bun";

await mkdir("dist", { recursive: true });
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
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  });
  if (!result.success) throw new AggregateError(result.logs);
}
await $`tailwindcss -i style.css -o dist/style.css --minify`;
