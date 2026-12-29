import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { app, type DownloadItem, session, shell, type WebContents } from "electron";
import { decision, type Right, requested, sameOrigin, sameSite, type Transfer } from "./contract";
import { filePath } from "./download";
import { defaults, internal, newId, pages, preferences, web } from "./model";
import { ownerHandlers } from "./request-router";
import { Store } from "./store";
export class Profile {
  readonly allowedHttp = new Set<string>();
  readonly exemptHosts: Set<string>;
  store: Store;
  session: Electron.Session;
  prefs;
  folder: string;
  items = new Map<string, DownloadItem>();
  constructor(
    readonly privateMode: boolean,
    refresh: () => void,
    ask: (wc: WebContents, needs: Right[], done: (allowed: boolean) => void) => void,
  ) {
    this.store = new Store(
      privateMode ? ":memory:" : join(app.getPath("userData"), "browser.sqlite"),
    );
    this.session = session.fromPartition(privateMode ? newId() : "persist:pages");
    const { store, session: ses } = this;
    // Some sites mistake any Electron browser for their own desktop client.
    ses.setUserAgent(ses.getUserAgent().replace(/ Electron\/\S+/, ""));
    this.prefs = preferences.safeParse(store.get("prefs")).data ?? { ...defaults };
    const hosts = store.get("exemptHosts");
    this.exemptHosts = new Set(Array.isArray(hosts) ? hosts : []);
    this.folder = String(store.get("folder") ?? app.getPath("downloads"));
    // The empty document gives each internal page a real navigation entry. Only chrome draws its controls.
    ses.protocol.handle("browzer", ({ url }) =>
      internal(url)
        ? new Response(`<title>${pages[url]}</title>`, {
            headers: {
              "Content-Type": "text/html",
              "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
            },
          })
        : new Response(null, { status: 404 }),
    );
    const owner = ownerHandlers(ses);
    owner.check = (wc, kind, origin, details) => {
      if (!wc || wc.isDestroyed() || !sameSite(wc.getURL(), origin, details.isMainFrame))
        return false;
      return (
        decision(
          store.grants,
          new URL(origin).origin,
          requested(kind, details.mediaType ? [details.mediaType] : []),
        ) === "allow"
      );
    };
    owner.request = (wc, kind, done, details) => {
      const needs = requested(kind, "mediaTypes" in details ? details.mediaTypes : []);
      if (
        !wc ||
        wc.isDestroyed() ||
        !sameSite(wc.getURL(), details.requestingUrl, details.isMainFrame) ||
        !needs.length
      )
        return done(false);
      ask(wc, needs, done);
    };
    owner.download = (event, item, wc) => {
      if (!wc || wc.isDestroyed() || (!web(wc.getURL()) && !web(item.getURL())))
        return event.preventDefault();
      // Browser-initiated downloads can have no initiating origin.
      const origin = item.getInitiatorOrigin();
      if (origin && !sameOrigin(wc.getURL(), origin)) return event.preventDefault();
      const path = filePath(
        this.folder,
        item.getFilename(),
        (p) => existsSync(p) || [...this.items.values()].some((d) => d.getSavePath() === p),
      );
      item.setSavePath(path);
      const id = newId();
      this.items.set(id, item);
      const update = (state: string) => {
        const transfer: Transfer = {
          id,
          path,
          name: basename(path),
          state,
          received: item.getReceivedBytes(),
          total: item.getTotalBytes(),
        };
        store.transfer(transfer);
        refresh();
      };
      item.on("updated", (_, state) => update(item.isPaused() ? "paused" : state));
      item.once("done", (_, state) => {
        this.items.delete(id);
        update(state);
      });
      update("progressing");
    };
  }
  download(id: string, op: "pause" | "resume" | "cancel" | "show") {
    if (op === "show") {
      const d = this.store.downloads.find((d) => d.id === id && d.state === "completed");
      if (d) shell.showItemInFolder(d.path);
    } else this.items.get(id)?.[op]();
  }
}
