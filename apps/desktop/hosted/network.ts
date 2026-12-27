import type { Session } from "electron";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { destinations } from "../../../packages/browser-runtime/destinations.ts";

export type NetworkOptions = {
  localOrigins?: readonly string[];
  allowedSites?: readonly string[];
};

export function restrictNetwork(
  partition: Session,
  { localOrigins, allowedSites }: NetworkOptions,
) {
  const policy = destinations(localOrigins, allowedSites);
  // ponytail: interception cannot pin DNS against rebinding. Stronger isolation needs an egress proxy.
  partition.webRequest.onBeforeRequest(async (request, respond) => {
    let allow = false;
    try {
      const url = new URL(request.url);
      if (url.protocol === "ws:") url.protocol = "http:";
      if (url.protocol === "wss:") url.protocol = "https:";
      const document = request.resourceType === "mainFrame" || request.resourceType === "subFrame";
      allow = ["about:", "blob:", "data:"].includes(url.protocol) || (await policy(url, document));
    } catch {
      // Unknown destinations fail closed.
    }
    respond({ cancel: !allow });
  });
  return policy;
}
