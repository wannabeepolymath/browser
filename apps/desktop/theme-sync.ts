import { type Pack, pack, resolveLook, sharePack } from "./appearance";
import type { Preferences } from "./model";
import type { Store } from "./store";
import { publish, readSnapshot, snapshot } from "./theme-files";

type Device = { prefs: Preferences; store: Pick<Store, "get" | "set"> };
export function portableLook(p: Preferences) {
  const look = p.appearance ?? {};
  return sharePack.parse(
    pack(
      !look.layout && p.layout === "horizontal"
        ? { ...look, layout: resolveLook(p, "").arrangement }
        : look,
      p.theme,
    ),
  );
}
function same(a: Pack, b: Pack) {
  return a.mode === b.mode && JSON.stringify(a.appearance) === JSON.stringify(b.appearance);
}

// The stored baseline is the last copy both sides agreed on. Never guess which
// edits to discard if the folder and the profile both changed while offline.
export class ThemeSync {
  status: "off" | "synced" | "offline" | "conflict" = "off";
  private generation = 0;
  private timer?: ReturnType<typeof setInterval>;
  private pending: Promise<void> = Promise.resolve();
  private readonly device: Device;
  private readonly refresh: () => void;
  constructor(device: Device, refresh: () => void) {
    this.device = device;
    this.refresh = refresh;
  }
  start() {
    if (!this.device.store.get("syncEnabled")) return;
    void this.check();
    this.watch();
  }
  private watch() {
    clearInterval(this.timer);
    this.timer = setInterval(() => void this.check(), 5000);
    this.timer.unref();
  }
  stop() {
    this.generation++;
    clearInterval(this.timer);
  }
  disable() {
    this.stop();
    this.device.store.set("syncEnabled", false);
    this.device.store.set("syncBase", null);
    this.status = "off";
  }
  async enable() {
    this.stop();
    this.device.store.set("syncEnabled", true);
    this.watch();
    await this.check();
  }
  check() {
    const token = this.generation;
    this.pending = this.pending.then(async () => {
      if (token !== this.generation) return;
      const { store } = this.device;
      const folder = store.get("themeFolder");
      const base = snapshot.safeParse(store.get("syncBase")).data;
      if (typeof folder !== "string" || !store.get("syncEnabled")) return;
      const current = () => token === this.generation && store.get("themeFolder") === folder;
      const report = (status: typeof this.status) => {
        if (current() && status !== this.status) {
          this.status = status;
          this.refresh();
        }
      };
      try {
        // A missing file is safe to initialize only on first pairing.
        const read = async () =>
          readSnapshot(folder).catch((e) => {
            if (!base && e.code === "ENOENT") return undefined;
            throw e;
          });
        let other = await read();
        if (!current()) return;
        const local = portableLook(this.device.prefs);
        if (other && same(other, local)) {
          if (
            !base ||
            !same(local, base) ||
            (other.previous.length && other.revision !== base.revision)
          )
            store.set("syncBase", other);
          report("synced");
          return;
        }
        // Cloud folders can reconcile two independent writes after both succeeded.
        // A sibling revision must never silently replace this device's work.
        if (
          other &&
          base &&
          other.revision !== base.revision &&
          !other.previous.includes(base.revision)
        )
          return report("conflict");
        if (other && base && same(local, base)) {
          const p = this.device.prefs;
          const { workspaces, wallpaper } = p.appearance ?? {};
          p.appearance = { ...other.appearance, workspaces, wallpaper };
          p.theme = other.mode;
          p.layout = other.appearance.layout?.tabs === "Top" ? "horizontal" : "vertical";
          store.set("prefs", p);
          store.set("syncBase", other);
          this.refresh();
        } else if (!other || other.revision === base?.revision) {
          // The same colors can represent a newer, deliberate revert on another device.
          const prior = other;
          other = await read();
          if (!current()) return;
          if (other?.revision !== prior?.revision) return report("conflict");
          const copy = await publish(folder, local, current, other ?? null);
          if (current()) store.set("syncBase", copy);
        } else return report("conflict");
        report("synced");
      } catch {
        report("offline");
      }
    });
    return this.pending;
  }
}
