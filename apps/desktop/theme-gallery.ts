import { z } from "zod";
import { namedTheme } from "./appearance";

const repositories = z.object({ items: z.array(z.object({ full_name: z.string() })).max(12) });
const source = /^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/;
const api = "https://api.github.com/";
type RequestTheme = (url: string, options: RequestInit) => Promise<Response>;

async function read(path: string, request: RequestTheme) {
  const response = await request(api + path, {
    headers: { Accept: "application/vnd.github.raw+json", "User-Agent": "Browzer-Theme-Gallery" },
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(6500),
  });
  if (!response.ok || !response.body) throw Error("Catalog unavailable");
  const bytes = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value: part } = await reader.read();
      if (done) break;
      size += part.length;
      if (size > (path.startsWith("repos/") ? 65536 : 524288)) throw Error("Catalog size");
      bytes.push(part);
    }
  } finally {
    await reader.cancel();
  }
  return JSON.parse(Buffer.concat(bytes).toString("utf8")) as unknown;
}

// Only fetch the fixed data file from public repositories explicitly tagged by their authors.
export async function community(request: RequestTheme = fetch) {
  const data = repositories.parse(
    await read(
      "search/repositories?q=topic:browzer-theme+is:public&sort=stars&per_page=12",
      request,
    ),
  );
  const names = data.items
    .map((i) => i.full_name)
    .filter((n) => source.test(n) && !n.endsWith("/.") && !n.endsWith("/.."));
  const loaded = await Promise.allSettled(
    names.map(async (repository) => {
      const item = namedTheme.parse(
        await read("repos/" + repository + "/contents/theme.browzer.json", request),
      );
      return { ...item, repository };
    }),
  );
  if (loaded.length && loaded.every((r) => r.status === "rejected"))
    throw Error("No readable public themes");
  return loaded.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
}
