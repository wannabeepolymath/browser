import type { Session, WebContents } from "electron";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { type Blocker, shouldBlock } from "./blocking.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { httpsUpgrade } from "./model.ts";
import type { Profile } from "./profile";

type Listener = NonNullable<Parameters<Session["webRequest"]["onBeforeRequest"]>[0]>;
type Routes = { fallback: Listener; hosted: WeakMap<WebContents, Listener> };
const sessions = new WeakMap<Session, Routes>();

// Electron keeps only the last listener. Install once and route by WebContents identity.
function routes(session: Session, fallback: Listener) {
  const existing = sessions.get(session);
  if (existing) return existing;
  const table: Routes = { fallback, hosted: new WeakMap() };
  sessions.set(session, table);
  session.webRequest.onBeforeRequest((request, done) => {
    const hosted = request.webContents && table.hosted.get(request.webContents);
    (hosted ?? table.fallback)(request, done);
  });
  return table;
}

export function registerHosted(session: Session, listener: Listener) {
  // On a dedicated partition even requests without a page (e.g. workers) are hosted.
  const { hosted } = routes(session, listener);
  return (wc: WebContents) => {
    hosted.set(wc, listener);
    wc.once("destroyed", () => hosted.delete(wc));
  };
}

export function filterRequests(
  p: Pick<Profile, "session" | "prefs" | "exemptHosts" | "allowedHttp">,
  activity: WeakMap<WebContents, { onBlock(): void }>,
  upgrades: WeakMap<WebContents, (http: string, secure: string) => void>,
  blocker: () => Blocker | undefined,
) {
  const owner: Listener = (request, done) => {
    const { webContents: wc, url, resourceType } = request;
    if (!/^https?:\/\//i.test(url) || !wc || wc.isDestroyed()) return done({});
    if (resourceType !== "mainFrame") {
      const tab = activity.get(wc);
      const cancel =
        !!tab &&
        shouldBlock(blocker() ?? "unavailable", {
          url,
          resourceType,
          documentUrl: wc.getURL(),
          enabled: p.prefs.blocking,
          exemptHosts: p.exemptHosts,
        });
      if (cancel) tab.onBlock();
      return done({ cancel });
    }
    const start = upgrades.get(wc);
    const redirectURL = start && httpsUpgrade(request, p.prefs.httpsFirst, p.allowedHttp);
    if (redirectURL) start(request.url, redirectURL);
    done(redirectURL ? { redirectURL } : {});
  };
  // Owner rules always handle unregistered pages and workers on an owner partition.
  routes(p.session, owner).fallback = owner;
}
