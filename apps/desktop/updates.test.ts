import { expect, test } from "bun:test";
import { chooseRelease, github, matchesDigest } from "./updates";

const file = {
  id: 45,
  name: "Browzer-0.10.0-mac-arm64.zip",
  digest: `sha256:${"ab".repeat(32)}`,
  size: 123456,
};
const release = {
  tag_name: "v0.10.0",
  prerelease: false,
  draft: false,
  assets: [file, { name: "SHA256SUMS" }],
};
const update = { id: file.id, size: file.size, digest: file.digest, version: "0.10.0" };

test("anonymous latest release uses the pinned API and numeric version order", async () => {
  const calls: string[] = [];
  const client = github(async (url, options) => {
    calls.push(url, String(new Headers(options.headers).get("authorization")));
    return Response.json(release);
  });
  expect(await client.latest("0.9.9")).toEqual(update);
  expect(calls).toEqual([
    "https://api.github.com/repos/wannabeepolymath/browser/releases/latest",
    "null",
  ]);
  expect(chooseRelease(release, "0.10.0")).toBe("current");
  expect(chooseRelease(release, "1.0.0")).toBe("current");
  expect(matchesDigest(update, "ab".repeat(32))).toBe(true);
  expect(matchesDigest(update, "ba".repeat(32))).toBe(false);
});

test("only one exact, digest-bearing ZIP from a stable release is usable", () => {
  for (const patch of [
    { draft: true },
    { prerelease: true },
    ...["v0.10.0-rc.1", "0.10.0", "v01.0.0", "v1.0", "v1.0.0+4"].map((tag_name) => ({ tag_name })),
    { assets: [] },
    { assets: [{ ...file, name: "Browzer-0.10.0-mac-arm64.dmg" }] },
    { assets: [file, { ...file, id: 46 }] },
    { assets: [{ ...file, digest: null }] },
    { assets: [{ ...file, digest: "sha256:123" }] },
  ])
    expect(chooseRelease({ ...release, ...patch }, "0.1.0")).toBe("unusable");
  expect(chooseRelease(release, "dev")).toBe("unusable");
});

test("GitHub access, throttling and network failures are distinct", async () => {
  for (const [status, expected] of [
    [401, "rejected"],
    [403, "limited"],
    [404, "needsToken"],
    [429, "limited"],
    [500, "github"],
  ] as const) {
    const client = github(
      async () =>
        new Response(null, {
          status,
          headers: { "X-RateLimit-Remaining": "0" },
        }),
    );
    expect(await client.latest("0.1.0")).toBe(expected);
  }
  const offline = github(async () => {
    throw Error("connection lost");
  });
  expect(await offline.latest("0.1.0")).toBe("offline");
});

test("asset redirects keep credentials on the API and cannot downgrade to HTTP", async () => {
  for (const protocol of ["https", "http"]) {
    const calls: unknown[] = [];
    const client = github(async (url, options) => {
      calls.push([url, new Headers(options.headers).get("Authorization"), options.redirect]);
      if (calls.length === 1) return Response.redirect(`${protocol}://cdn.example/file`);
      return new Response("zip");
    }, "secret");
    const reply = await client.download(update);
    expect(calls[0]).toEqual([
      "https://api.github.com/repos/wannabeepolymath/browser/releases/assets/45",
      "Bearer secret",
      "manual",
    ]);
    if (protocol === "https") {
      expect(calls[1]).toEqual(["https://cdn.example/file", null, "manual"]);
      expect(reply).toBeInstanceOf(Response);
    } else {
      expect(calls.length).toBe(1);
      expect(reply).toBe("github");
    }
  }
});
