import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { Refusal } from "@browzer/core";
import type { CDPSession, Page } from "playwright-core";

const privateIPs = new BlockList();
for (const [ip, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["224.0.0.0", 3],
  ["::", 127],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const)
  privateIPs.addSubnet(ip, bits, ip.includes(":") ? "ipv6" : "ipv4");
const blocked = (ip: string) => privateIPs.check(ip, ip.includes(":") ? "ipv6" : "ipv4");
const host = (url: URL) => url.hostname.replace(/^\[|\]$|\.$/g, "");
const local = (name: string) =>
  name === "localhost" ||
  name.endsWith(".localhost") ||
  name === "::1" ||
  (isIP(name) === 4 && name.startsWith("127."));

export const isLocal = (url: URL) => local(host(url));

export function destinations(origins: readonly string[] = [], sites?: readonly string[]) {
  const development = new Set(
    origins.map((origin) => {
      const url = new URL(origin);
      if (
        !isLocal(url) ||
        !/^https?:$/.test(url.protocol) ||
        url.origin !== origin.replace(/\/$/, "")
      )
        throw new Refusal("invalid_request", "Expected a localhost origin");
      return url.origin;
    }),
  );
  const allowed = sites && new Set(sites);
  return async (url: URL, navigation: boolean) => {
    if (!/^https?:$/.test(url.protocol)) return false;
    const name = host(url);
    if (navigation && allowed && !allowed.has(url.origin) && !allowed.has(url.hostname))
      return false;
    if (local(name)) return development.has(url.origin);
    if (
      [
        "metadata.google.internal",
        "metadata",
        "instance-data.ec2.internal",
        "168.63.129.16",
      ].includes(name)
    )
      return false;
    if (isIP(name)) return !blocked(name);
    // ponytail: interception cannot pin DNS against rebinding or see service-worker
    // traffic. Workers are disabled on the context. Stronger isolation needs an egress proxy.
    const records = await lookup(name, { all: true }).catch(() => []);
    return records.length > 0 && records.every((r) => !blocked(r.address));
  };
}
export type DestinationPolicy = ReturnType<typeof destinations>;

export class DestinationChanged extends Refusal {
  constructor() {
    super("denied", "Native destination changed");
  }
}

// Only the first native document request in this frame. Script navigation, delayed handlers,
// fetch/XHR, fragments and new targets retain ordinary destination policy.
const activations = new WeakMap<
  Page,
  { url: URL; method: string; requested?: string; refused: boolean }
>();
export function expectNavigation(page: Page, destination: string, method: string) {
  const guard = {
    url: new URL(destination),
    method: method.toUpperCase() || "GET",
    refused: false,
  };
  activations.set(page, guard);
  return { guard, clear: () => activations.delete(page) };
}

// Playwright route() skips subsequent redirect hops. Browser-wide Fetch sees those
// and popup requests even before Playwright exposes the new Page.
export async function intercept(browser: CDPSession) {
  const policies = new Map<string, DestinationPolicy>();
  const frames = new Map<string, DestinationPolicy>();
  const main = new Map<string, Page>();
  browser.on("Fetch.requestPaused", async ({ frameId, resourceType, request, requestId }) => {
    const page = main.get(frameId);
    const guard = page && activations.get(page);
    if (page && guard && resourceType === "Document" && guard.requested === request.url) {
      activations.delete(page);
      const { origin, pathname } = new URL(request.url);
      if (
        origin !== guard.url.origin ||
        pathname !== guard.url.pathname ||
        request.method !== guard.method
      ) {
        guard.refused = true;
        await browser
          .send("Fetch.failRequest", { requestId, errorReason: "Aborted" })
          .catch(() => {});
        return;
      }
    }
    let allow = false;
    try {
      let policy = frames.get(frameId);
      if (!policy) {
        const { targetInfo } = await browser.send("Target.getTargetInfo", { targetId: frameId });
        policy = policies.get(targetInfo.browserContextId ?? "");
      }
      if (policy) allow = await policy(new URL(request.url), resourceType === "Document");
    } catch {
      /* Unknown targets fail closed. */
    }
    const result = allow
      ? browser.send("Fetch.continueRequest", { requestId })
      : browser.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
    await result.catch(() => {});
  });
  await browser.send("Fetch.enable", {
    patterns: [{ urlPattern: "http://*" }, { urlPattern: "https://*" }],
  });
  return async (page: Page, policy: DestinationPolicy) => {
    const cdp = await page.context().newCDPSession(page);
    const {
      targetInfo: { targetId, browserContextId },
    } = await cdp.send("Target.getTargetInfo");
    if (!browserContextId) throw Error("Missing isolated context");
    if (!policies.has(browserContextId)) {
      policies.set(browserContextId, policy);
      page.context().once("close", () => {
        policies.delete(browserContextId);
      });
    }
    const ids = new Set([targetId]);
    main.set(targetId, page);
    cdp.on("Page.frameRequestedNavigation", ({ frameId, disposition, reason, url }) => {
      const guard = activations.get(page);
      if (!guard || frameId !== targetId || disposition !== "currentTab") return;
      if (
        reason === "anchorClick" ||
        reason === "formSubmissionGet" ||
        reason === "formSubmissionPost"
      )
        guard.requested = url.split("#", 1)[0] ?? "";
      else delete guard.requested;
    });
    frames.set(targetId, policy);
    cdp.on("Page.frameAttached", ({ frameId }) => {
      ids.add(frameId);
      frames.set(frameId, policy);
    });
    cdp.on("Page.frameDetached", ({ frameId }) => {
      ids.delete(frameId);
      frames.delete(frameId);
    });
    page.once("close", () => {
      main.delete(targetId);
      for (const id of ids) frames.delete(id);
    });
    await cdp.send("Page.enable");
    return browserContextId;
  };
}
