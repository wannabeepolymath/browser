import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { app, type DownloadItem, session, shell, type WebContents } from "electron";
import type { Blocker } from "./blocking";
import {
  decision,
  id,
  type Right,
  requested,
  sameOrigin,
  sameSite,
  type Transfer,
} from "./contract";
import { filePath } from "./download";
import { defaults, internal, newId, pages, preferences, type Space, web } from "./model";
import { filterRequests, ownerHandlers } from "./request-router";
import { Store } from "./store";
export class Profile {
  readonly allowedHttp = new Set<string>();
  readonly exemptHosts: Set<string>;
  store: Store;
  session: Electron.Session;
  prefs;
  folder: string;
  items = new Map<string, DownloadItem>();
  private readonly partitions = new Set<string>();
  private readonly sessions = new Map<string, Electron.Session>();
  readonly clearing = new Set<Promise<void>>();
  constructor(
    readonly privateMode: boolean,
    private refresh: () => void,
    private ask: (wc: WebContents, needs: Right[], done: (allowed: boolean) => void) => void,
    private network: {
      activity: WeakMap<WebContents, { onBlock(): void; downloads: number }>;
      upgrades: WeakMap<WebContents, (http: string, secure: string) => void>;
      blocker: () => Blocker | undefined;
    },
  ) {
    this.store = new Store(
      privateMode ? ":memory:" : join(app.getPath("userData"), "browser.sqlite"),
    );
    const { store } = this;
    this.prefs = preferences.safeParse(store.get("prefs")).data ?? { ...defaults };
    const hosts = store.get("exemptHosts");
    this.exemptHosts = new Set(Array.isArray(hosts) ? hosts : []);
    this.folder = String(store.get("folder") ?? app.getPath("downloads"));
    // Closed windows and fresh starts can drop the session snapshot before a clear.
    const saved = store.get("spacePartitions");
    if (Array.isArray(saved))
      for (const key of saved) if (id.safeParse(key).success) this.partitions.add(key);
    this.session = this.configure(privateMode ? newId() : "persist:pages");
  }
  pageSession(space: Space) {
    if (this.privateMode || !space.separateLogins) return this.session;
    if (!this.partitions.has(space.id)) {
      this.store.set("spacePartitions", [...this.partitions, space.id]);
      this.partitions.add(space.id);
    }
    return this.spaceSession(space.id);
  }
  canUsePasswords(ses: Electron.Session) {
    return !this.privateMode && ses === this.session;
  }
  private spaceSession(key: string) {
    let ses = this.sessions.get(key);
    if (!ses) {
      ses = this.configure(`persist:space-${key}`);
      this.sessions.set(key, ses);
    }
    return ses;
  }
  private async clear(ses: Electron.Session) {
    const pending = ses.clearData();
    this.clearing.add(pending);
    try {
      await pending;
    } finally {
      this.clearing.delete(pending);
    }
  }
  async clearData(open: Space[], mode: "all" | "orphans" = "all") {
    const live = new Set(open.map((space) => space.id));
    const pending = mode === "all" ? [this.clear(this.session)] : [];
    for (const id of this.partitions) {
      if (!live.has(id)) pending.push(this.deletePartition({ id }));
      else if (mode === "all") pending.push(this.clear(this.spaceSession(id)));
    }
    await Promise.all(pending);
  }
  async deletePartition(space: Pick<Space, "id">) {
    if (!this.partitions.has(space.id)) return;
    await this.clear(this.spaceSession(space.id));
    this.store.set(
      "spacePartitions",
      [...this.partitions].filter((id) => id !== space.id),
    );
    this.sessions.delete(space.id);
    this.partitions.delete(space.id);
  }
  private configure(name: string) {
    const ses = session.fromPartition(name);
    const { store, ask, refresh, network } = this;
    // Some sites mistake any Electron browser for their own desktop client.
    ses.setUserAgent(ses.getUserAgent().replace(/ Electron\/\S+/, ""));
    filterRequests(this, network.activity, network.upgrades, network.blocker, ses);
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
      const usage = network.activity.get(wc);
      if (!this.privateMode && usage && !event.defaultPrevented) {
        usage.downloads++;
        item.once("done", () => usage.downloads--);
      }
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
    return ses;
  }
  download(id: string, op: "pause" | "resume" | "cancel" | "show") {
    if (op === "show") {
      const d = this.store.downloads.find((d) => d.id === id && d.state === "completed");
      if (d) shell.showItemInFolder(d.path);
    } else this.items.get(id)?.[op]();
  }
}
