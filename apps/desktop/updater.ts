import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { EventEmitter } from "node:events";
import { createReadStream, mkdtempSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { AutoUpdater, DownloadItem } from "electron";
import type { Control } from "./control";
import type { Store } from "./store";
import { github, matchesDigest, type RequestUpdate } from "./updates";
import type { VaultCrypto } from "./vault";

type Result = Awaited<ReturnType<ReturnType<typeof github>["latest"]>>;
type Status =
  | Extract<Result, string>
  | "unavailable"
  | "idle"
  | "checking"
  | "downloading"
  | "verifying"
  | "tooLarge"
  | "mismatch"
  | "storage"
  | "interrupted"
  | "install"
  | "ready"
  | "later"
  | "waiting";
export type UpdateState = {
  version: string;
  configured: boolean;
  status: Status;
  percent: number;
  checked: number;
  waitingFor?: "agents" | "downloads" | "both" | "service" | "serviceAndDownloads";
};
type Installer = EventEmitter &
  Pick<AutoUpdater, "setFeedURL" | "checkForUpdates" | "quitAndInstall">;
const key = "githubUpdateToken";
// ponytail: cap each arm64 release DMG at 512 MiB, including streams without Content-Length.
const ceiling = 512 * 1024 * 1024;

export async function prepareUpdate(dmg: string, zip: string) {
  const mount = `${dmg}.mount`;
  const app = join(mount, "Browzer.app");
  const hdiutil = "/usr/bin/hdiutil";
  const detach = ["detach", "-force", mount];
  const run = promisify(execFile);
  // ponytail: bound each tool independently so a timeout still leaves time to detach.
  const options = { timeout: 120_000, killSignal: "SIGKILL" } as const;
  const onExit = () => spawnSync(hdiutil, detach, options);
  process.prependOnceListener("exit", onExit);
  try {
    await run(
      hdiutil,
      ["attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount, dmg],
      options,
    );
    if (!(await lstat(app)).isDirectory()) throw Error("Expected a top-level Browzer.app");
    await run("/usr/bin/ditto", ["-c", "-k", "--keepParent", app, zip], options);
  } finally {
    await run(hdiutil, ["detach", mount], options)
      .catch(() => run(hdiutil, detach, options))
      .finally(() => process.off("exit", onExit));
  }
}

type Downloads = { items: ReadonlyMap<string, Pick<DownloadItem, "getState">> };

export function hasDownloads(regular: Downloads, windows: Iterable<{ profile: Downloads }>) {
  // Pausing leaves an Electron download in the progressing state.
  const active = ({ items }: Downloads) =>
    [...items.values()].some((item) => item.getState() === "progressing");
  // Regular downloads can outlive the last regular window on macOS.
  return active(regular) || [...windows].some(({ profile }) => active(profile));
}

export function updater(
  version: string,
  hidden: boolean,
  store: Pick<Store, "get" | "set">,
  crypto: VaultCrypto,
  installer: Installer,
  request: RequestUpdate,
  prepare: typeof prepareUpdate,
  changed: () => void,
  control: Pick<Control, "canRestart" | "cancelRestart" | "state">,
  downloading: () => boolean,
  closePages: () => Promise<boolean>,
) {
  const enabled = !!version && !hidden;
  const state: UpdateState = {
    version,
    configured: enabled && !!store.get(key),
    status: enabled ? "idle" : "unavailable",
    percent: 0,
    checked: 0,
  };
  let restartId = 0;
  function show(status: Status, percent = 0) {
    if (state.status === "waiting" && status !== "waiting") {
      clearTimeout(retry);
      delete state.waitingFor;
      const id = restartId;
      void control.cancelRestart(() => id === restartId);
    }
    state.status = status;
    state.percent = percent;
    changed();
  }
  let busy = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  if (enabled)
    installer.on("error", () => {
      // Staging handles its own errors. Relaunch can also fail asynchronously.
      if (state.status === "waiting" || state.status === "ready" || state.status === "later")
        show("install");
    });
  async function check(replacement?: string) {
    if (!enabled || busy || state.status === "waiting") return;
    const staged = state.status === "ready" || state.status === "later";
    if (staged && replacement !== "") return;
    busy = true;
    if (!staged) show("checking");
    let dir = "";
    const clean = () => {
      if (dir) rmSync(dir, { recursive: true, force: true });
    };
    let failure: Status = "storage";
    try {
      if (replacement || (state.configured && replacement === undefined)) {
        if (!(await crypto.isAsyncEncryptionAvailable())) return show("storage");
      }
      if (replacement !== undefined) {
        store.set(
          key,
          replacement ? (await crypto.encryptStringAsync(replacement)).toString("base64") : null,
        );
        state.configured = !!replacement;
        if (staged) return changed();
      }
      const bytes = store.get(key);
      const token =
        typeof bytes === "string"
          ? (await crypto.decryptStringAsync(Buffer.from(bytes, "base64"))).result
          : undefined;
      const client = github(request, token);
      const update = await client.latest(version);
      state.checked = Date.now();
      if (typeof update === "string") return show(update);
      if (update.size > ceiling) return show("tooLarge");
      failure = "interrupted";
      show("downloading");
      dir = mkdtempSync(join(tmpdir(), "browzer-update-"));
      process.once("exit", clean);
      const dmg = join(dir, "Browzer.dmg");
      // ponytail: allow roughly another download's worth of space for the local ZIP.
      const { bsize, bavail } = statfsSync(dir);
      if (bsize * bavail < 2 * update.size) return show("install");
      const response = await client.download(update);
      if (typeof response === "string") return show(response);
      if (!response.body) return show("interrupted");
      const hash = createHash("sha256");
      let size = 0;
      const file = await open(dmg, "wx", 0o600);
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value: chunk } = await reader.read();
          if (done) break;
          size += chunk.length;
          if (size > update.size) return show("tooLarge");
          hash.update(chunk);
          await file.writeFile(chunk);
          const percent = Math.floor((size * 100) / update.size);
          if (percent !== state.percent) show("downloading", percent);
        }
      } finally {
        await file.close();
        await reader.cancel().catch(() => {});
      }
      show("verifying");
      if (size !== update.size || !matchesDigest(update, hash.digest("hex")))
        return show("mismatch");
      failure = "install";
      const zip = join(dir, "Browzer.zip");
      await prepare(dmg, zip);
      rmSync(dmg);
      const archive = createHash("sha256");
      const stream = createReadStream(zip);
      for await (const chunk of stream) archive.update(chunk);
      const feed = join(dir, "feed.json");
      const currentRelease = update.version;
      const updateTo = {
        url: pathToFileURL(zip).href,
        sha256: archive.digest("hex"),
        size: stream.bytesRead,
      };
      writeFileSync(
        feed,
        JSON.stringify({ currentRelease, releases: [{ version: currentRelease, updateTo }] }),
      );
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const timeout = setTimeout(reject, 120_000);
      installer.once("update-downloaded", resolve);
      installer.once("update-not-available", reject);
      installer.once("error", reject);
      try {
        installer.setFeedURL({ url: pathToFileURL(feed).href, serverType: "json" });
        installer.checkForUpdates();
        await promise;
      } finally {
        installer.off("update-downloaded", resolve);
        installer.off("update-not-available", reject);
        installer.off("error", reject);
        clearTimeout(timeout);
      }
      show("ready");
    } catch {
      show(failure);
    } finally {
      busy = false;
      process.off("exit", clean);
      clean();
    }
  }
  async function restart() {
    if (state.status !== "ready" && state.status !== "later") return;
    const id = ++restartId;
    show("waiting");
    async function attempt() {
      const allowed = await control.canRestart({ allowDisconnected: true }).catch(() => undefined);
      if (id !== restartId || state.status !== "waiting") return;
      const downloads = downloading();
      if (!allowed || downloads) {
        if (allowed) state.waitingFor = "downloads";
        else if (allowed === undefined || control.state(false).status === "starting")
          state.waitingFor = downloads ? "serviceAndDownloads" : "service";
        else state.waitingFor = downloads ? "both" : "agents";
        retry = setTimeout(attempt, 15_000);
        changed();
      } else {
        if (state.waitingFor) {
          delete state.waitingFor;
          changed();
        }
        try {
          const closed = await closePages();
          if (id !== restartId || state.status !== "waiting") return changed();
          if (!closed) return show("ready");
          installer.quitAndInstall();
        } catch {
          show("install");
        }
      }
    }
    await attempt();
  }
  function later() {
    if (state.status === "waiting" || state.status === "ready") show("later");
  }
  return { state, check, restart, later };
}
