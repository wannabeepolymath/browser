import { z } from "zod";

const api = "https://api.github.com/repos/wannabeepolymath/browser/releases";
const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const release = z.object({
  tag_name: z.string().startsWith("v"),
  prerelease: z.literal(false),
  draft: z.literal(false),
  assets: z.array(z.looseObject({ name: z.string() })),
});
const asset = z.object({
  id: z.int().positive(),
  size: z.int().positive(),
  digest: z.string().regex(/^sha256:[a-fA-F0-9]{64}$/),
});
export type Update = z.infer<typeof asset> & { version: string };
export type RequestUpdate = (url: string, options: RequestInit) => Promise<Response>;
type Failure = "offline" | "needsToken" | "rejected" | "limited" | "github" | "unusable";

function compare(a: string, b: string) {
  if (!version.test(a) || !version.test(b)) return;
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  if (![...left, ...right].every(Number.isSafeInteger)) return;
  for (const [i, n] of left.entries()) {
    const difference = n - (right[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

export function chooseRelease(value: unknown, running: string): Update | "current" | "unusable" {
  const parsed = release.safeParse(value);
  if (!parsed.success) return "unusable";
  const next = parsed.data.tag_name.slice(1);
  const order = compare(next, running);
  if (order === undefined) return "unusable";
  if (order <= 0) return "current";
  const matches = parsed.data.assets.filter((a) => a.name === `Browzer-${next}-mac-arm64.zip`);
  const file = asset.safeParse(matches[0]);
  if (matches.length !== 1 || !file.success) return "unusable";
  return { ...file.data, version: next };
}

export function matchesDigest(update: Update, hex: string) {
  return update.digest.toLowerCase() === `sha256:${hex}`;
}

function failure({ status, headers }: Response): Failure {
  if (status === 401) return "rejected";
  if (
    status === 429 ||
    (status === 403 && (headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after")))
  )
    return "limited";
  if (status === 403 || status === 404) return "needsToken";
  return "github";
}

export function github(request: RequestUpdate, token?: string) {
  async function get(path: string, binary: boolean): Promise<Response | Failure> {
    let url = new URL(`${api}/${path}`);
    const signal = AbortSignal.timeout(binary ? 15 * 60_000 : 30_000);
    try {
      for (let hop = 0; hop <= 5; hop++) {
        const headers = new Headers({
          Accept: binary ? "application/octet-stream" : "application/vnd.github+json",
          "User-Agent": "Browzer",
        });
        if (token && url.origin === "https://api.github.com")
          headers.set("Authorization", `Bearer ${token}`);
        const reply = await request(url.href, { headers, redirect: "manual", signal });
        if (reply.status === 200) return reply;
        await reply.body?.cancel();
        const location = reply.headers.get("location");
        if (!binary || !location || ![301, 302, 303, 307, 308].includes(reply.status))
          return failure(reply);
        url = new URL(location, url);
        if (url.protocol !== "https:" || url.username || url.password) return "github";
      }
      return "github";
    } catch {
      return "offline";
    }
  }
  return {
    async latest(running: string) {
      const reply = await get("latest", false);
      if (typeof reply === "string") return reply;
      try {
        return chooseRelease(await reply.json(), running);
      } catch (error) {
        return error instanceof SyntaxError ? "unusable" : "offline";
      }
    },
    download: (update: Update) => get(`assets/${update.id}`, true),
  };
}
