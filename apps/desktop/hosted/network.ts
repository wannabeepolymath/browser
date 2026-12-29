import type { Session, WebContents } from "electron";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { destinations } from "../../../packages/browser-runtime/destinations.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { registerHosted } from "../request-router.ts";

export type NetworkOptions = {
  localOrigins?: readonly string[];
  allowedSites?: readonly string[];
  sharedSites?: {
    allowed: ReadonlySet<string>;
    listeners: WeakMap<WebContents, (origin: string) => void>;
  };
};

const expectations = new WeakMap<WebContents, { url: URL; method: string; refused: boolean }>();

export function expectNavigation(wc: WebContents, destination: string, method: string) {
  const guard = {
    url: new URL(destination),
    method: method.toUpperCase() || "GET",
    refused: false,
  };
  expectations.set(wc, guard);
  return { guard, clear: () => expectations.delete(wc) };
}

export function restrictNetwork(
  partition: Session,
  { localOrigins, allowedSites, sharedSites }: NetworkOptions,
) {
  const policy = destinations(localOrigins, allowedSites);
  const gated = new WeakSet<WebContents>();
  // ponytail: interception cannot pin DNS against rebinding. Stronger isolation needs an egress proxy.
  const register = registerHosted(partition, async (request, respond) => {
    let allow = false;
    try {
      const url = new URL(request.url);
      const wc = request.webContents;
      if (wc && gated.has(wc)) return respond({ cancel: true });
      if (!wc && request.resourceType === "mainFrame") return respond({ cancel: true });
      const document = request.resourceType === "mainFrame" || request.resourceType === "subFrame";
      const guard = wc && expectations.get(wc);
      if (wc && guard && request.resourceType === "mainFrame") {
        // Redirects after this first request still pass through the ordinary site policy.
        expectations.delete(wc);
        if (
          url.origin !== guard.url.origin ||
          url.pathname !== guard.url.pathname ||
          request.method !== guard.method
        ) {
          guard.refused = true;
          if (!sharedSites) return respond({ cancel: true });
        }
      }
      if (document && sharedSites) {
        const report = wc && sharedSites.listeners.get(wc);
        if (url.protocol !== "https:") {
          const bootstrap =
            !report && request.resourceType === "mainFrame" && url.href === "about:blank";
          return respond({ cancel: !bootstrap });
        }
        const safe = await policy(url, true);
        if (!sharedSites.allowed.has(url.origin)) {
          report?.(url.origin);
          return respond({ cancel: true });
        }
        return respond({ cancel: !safe || !!guard?.refused });
      }
      if (url.protocol === "ws:") url.protocol = "http:";
      if (url.protocol === "wss:") url.protocol = "https:";
      allow = ["about:", "blob:", "data:"].includes(url.protocol) || (await policy(url, document));
    } catch {
      // Unknown destinations fail closed.
    }
    respond({ cancel: !allow });
  });
  return { allows: policy, register, gated };
}
