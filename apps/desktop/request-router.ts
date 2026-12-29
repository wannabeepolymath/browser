import type { Session, WebContents } from "electron";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { type Blocker, shouldBlock } from "./blocking.ts";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { httpsUpgrade } from "./model.ts";
import type { Profile } from "./profile";

type Listener = NonNullable<Parameters<Session["webRequest"]["onBeforeRequest"]>[0]>;
export type PageHandlers = {
  check: NonNullable<Parameters<Session["setPermissionCheckHandler"]>[0]>;
  request: NonNullable<Parameters<Session["setPermissionRequestHandler"]>[0]>;
  headers: NonNullable<Parameters<Session["webRequest"]["onHeadersReceived"]>[0]>;
  download: (event: Electron.Event, item: Electron.DownloadItem, wc: WebContents) => void;
};
type Routes = {
  fallback: Listener;
  owner?: PageHandlers;
  hosted: WeakMap<WebContents, { listener: Listener; handlers: PageHandlers | undefined }>;
};
const sessions = new WeakMap<Session, Routes>();

// Electron keeps only the last listener. Install once and route by WebContents identity.
function routes(session: Session, fallback: Listener) {
  const existing = sessions.get(session);
  if (existing) return existing;
  const table: Routes = { fallback, hosted: new WeakMap() };
  sessions.set(session, table);
  session.webRequest.onBeforeRequest((request, done) => {
    const hosted = request.webContents && table.hosted.get(request.webContents);
    (hosted?.listener ?? table.fallback)(request, done);
  });
  return table;
}

// Register once in either order. Calls without a page belong to the owner.
export function ownerHandlers(session: Session) {
  const table = routes(session, (_, done) => done({}));
  if (table.owner) return table.owner;
  const owner: PageHandlers = {
    check: () => false,
    request: (_, __, done) => done(false),
    headers: (_, done) => done({}),
    download: (event) => event.preventDefault(),
  };
  table.owner = owner;
  const forPage = (wc: WebContents | null | undefined) =>
    (wc && table.hosted.get(wc)?.handlers) ?? owner;
  session.setPermissionCheckHandler((wc, ...args) => forPage(wc).check(wc, ...args));
  session.setPermissionRequestHandler((wc, ...args) => forPage(wc).request(wc, ...args));
  session.webRequest.onHeadersReceived((details, done) =>
    forPage(details.webContents).headers(details, done),
  );
  session.on("will-download", (event, item, wc) => forPage(wc).download(event, item, wc));
  return owner;
}

export function registerHosted(session: Session, listener: Listener) {
  // On a dedicated partition even requests without a page (e.g. workers) are hosted.
  const { hosted } = routes(session, listener);
  return (wc: WebContents, handlers?: PageHandlers) => {
    hosted.set(wc, { listener, handlers });
    wc.once("destroyed", () => hosted.delete(wc));
  };
}

export function filterRequests(
  p: Pick<Profile, "session" | "prefs" | "exemptHosts" | "allowedHttp">,
  activity: WeakMap<WebContents, { onBlock(): void }>,
  upgrades: WeakMap<WebContents, (http: string, secure: string) => void>,
  blocker: () => Blocker | undefined,
  session = p.session,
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
  routes(session, owner).fallback = owner;
}
