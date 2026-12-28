import { createHash } from "node:crypto";
import type { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AutoUpdater } from "electron";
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
};
type Installer = EventEmitter &
  Pick<AutoUpdater, "setFeedURL" | "checkForUpdates" | "quitAndInstall">;
const key = "githubUpdateToken";
// ponytail: cap each arm64 release ZIP at 512 MiB, including streams without Content-Length.
const ceiling = 512 * 1024 * 1024;

export function updater(
  version: string,
  hidden: boolean,
  store: Pick<Store, "get" | "set">,
  crypto: VaultCrypto,
  installer: Installer,
  request: RequestUpdate,
  changed: () => void,
  canRestart: () => Promise<boolean> = async () => true,
  cancelRestart: () => Promise<void> = async () => {},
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
      void cancelRestart().catch(() => {});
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
      if (state.status === "waiting") show("install");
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
      const zip = join(dir, "Browzer.zip");
      const response = await client.download(update);
      if (typeof response === "string") return show(response);
      if (!response.body) return show("interrupted");
      const hash = createHash("sha256");
      let size = 0;
      const file = await open(zip, "wx", 0o600);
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
      const sha256 = hash.digest("hex");
      if (size !== update.size || !matchesDigest(update, sha256)) return show("mismatch");
      failure = "install";
      const feed = join(dir, "feed.json");
      const currentRelease = update.version;
      const updateTo = { url: pathToFileURL(zip).href, sha256, size };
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
      const allowed = await canRestart().catch(() => false);
      if (id !== restartId || state.status !== "waiting") return;
      if (!allowed) retry = setTimeout(attempt, 15_000);
      else {
        try {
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
