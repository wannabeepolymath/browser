import { cp, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";

export async function copyLists(source: string, target: string) {
  for (const file of ["easylist.txt", "easyprivacy.txt", "NOTICE.txt"])
    await cp(join(source, "lists", file), join(target, "lists", file));
}

if (import.meta.main) {
  await mkdir("dist", { recursive: true });
  await copyLists(".", "dist");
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
}
