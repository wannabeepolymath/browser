import { expect, test } from "bun:test";
import { preset } from "./appearance";
import { community } from "./theme-gallery";

test("public gallery permits validated themes only, without credentials or third-party hosts", async () => {
  const item = { name: "Dusk", theme: preset("Glass") };
  const calls: string[] = [];
  const request = async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(url));
    expect(path.origin).toBe("https://api.github.com");
    expect(init?.credentials).toBe("omit");
    expect(init?.redirect).toBe("error");
    calls.push(path.pathname);
    if (path.pathname === "/search/repositories")
      return Response.json({
        items: [
          "maker/dusk",
          "bad/shape",
          "x/..",
          "https://bad.invalid/",
          "x/heavy",
          "gone/theme",
        ].map((full_name) => ({ full_name })),
      });
    if (path.pathname.startsWith("/repos/bad")) return Response.json({ ...item, script: "no" });
    if (path.pathname.startsWith("/repos/x")) return new Response(" ".repeat(65537));
    if (path.pathname.startsWith("/repos/gone")) return new Response("", { status: 404 });
    return Response.json(item);
  };
  expect(await community(request)).toEqual([{ ...item, repository: "maker/dusk" }]);
  expect(calls.length).toBe(5);
  await expect(community(async () => new Response("", { status: 403 }))).rejects.toThrow();
});
test("complete repository fetch failure differs from no published themes", async () => {
  await expect(
    community(async (url) =>
      String(url).includes("search/")
        ? Response.json({ items: [{ full_name: "maker/topic" }] })
        : new Response("", { status: 429 }),
    ),
  ).rejects.toThrow();
  expect(await community(async () => Response.json({ items: [] }))).toEqual([]);
});
