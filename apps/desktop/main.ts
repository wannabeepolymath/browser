import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join } from "node:path";
import { connect, defaultSocketPath } from "@browzer/sdk";
import {
  app,
  autoUpdater,
  BrowserWindow,
  ClipboardItem,
  clipboard,
  dialog,
  type MenuItemConstructorOptions as Item,
  ipcMain,
  Menu,
  Notification,
  powerMonitor,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  systemPreferences,
  type WebContents,
  WebContentsView,
} from "electron";
import { moveData } from "../../packages/storage/rename";
import { agentNoticeOptions } from "./agent-appearance";
import { sidebarTasks } from "./agent-model";
import { layout as layoutSchema, resolveLook } from "./appearance";
import { applyFilterRules, type Blocker, loadBlocker } from "./blocking";
import { CodexChat, desktopLauncher } from "./chat/codex";
import { discoverAgents } from "./chat/discovery";
import { ChatHistory } from "./chat/history";
import { ChatHost, readerUnavailable } from "./chat/host";
import {
  type Action,
  action,
  agentAction,
  type Capture,
  type Command,
  canCapture,
  canImport,
  canPictureInPicture,
  captureFits,
  captureName,
  chromeURL,
  decision,
  fillProbe,
  id,
  loginAnswer,
  loginMessage,
  type Prompt,
  pictureInPictureTarget,
  promptDelay,
  query,
  type Right,
  remote,
  type Signal,
  type State,
  sameOrigin,
  takeoverTarget,
  trusted,
  updateAction,
  verificationTarget,
} from "./contract";
import { Control } from "./control";
import { filePath } from "./download";
import { browserImport, type FolderChoice } from "./import";
import { closeInOrder, closeOlderTabs, handleUnload } from "./leave";
import {
  answerLogin,
  type Binding,
  type FillAccounts,
  fillAccounts,
  fillLogin,
  type LoginOffer,
  loginOrigin,
  offerLogin,
  type PendingLogin,
  pendingLogins,
} from "./login";
import { changeMemory, readMemory } from "./memory";
import { menus, translateLabel, updateRecent } from "./menus";
import {
  canContinueHttp,
  canExempt,
  canPair,
  canPeek,
  canSleep,
  destination,
  external,
  frameAllowed,
  home,
  httpsFallback,
  incomingLink,
  internal,
  moveDestination,
  newId,
  newWindow,
  pages,
  peekBar,
  peekInset,
  resolve,
  restore,
  snapshot,
  type Tab,
  Tabs,
  tab,
  tabList,
  type WindowState,
  web,
} from "./model";
import { createInbox, type Mode, type Notice, notifications } from "./notify";
import { productName as storageName } from "./package.json";
import { passwordSmoke, passwordsHandler, readPasswordFile, writePasswordFile } from "./passwords";
import { Profile } from "./profile";
import { openProject } from "./projects";
import { clock } from "./routines";
import { clearTaskFolders, runTask, stopSession } from "./runner";
import { SavedTasks } from "./saved-tasks";
import { servicePaths } from "./service-paths";
import { applySiteAppearance, readerCSS } from "./site-appearance";
import { strongPassword } from "./strong-password";
import { manageThemes, restoreIcon, selectWallpaper } from "./theme-service";
import { ThemeSync } from "./theme-sync";
import {
  canTranslate,
  runTranslation,
  translatePage,
  translationCode,
  translationPath,
} from "./translate";
import { updateMessage } from "./update-message";
import { hasDownloads, prepareUpdate, updater } from "./updater";
import { confirmUpload } from "./upload";
import { openVault, type Vault, type VaultCrypto, vaultOrigin } from "./vault";
import { desktopVersion } from "./version";

delete process.env.BROWZER_CONTROL_TOKEN;
const hidden = process.env.BROWZER_SMOKE_DIR;
const spaceSmoke = hidden && !app.isPackaged && process.env.BROWZER_SPACE_CAPTURES;
// Keep the native page inside the same frame as the toolbar (--frame in style.css).
const pageInset = 8;
if (hidden) {
  if (process.platform === "darwin") {
    app.setActivationPolicy("accessory");
    app.dock?.hide();
  }
  for (const path of ["userData", "sessionData", "downloads", "crashDumps"] as const)
    app.setPath(path, hidden);
  process.on("uncaughtException", (error) => {
    console.error(error);
    app.exit(1);
  });
} else {
  const root = app.getPath("appData");
  const profile = join(root, "Browzer");
  moveData(join(root, storageName), profile);
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  app.setPath("userData", profile);
  app.setPath("sessionData", profile);
}
app.enableSandbox();
app.commandLine.appendSwitch("disable-background-networking");
protocol.registerSchemesAsPrivileged([
  { scheme: "browzer", privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
const secure = {
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  webSecurity: true,
  webviewTag: false,
};
const windows = new Set<Shell>();
const closingChats = new Set<Promise<void>>();
const defaultRequests: string[] = [];
function missingWebScheme() {
  return ["http", "https"].find((scheme) => !app.isDefaultProtocolClient(scheme));
}
let regular: Profile;
let themeSync: ThemeSync;
let chatHistory: ChatHistory;
let inbox: ReturnType<typeof createInbox>;
let updates: ReturnType<typeof updater>;
function updateChanged() {
  const item = Menu.getApplicationMenu()?.getMenuItemById("checkUpdates");
  if (item) item.sublabel = updateMessage(updates.state);
  for (const w of windows) {
    // An installer error or Later can leave an approved window without views.
    if (
      !checkingQuit &&
      !quitting &&
      !w.views.size &&
      ["later", "install"].includes(updates.state.status)
    ) {
      for (const tab of w.tabs.all) if (!tab.asleep) w.attach(tab);
    }
    if (w.tabs.active.url === "browzer://settings/") w.paint();
  }
}
let connections: State["connections"];
let quitting = false;
let savedTasks: SavedTasks;
const socketPath = hidden ? join(hidden, "agents", "browzer.sock") : defaultSocketPath();
function agentPath() {
  return hidden
    ? join(hidden, "bin")
    : `${process.env.PATH}:${join(app.getPath("home"), ".local/bin")}:/opt/homebrew/bin:/usr/local/bin`;
}
const control = new Control(
  app.getAppPath(),
  () => {
    const { centre, status } = control.state(true);
    if (centre) void savedTasks.observe(status, centre.emergencyStopped, centre.cards);
    if (centre && status === "connected") {
      savedTasks.archiveFinished(centre, (id) => void control.act(["display", "archive", id]));
      // Track every transition so an old result cannot replay when its quiet id expires.
      inbox.record(notify(centre).filter((event) => !savedTasks.isScheduled(event.taskId)));
    }
    refresh();
  },
  socketPath,
  app.getPath("downloads"),
  app.isPackaged ? process.resourcesPath : undefined,
  () => regular.session,
  () => regular.prefs.agentPreset,
  () => regular.store,
);
let mode: Mode = "needed";
const records: Notice[] = [];
const notify = notifications({
  now: Date.now,
  mode: () => mode,
  // ponytail: count the whole focused list as visible. Track card intersections
  // if users need alerts for filtered or scrolled-away tasks.
  watching: (id) =>
    savedTasks.isScheduled(id) ||
    [...windows].some(
      (w) =>
        w.win.isFocused() &&
        w.tabs.active.url === "browzer://agents/" &&
        (!w.watchingTask || w.watchingTask === id),
    ),
  schedule: hidden ? (flush) => Object.assign(app, { flushNotifications: flush }) : setTimeout,
  show: hidden
    ? (notice) => records.push(notice)
    : ({ title, body, taskId }) => {
        const notice = new Notification({
          title,
          body,
          ...agentNoticeOptions(regular.prefs.agentAppearance),
        });
        notice.once("click", () => {
          const w = focused() ?? new Shell();
          w.reveal = { taskId, token: newId() };
          w.run("agents");
          w.win.show();
        });
        notice.show();
      },
});
let popup: ReturnType<typeof menus>;
const focused = () => [...windows].find((w) => w.win.isFocused()) ?? [...windows].at(-1);
function syncRecent() {
  updateRecent(focused()?.recent ?? []);
}
function updateTranslate() {
  const item = Menu.getApplicationMenu()?.getMenuItemById("translate");
  const w = focused();
  if (item) {
    item.label = w?.translationLabel ?? translateLabel;
    item.enabled = !!w && canTranslate(w.front.url, w.profile.privateMode);
  }
}
function updateTakeover() {
  const w = focused();
  const view = control.preview.current;
  const item = Menu.getApplicationMenu()?.getMenuItemById("takeover");
  if (item) item.enabled = takeoverTarget(view, w, w?.takeoverTab);
  return item?.enabled ? view : undefined;
}
app.on("browser-window-focus", updateTakeover);
function save() {
  const data = [...windows]
    .filter((w) => !w.profile.privateMode)
    .map((w) => snapshot(w.tabs.state));
  regular.store.set("session", data);
}
function refresh() {
  for (const w of windows) w.paint();
}
const activity = new WeakMap<
  WebContents,
  {
    typed: boolean;
    media: boolean;
    downloads: number;
    silentSince: number;
    blocked: number;
    onBlock(): void;
  }
>();
let blocker: Blocker | undefined;
let bundled: Blocker = "unavailable";
let filterRules = "";
const upgrades = new WeakMap<WebContents, (http: string, secure: string) => void>();
function profile(privateMode: boolean) {
  return new Profile(
    privateMode,
    refresh,
    (wc, needs, done) => {
      const w = [...windows].find((w) => w.page === wc);
      if (!w || w.displayed !== wc) return done(false);
      w.ask(needs, (allowed) => {
        const usage = activity.get(wc);
        // ponytail: protect the whole document after a grant. Use track lifetimes when Electron exposes them.
        if (allowed && usage && (needs.includes("camera") || needs.includes("microphone")))
          usage.media = true;
        done(allowed);
      });
    },
    { activity, upgrades, blocker: () => blocker },
  );
}

function sleepTabs(now = Date.now()) {
  for (const w of windows) w.sleepTabs(now);
}

const generations = new WeakMap<WebContents, number>();
function nextGeneration(wc: WebContents) {
  const generation = (generations.get(wc) ?? 0) + 1;
  generations.set(wc, generation);
  return generation;
}

function fillOrigin(w: Shell) {
  const wc = w.page;
  if (w.displayed !== wc) return;
  if (
    !wc ||
    wc.isDestroyed() ||
    !w.profile.canUsePasswords(wc.session) ||
    w.front.crashed ||
    w.front.error
  )
    return;
  const frame = wc.mainFrame;
  if (frame.isDestroyed() || frame.detached) return;
  return loginOrigin({
    kind: "owner",
    privateMode: false,
    isMainFrame: true,
    pageUrl: wc.getURL(),
    frameOrigin: frame.origin,
  });
}

const canGenerate = new WeakSet<WebContents>();
function hasLogin(w: Shell) {
  const origin = fillOrigin(w);
  if (!origin) return false;
  try {
    return (w.page && canGenerate.has(w.page)) || passwordAccess(w, () => false).vault.has(origin);
  } catch {
    return false;
  }
}

// Each request has its own reply channel, shared only with the captured top frame.
function requestFrame(
  wc: WebContents,
  frame: Electron.WebFrameMain,
  channel: string,
  ...args: unknown[]
) {
  return new Promise<unknown>((resolve) => {
    const { ipc } = wc;
    const reply = `fill-reply-${newId()}`;
    function finish(result: unknown) {
      clearTimeout(timeout);
      ipc.off(reply, receive);
      resolve(result);
    }
    function receive(event: Electron.IpcMainEvent, value: unknown) {
      if (event.senderFrame === frame) finish(value);
    }
    const timeout = setTimeout(() => finish(undefined), 1000);
    ipc.on(reply, receive);
    try {
      frame.send(channel, reply, ...args);
    } catch {
      finish(undefined);
    }
  });
}

function leaveSite(win: BrowserWindow) {
  if (hidden) {
    const smoke = app as { leaveQuestions?: number };
    smoke.leaveQuestions = (smoke.leaveQuestions ?? 0) + 1;
    try {
      return readFileSync(join(hidden, "leave-site"), "utf8").trim() !== "Stay";
    } catch {
      return true;
    }
  }
  return (
    dialog.showMessageBoxSync(win, {
      type: "question",
      title: "Leave site?",
      message: "Changes you made may not be saved.",
      buttons: ["Leave", "Stay"],
      defaultId: 1,
      cancelId: 1,
    }) === 0
  );
}

async function togglePictureInPicture(select: typeof pictureInPictureTarget) {
  const target = select(document.pictureInPictureElement, document.querySelectorAll("video"));
  if (!target) return false;
  if (target === "exit") await document.exitPictureInPicture();
  else await target.requestPictureInPicture();
  return true;
}

// Runs in an isolated world only for an attached Send. Never stringify a Selection:
// Chromium can include selected input values. Read only rendered, non-field text nodes.
function readChatPage(mode: "page" | "reader" | "whole") {
  const selected = mode === "whole" ? null : document.getSelection();
  if (mode === "reader") {
    if (!selected) throw Error("Selection unavailable");
    if (selected.isCollapsed) return "";
  }
  const range = selected && !selected.isCollapsed ? selected.getRangeAt(0) : null;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const fields =
    'input,textarea,select,output,[contenteditable],[role~="textbox" i],[role~="searchbox" i],[role~="combobox" i],[role~="spinbutton" i]';
  let text = "";
  while (text.length <= 24000 && walker.nextNode()) {
    const node = walker.currentNode;
    const el = node.parentElement;
    if (
      !el ||
      el.closest(fields) ||
      !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
    )
      continue;
    if (range && !range.intersectsNode(node)) continue;
    const part = (node.nodeValue ?? "")
      .slice(
        range?.startContainer === node ? range.startOffset : 0,
        range?.endContainer === node ? range.endOffset : undefined,
      )
      .trim();
    if (part) text += (text ? "\n" : "") + part.slice(0, 24001);
  }
  if (range && !text) throw Error("Selection unavailable");
  if (mode === "reader") return text;
  return {
    url: location.href,
    title: document.title,
    selection: range ? text : "",
    text: range ? "" : text,
  };
}

declare const READER_CODE: string;
const articles = new Map<string, string>();
function readerSession() {
  const ses = session.fromPartition("reader", { cache: false });
  ses.protocol.handle("article", ({ url }) => {
    const html = articles.get(url);
    articles.delete(url);
    if (!html) return new Response(null, { status: 404 });
    return new Response(html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "sandbox; default-src 'none'; script-src 'none'; img-src http: https:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "no-store",
      },
    });
  });
  ses.webRequest.onBeforeRequest(({ url, resourceType }, done) =>
    done({
      cancel: !(articles.has(url) || (resourceType === "image" && web(url))),
    }),
  );
  ses.webRequest.onHeadersReceived(({ responseHeaders }, done) => {
    const headers = responseHeaders ?? {};
    for (const key in headers) if (key.toLowerCase() === "set-cookie") delete headers[key];
    done({ responseHeaders: headers });
  });
  ses.setPermissionCheckHandler(() => false);
  ses.setPermissionRequestHandler((_, __, done) => done(false));
  ses.on("will-download", (e) => e.preventDefault());
  return ses;
}
let reading: Electron.Session;
type Reader = {
  ready?: boolean;
  translated?: boolean;
  view?: WebContentsView;
  style?: string;
  key?: string;
};

class Shell {
  chat: ChatHost;
  win: BrowserWindow;
  tabs: Tabs;
  profile: Profile;
  views = new Map<string, WebContentsView>();
  histories = new WeakMap<Tab, Electron.RestoreOptions>();
  visible: WebContentsView | undefined;
  attached: WebContentsView[] = [];
  bounds = { x: 0, y: 0, inset: pageInset, bottom: pageInset };
  pending: {
    readyAt: number;
    prompt: Prompt;
    wc: WebContents;
    done: (ok: boolean) => void;
  } | null = null;
  login:
    | {
        binding: Binding;
        pending: ReturnType<typeof pendingLogins<PendingLogin>>;
        offer?: LoginOffer;
        timer: NodeJS.Timeout;
      }
    | undefined;
  clearLogin() {
    if (!this.login) return;
    clearTimeout(this.login.timer);
    this.login.pending.discard(this.login.binding);
    this.login = undefined;
  }
  fillRow: State["fill"];
  picker?: {
    binding: Binding;
    frame: Electron.WebFrameMain;
    pending: ReturnType<typeof pendingLogins<FillAccounts>>;
    token?: string;
    strong?: string;
    timer: NodeJS.Timeout;
  };
  clearFill(reason?: "stale" | "none" | "unavailable") {
    if (this.picker) {
      clearTimeout(this.picker.timer);
      this.picker.pending.discard(this.picker.binding);
      delete this.picker;
    }
    this.fillRow = reason;
  }
  async fill(choice: string) {
    if (choice === "dismiss") {
      this.clearFill();
      return this.paint();
    }
    const wc = this.page;
    const origin = fillOrigin(this);
    if (!wc || !origin || this.pending || !windows.has(this)) return;
    if (choice === "open") {
      if (!hasLogin(this)) return;
      this.clearFill();
      const binding = {
        windowId: this.win.id,
        tabId: this.front.id,
        origin,
        generation: nextGeneration(wc),
      };
      const timer = setTimeout(() => {
        this.clearFill("stale");
        this.paint();
      }, 30000);
      this.picker = {
        binding,
        frame: wc.mainFrame,
        pending: pendingLogins<FillAccounts>(Date.now),
        timer,
      };
    }
    const picker = this.picker;
    if (!picker) return;
    const { binding, frame, pending } = picker;
    const current = () =>
      this.picker === picker &&
      windows.has(this) &&
      !this.pending &&
      this.front.id === binding.tabId &&
      this.page === wc &&
      generations.get(wc) === binding.generation &&
      fillOrigin(this) === binding.origin &&
      wc.mainFrame === frame;
    const finish = (reason?: "stale" | "none" | "unavailable") => {
      if (this.picker !== picker) return;
      this.clearFill(reason);
      this.paint();
    };
    try {
      const { vault, auth } = passwordAccess(this, current);
      if (choice === "open") {
        const probe = fillProbe.safeParse(await requestFrame(wc, frame, "fill-probe"));
        if (!current()) return finish("stale");
        if (!probe.success) return finish("none");
        const { token, length } = probe.data;
        picker.token = token;
        if (length !== undefined) {
          const password = strongPassword(length);
          if (!password) return finish("none");
          picker.strong = password;
          this.fillRow = { generate: token };
          return this.paint();
        }
        const accounts = await fillAccounts({ vault, pending }, binding, probe.data.otp);
        if (!current()) return finish("stale");
        if (!accounts.length) return finish(probe.data.otp ? "none" : "unavailable");
        this.fillRow = accounts;
        return this.paint();
      }
      if (
        !picker.token ||
        !(picker.strong
          ? this.fillRow && choice === picker.token
          : Array.isArray(this.fillRow) && this.fillRow.some((a) => a.id === choice))
      )
        return;
      if (!current()) return finish("stale");
      this.fillRow = undefined;
      const login = picker.strong
        ? { password: picker.strong }
        : await fillLogin({ vault, pending }, choice, binding, current, {
            enabled: this.profile.store.fillTouchID,
            auth,
          });
      if (!current()) return finish("stale");
      if ("error" in login) return finish(login.error === "unavailable" ? "unavailable" : "stale");
      const result = await requestFrame(wc, frame, "fill-release", picker.token, login);
      finish(result === "filled" ? undefined : "stale");
    } catch {
      finish("unavailable");
    }
  }
  find = "";
  findRequest: { wc: WebContents; id: number; result?: State["findResult"] } | undefined;
  watchingTask: string | null = null;
  reveal: State["agents"]["reveal"];
  approvalList = "";
  filterResult: Omit<NonNullable<State["filterRules"]>, "text"> = { result: "" };
  previewKey = "";
  private paletteCapture: symbol | undefined;
  takeoverTab: string | null = null;
  approveAfter = Infinity;
  ready = false;
  private showUpdatesOnReady = false;
  constructor(privateMode = false, state?: WindowState) {
    this.profile = privateMode ? profile(true) : regular;
    this.tabs = new Tabs(state);
    const win = new BrowserWindow({
      width: 1250,
      height: 850,
      minWidth: 760,
      minHeight: 490,
      show: false,
      title: "Browzer",
      titleBarStyle: "hidden",
      trafficLightPosition: { x: 17, y: 17 },
      backgroundColor: "#f4f5f2",
      webPreferences: {
        ...secure,
        partition: "chrome",
        preload: join(app.getAppPath(), "dist", "preload.cjs"),
      },
    });
    this.win = win;
    windows.add(this);
    win.on("focus", () => {
      // Keep the session in last-used order, including across restores.
      windows.delete(this);
      windows.add(this);
      syncRecent();
      this.paint();
    });
    const chrome = win.webContents;
    const resources = app.isPackaged ? process.resourcesPath : undefined;
    // Chat attachments always read the selected owner tab, even with a peek above it.
    const readPage = async () => {
      const wc = this.ownerPage;
      const { url } = this.tabs.active;
      if (!wc || wc.isLoadingMainFrame() || wc.getURL() !== url) throw Error("Page unavailable");
      const currentReader = () => this.readers.get(this.tabs.active)?.view?.webContents;
      const reader = currentReader();
      const read = (target: WebContents, mode: Parameters<typeof readChatPage>[0]) =>
        target.executeJavaScriptInIsolatedWorld(1001, [
          { code: `(${readChatPage.toString()})("${mode}")` },
        ]);
      let selection = "";
      if (reader) {
        try {
          if (reader.isLoadingMainFrame()) throw readerUnavailable;
          selection = await read(reader, "reader");
          if (typeof selection !== "string") throw readerUnavailable;
        } catch {
          throw readerUnavailable;
        }
      }
      // A selection left behind in the source page is hidden while Reader is open.
      const page = selection
        ? { url, title: wc.getTitle(), selection, text: "" }
        : await read(wc, reader ? "whole" : "page");
      if (reader !== currentReader()) throw readerUnavailable;
      if (page.url !== url || this.ownerPage !== wc) throw Error("Page changed");
      return page;
    };
    if (hidden && (process.env.BROWZER_PEEK_CAPTURES || process.env.BROWZER_READER_CAPTURES))
      Object.assign(app, { readPage });
    this.chat = new ChatHost({
      history: privateMode ? undefined : chatHistory,
      privateMode,
      now: Date.now,
      active: () => this.tabs.active,
      readPage,
      readMemory: () => readMemory(this.profile).map((entry) => entry.text),
      discover: () => discoverAgents(agentPath()),
      launcher: desktopLauncher(app.getAppPath(), resources),
      spawn: (file, launcher, emit, cwd) => new CodexChat(file, cwd, emit, launcher),
      publish: (state) => {
        if (!chrome.isDestroyed() && !chrome.isCrashed() && chrome.getURL() === chromeURL)
          chrome.send("chat-state", state);
      },
    });
    const closeChat = () => {
      const closing = this.chat.close();
      closingChats.add(closing);
      void closing.finally(() => closingChats.delete(closing));
    };
    win.on("closed", closeChat);
    chrome.on("render-process-gone", closeChat);
    chrome.setWindowOpenHandler(() => ({ action: "deny" }));
    chrome.on("will-navigate", (e) => e.preventDefault());
    chrome.on("will-frame-navigate", (e) => e.preventDefault());
    chrome.on("will-redirect", (e) => e.preventDefault());
    chrome.on("will-attach-webview", (e) => e.preventDefault());
    const stopPreview = () => void control.preview.stop(this);
    win.on("blur", () => void control.preview.release(this));
    win.on("hide", stopPreview);
    win.on("minimize", stopPreview);
    win.on("closed", stopPreview);
    chrome.on("render-process-gone", stopPreview);
    chrome.on("did-start-navigation", stopPreview);
    win.on("resize", () => this.layout());
    win.on("close", (event) => {
      if (quitting || !this.views.size || chrome.isCrashed()) return;
      event.preventDefault();
      void this.closePages().then((closed) => {
        if (closed && !win.isDestroyed()) win.close();
      });
    });
    win.on("closed", () => {
      windows.delete(this);
      syncRecent();
      updateTranslate();
      this.clearFill();
      this.clearLogin();
      this.cancel();
      for (const v of this.views.values()) v.webContents.close();
      this.views.clear();
      if (privateMode) {
        this.profile.allowedHttp.clear();
        this.profile.exemptHosts.clear();
        for (const d of this.profile.items.values()) d.cancel();
        this.profile.session.removeAllListeners("will-download");
        this.profile.session.setPermissionRequestHandler((_, __, done) => done(false));
        this.profile.session.setPermissionCheckHandler(() => false);
        this.profile.session.protocol.unhandle("browzer");
        void this.profile.session.clearData();
      }
      if (!quitting && !privateMode) save();
    });
    for (const t of this.tabs.all) this.attach(t);
    void chrome.loadURL(chromeURL);
  }
  // Only the live view is registered. History works through attach(), but sleeping, restore,
  // recently closed and agent chat all operate on the real workspace.
  peek: { owner: Tab; tab: Tab; chromeFocused: boolean } | undefined;
  readers = new WeakMap<Tab, Reader>();
  get displayed() {
    return this.readers.get(this.front)?.view?.webContents ?? this.page;
  }
  async probe(t: Tab) {
    const wc = this.views.get(t.id)?.webContents;
    if (!wc || this.peek?.tab === t || !web(t.url) || wc.getURL() !== t.url || t.error || t.crashed)
      return;
    if (this.readers.get(t)?.view) return;
    const state: Reader = {};
    this.readers.set(t, state);
    state.ready = (await requestFrame(wc, wc.mainFrame, "readerable")) === true;
    if (state.ready && t === this.front) this.paint();
  }
  async toggleReader(t: Tab, wc: WebContents) {
    const state = this.readers.get(t);
    if ((!state?.translated && (!state?.ready || this.peek)) || this.pending) return;
    if (wc.getURL() !== t.url || wc.isLoadingMainFrame()) return;
    if (state.view) {
      this.readers.set(t, { ready: !!state.ready });
      state.view.webContents.close();
      // A preview promoted during translation hasn't had a readability probe yet.
      if (state.translated && !state.ready) void this.probe(t);
      return this.paint();
    }
    const html = await wc
      .executeJavaScriptInIsolatedWorld(1002, [{ code: READER_CODE }])
      .catch(() => null);
    if (this.readers.get(t) !== state || this.page !== wc || state.view || this.pending) return;
    if (!html) {
      state.ready = false;
      return this.paint(undefined, undefined, "Couldn’t extract this article.");
    }
    this.showReader(t, wc, state, html);
  }
  showReader(t: Tab, wc: WebContents, state: Reader, html: string) {
    const view = new WebContentsView({
      webPreferences: { ...secure, javascript: false, session: reading },
    });
    const reader = view.webContents;
    const url = `article://${newId()}/`;
    articles.set(url, html);
    state.view = view;
    this.bindPage(t, view);
    reader.setWindowOpenHandler(() => ({ action: "deny" }));
    reader.on("will-frame-navigate", (e) => {
      e.preventDefault();
      if (e.isMainFrame && this.displayed === reader && web(e.url)) this.navigate(t, e.url);
    });
    reader.once("destroyed", () => articles.delete(url));
    reader.once("dom-ready", () => {
      if (this.readers.get(t) !== state) return;
      reader.setZoomFactor(wc.getZoomFactor());
      this.paint();
    });
    const fail = () => {
      if (this.readers.get(t) !== state || state.view !== view) return;
      delete state.view;
      delete state.translated;
      reader.close();
      this.paint(undefined, undefined, "Couldn’t open Reader.");
    };
    reader.on("render-process-gone", fail);
    this.clearFill();
    this.clearLogin();
    void reader.loadURL(url).catch(fail);
  }
  get ownerPage() {
    return this.views.get(this.tabs.active.id)?.webContents;
  }
  get front() {
    return this.peek?.tab ?? this.tabs.active;
  }
  get page() {
    return this.views.get(this.front.id)?.webContents;
  }
  peekLink(source: Tab, url: string) {
    if (!canPeek(source, this.front, url) || this.closing) return;
    const owner = this.tabs.active;
    const chromeFocused = this.peek?.chromeFocused ?? this.win.webContents.isFocused();
    const page = tab(url);
    if (this.peek) this.dropPeek();
    else {
      void this.displayed
        ?.capturePage()
        .then((image) => {
          if (this.peek?.owner === owner && !image.isEmpty() && !this.win.isDestroyed())
            this.paint(undefined, undefined, undefined, image.toDataURL());
        })
        .catch(() => {});
    }
    this.peek = { owner, tab: page, chromeFocused };
    this.attach(page);
    this.changed();
  }
  dropPeek() {
    const current = this.peek;
    if (!current) return;
    const wc = this.page;
    this.peek = undefined;
    if (this.pending?.wc === wc) this.cancel();
    if (this.findRequest?.wc === wc) this.findRequest = undefined;
    this.views.delete(current.tab.id);
    wc?.close();
    if (current.chromeFocused && !hidden && this.win.isFocused()) {
      this.visible = this.readers.get(this.front)?.view ?? this.views.get(this.tabs.active.id);
      this.win.webContents.focus();
    }
  }
  finishPeek(how: "close" | "tab" | "split") {
    if (!this.peek) return;
    if (how === "close") this.dropPeek();
    else if (this.tabs.promote(this.peek.tab, this.pageWidth, how === "split", this.pageHeight)) {
      this.peek = undefined;
      if (!this.front.loading) void this.probe(this.front);
      this.visible = undefined;
    }
    this.changed();
  }
  sleepTabs(now: number) {
    let changed = false;
    const { panes } = this.tabs.layout(this.pageWidth, this.pageHeight);
    // Hosted agent pages, previews and takeovers never enter the owner's views map.
    for (const t of this.tabs.all) {
      const wc = this.views.get(t.id)?.webContents;
      if (!wc || wc.isDestroyed()) continue;
      const usage = activity.get(wc);
      if (
        this.readers.get(t)?.view ||
        !usage ||
        !canSleep(
          t,
          {
            ...usage,
            active: panes.includes(t),
            privateMode: this.profile.privateMode,
            captured: wc.isBeingCaptured(),
            devTools: wc.isDevToolsOpened(),
          },
          this.profile.prefs.sleep,
          now,
        )
      )
        continue;
      const history = wc.navigationHistory;
      const entries = history.getAllEntries();
      const index = history.getActiveIndex();
      if (entries[index]?.url === t.url) this.histories.set(t, { entries, index });
      this.views.delete(t.id);
      t.asleep = true;
      t.loading = false;
      wc.close();
      changed = true;
    }
    if (changed) this.paint();
  }
  get pageWidth() {
    return this.win.getContentBounds().width - this.bounds.x - this.bounds.inset;
  }
  get pageHeight() {
    return this.win.getContentBounds().height - this.bounds.bottom - this.bounds.y;
  }
  styleReader(state: Reader, wc: WebContents) {
    const { size, serif } = regular.prefs.reader;
    const { prefs, privateMode } = this.profile;
    const hue = { Sage: 172, Blue: 251, Clay: 38, Iris: 298, Gold: 83 }[this.tabs.current.colour];
    const scheme = resolveLook(prefs, this.tabs.current.id).scheme;
    const theme = privateMode ? "dark" : scheme === "system" ? "light dark" : scheme;
    const css = `
      :root {color-scheme:${theme}; --hue:${privateMode ? 287 : hue};background:light-dark(white,oklch(21% 0.009 var(--hue)));color:light-dark(oklch(26% 0.038 var(--hue)),oklch(96% 0.012 var(--hue)))}
      body {font:${{ Small: 17, Medium: 20, Large: 24 }[size]}px/1.65 ${serif ? "Georgia,serif" : "-apple-system,system-ui,sans-serif"};max-width:min(68ch,33em);margin:auto;padding:clamp(24px,6vw,80px) 6vw;overflow-wrap:anywhere}
      header,figcaption {font:500 .8em/1.5 system-ui;opacity:.75}
      h1,h2,h3 {line-height:1.16;letter-spacing:-.025em;margin:.5em 0 .8em}
      a {color:light-dark(oklch(41% 0.107 var(--hue)),oklch(84% 0.108 var(--hue)));text-underline-offset:.16em}
      img {max-width:100%;height:auto} figure {margin:1.5em 0}
      blockquote {margin-inline:0;padding-left:1em;border-left:3px solid}
      pre,table {display:block;overflow:auto;font-size:.9em}
      pre,td,th {padding:.5em;background:color-mix(in srgb,currentColor 6%,transparent)}
      ${readerCSS(prefs.sites, serif)}`;
    if (state.style === css) return;
    state.style = css;
    if (state.key) void wc.removeInsertedCSS(state.key).catch(() => {});
    void wc
      .insertCSS(css, { cssOrigin: "user" })
      .then((key) => {
        state.key = key;
      })
      .catch(() => {});
  }
  layout() {
    const inset = this.peek ? peekInset(this.pageWidth) : 0;
    const { y } = this.bounds;
    const x = this.bounds.x + inset;
    const width = this.pageWidth - 2 * inset;
    const views = this.peek
      ? [
          {
            tab: this.front,
            rect: {
              left: 0,
              top: inset + peekBar,
              width,
              height: this.pageHeight - 2 * inset - peekBar,
            },
          },
        ]
      : this.tabs.paneViews(width, this.pageHeight).views;
    const border = views.length > 1 ? 3 : 0;
    const next: WebContentsView[] = [];
    let active: WebContentsView | undefined;
    for (const { tab: t, rect } of views) {
      if (t.asleep) this.attach(t);
      const article = this.readers.get(t);
      const view = article?.view ?? this.views.get(t.id);
      if (article?.view) this.styleReader(article, article.view.webContents);
      if (!view || internal(t.url) || t.crashed || t.error) continue;
      if (t === this.front) active = view;
      next.push(view);
      const height = rect.height - border;
      view.setVisible(y > 0 && height > 0 && rect.width > 0);
      if (y > 0)
        view.setBounds({
          x: x + rect.left,
          y: y + rect.top + border,
          width: Math.max(1, rect.width),
          height: Math.max(1, height),
        });
    }
    const root = this.win.contentView;
    for (const view of this.attached) if (!next.includes(view)) root.removeChildView(view);
    for (const view of next) if (!this.attached.includes(view)) root.addChildView(view);
    this.attached = next;
    if (active !== this.visible) {
      this.paletteCapture = undefined;
      this.visible = active;
      if (!hidden && this.win.isFocused()) {
        if (active) active.webContents.focus();
        else if (border) this.win.webContents.focus();
      }
    }
  }
  paint(signal?: Signal, paletteStill?: string, message?: string, backdrop?: string) {
    if (this.translation && !this.translation.current()) this.translation.job.abort();
    if (!this.ready || this.win.isDestroyed()) return;
    const wc = this.page;
    if (!wc || wc.isDestroyed()) return;
    this.layout();
    this.chat.syncPage(this.tabs.active);
    const { store, prefs, folder, privateMode } = this.profile;
    const agents = control.state(true);
    const agentChoices =
      canImport(this) && agents.centre?.agents.map(({ id, name }) => ({ id, name }));
    if (!privateMode) {
      store.updateHints(prefs, !!agents.centre?.agents.length);
      agents.groups = sidebarTasks(agents);
      agents.visible ||= savedTasks.visible;
      if (this.tabs.active.url === "browzer://agents/") agents.saved = savedTasks.list();
    }
    agents.visible ||= inbox.entries.length > 0;
    agents.unread = inbox.unread;
    if (this.tabs.active.url === "browzer://agents/") agents.inbox = inbox.entries;
    else agents.centre = null;
    if (!agents.centre) {
      this.watchingTask = null;
      this.reveal = undefined;
      void control.preview.stop(this);
    } else if (this.reveal) agents.reveal = this.reveal;
    const list = agents.centre
      ? [...agents.centre.approvals, ...agents.centre.verifications].map((a) => a.id).join(",")
      : "";
    if (list !== this.approvalList) {
      this.approvalList = list;
      this.approveAfter = list ? performance.now() + promptDelay : Infinity;
    }
    const { url } = this.front;
    const data: State = {
      blocking: {
        available: !!blocker && blocker !== "unavailable",
        blocked: activity.get(wc)?.blocked ?? 0,
        exempt: web(url) && this.profile.exemptHosts.has(new URL(url).hostname),
      },
      agents,
      notifications: mode,
      update: updates.state,
      ...this.tabs.state,
      undoClear: this.tabs.undo,
      recent: this.recent,
      private: privateMode,
      prefs: { ...prefs, reader: regular.prefs.reader },
      folder,
      grants: store.grants,
      historyRevision: store.historyRevision,
      bookmarks: store.bookmarks,
      ...savedTasks.projectState(
        privateMode,
        url,
        this.tabs.partner &&
          this.tabs.current.tabs.find(
            (t) => t.url === "browzer://bookmarks/" && this.tabs.split?.ids.includes(t.id),
          )?.url,
      ),
      downloads: store.downloads,
      back: wc.navigationHistory.canGoBack(),
      forward: wc.navigationHistory.canGoForward(),
      zoom: this.displayed?.getZoomFactor() ?? 1,
      prompt: this.pending?.prompt ?? null,
    };
    if (agentChoices) data.agentChoices = agentChoices;
    if (canImport(this)) {
      const folder = store.get("themeFolder");
      if (typeof folder === "string") data.themeFolder = basename(folder) || folder;
      data.themeSync = themeSync.status;
    }
    if (canImport(this)) data.fillTouchID = { enabled: store.fillTouchID, available: canAuth() };
    if (canImport(this)) data.memory = readMemory(this.profile);
    if (canImport(this)) data.filterRules = { text: filterRules, ...this.filterResult };
    else this.filterResult = { result: "" };
    if (canImport(this) && !hidden && app.isPackaged) data.defaultBrowser = !missingWebScheme();
    if (canImport(this) && connections) data.connections = connections;
    const article = this.readers.get(this.front);
    if ((article?.ready || article?.translated) && !this.peek)
      data.reader = article.view ? "active" : "available";
    const menu = Menu.getApplicationMenu()?.getMenuItemById("reader");
    if (menu && this === focused()) {
      menu.enabled = !!data.reader;
      const bookmark = Menu.getApplicationMenu()?.getMenuItemById("bookmark");
      if (bookmark) {
        bookmark.enabled = web(url);
        bookmark.label = data.bookmarks.some((b) => b.url === url)
          ? "Remove Bookmark"
          : "Bookmark This Page";
      }
    }
    updateTranslate();
    if (this.findRequest && this.findRequest.wc === this.displayed && this.findRequest.result)
      data.findResult = this.findRequest.result;
    if (hasLogin(this)) data.canFill = true;
    if (this.fillRow) data.fill = this.fillRow;
    if (this.login?.offer) data.login = this.login.offer;
    if (paletteStill) data.paletteStill = paletteStill;
    if (this.peek) data.peek = this.peek.tab;
    if (backdrop) data.backdrop = backdrop;
    if (this.tabs.split) data.split = this.tabs.split;
    if (message) data.message = message;
    if (signal && !hidden) this.win.webContents.focus();
    this.win.webContents.send("state", data, signal);
  }
  changed() {
    if (this.win.isDestroyed()) return;
    if (this.peek && this.peek.owner !== this.tabs.active) this.dropPeek();
    if (this.tabs.active.asleep) this.attach(this.tabs.active);
    if (this.picker && this.picker.binding.tabId !== this.front.id) this.clearFill("stale");
    if (this.login && this.login.binding.tabId !== this.front.id) this.clearLogin();
    if (this.pending && this.pending.wc !== this.page) this.cancel();
    this.paint();
    if (!this.profile.privateMode && !quitting) save();
  }
  cancel() {
    const current = this.pending;
    this.pending = null;
    current?.done(false);
  }
  ask(needs: Right[], done: (ok: boolean) => void, url = "") {
    const wc = this.page;
    if (!wc || this.pending || (!web(wc.getURL()) && !url)) return done(false);
    const origin = web(wc.getURL()) ? new URL(wc.getURL()).origin : "Browzer";
    const answer = url ? "ask" : decision(this.profile.store.grants, origin, needs);
    if (answer !== "ask") return done(answer === "allow");
    this.clearFill();
    this.pending = {
      readyAt: performance.now() + promptDelay,
      prompt: { id: newId(), origin, rights: needs, external: url },
      wc,
      done,
    };
    this.paint();
  }
  outside(url: string) {
    const safe = external(url);
    if (safe)
      this.ask(
        [],
        (ok) => {
          if (ok && !hidden) void shell.openExternal(safe);
        },
        safe,
      );
  }
  navigate(t: Tab, url: string) {
    const wc = this.views.get(t.id)?.webContents;
    if (!wc || !destination(url)) return;
    if (this.peek?.tab === t && !web(url)) return this.finishPeek("close");
    delete t.error;
    t.crashed = false;
    void wc.loadURL(url).catch((e) => {
      if (!t.error && e.code !== "ERR_ABORTED" && this.views.get(t.id)?.webContents === wc) {
        t.error = String(e.code ?? "Page unavailable");
        this.paint();
      }
    });
  }
  attach(t: Tab) {
    const ses = this.profile.pageSession(this.tabs.spaceFor(t));
    const view = new WebContentsView({
      webPreferences: {
        ...secure,
        session: ses,
        additionalArguments: this.profile.canUsePasswords(ses) ? ["--browzer-owner"] : [],
        preload: join(app.getAppPath(), "dist", "page.cjs"),
      },
    });
    this.views.set(t.id, view);
    const wc = view.webContents;
    const activate = this.bindPage(t, view);
    this.observe(t, wc, activate);
    this.load(t, wc);
  }
  bindPage(t: Tab, view: WebContentsView) {
    view.setBorderRadius(12);
    const wc = view.webContents;
    const activate = () => {
      if (
        this.peek ||
        this.front === t ||
        !this.attached.includes(view) ||
        !view.getVisible() ||
        !this.tabs.layout(this.pageWidth, this.pageHeight).panes.includes(t)
      )
        return;
      this.tabs.select(t.id);
      this.changed();
    };
    wc.on("focus", activate);
    wc.on("before-input-event", (event, input) => {
      if (this.peek?.tab === t && input.type === "keyDown" && input.key === "Escape") {
        event.preventDefault();
        return this.finishPeek("close");
      }
      const usage = activity.get(wc);
      if (usage) usage.typed = true;
    });
    wc.on("before-mouse-event", (_, mouse) => {
      if (mouse.type === "mouseDown") activate();
    });
    this.bindFind(wc);
    this.bindMenu(t, wc);
    return activate;
  }
  track(t: Tab, wc: WebContents) {
    handleUnload(wc, () => leaveSite(this.win));
    let pendingPaint = false;
    const usage = {
      typed: false,
      media: false,
      downloads: 0,
      silentSince: 0,
      blocked: 0,
      onBlock: () => {
        usage.blocked++;
        if (pendingPaint || this.page !== wc) return;
        pendingPaint = true;
        setTimeout(() => {
          pendingPaint = false;
          if (this.page === wc) this.paint();
        }, 100);
      },
    };
    activity.set(wc, usage);
    wc.audioMuted = t.muted;
    return usage;
  }
  bindFind(wc: WebContents) {
    wc.on("found-in-page", (_, result) => {
      const request = this.findRequest;
      if (
        !result.finalUpdate ||
        request?.wc !== wc ||
        this.displayed !== wc ||
        request.id !== result.requestId
      )
        return;
      request.result = {
        query: this.find,
        current: result.activeMatchOrdinal,
        total: result.matches,
      };
      this.paint();
    });
  }
  observe(t: Tab, wc: WebContents, activate: () => void) {
    const { store } = this.profile;
    const usage = this.track(t, wc);
    const discard = () => {
      if (this.translation?.wc === wc) this.translation.job.abort();
      if (this.views.has(t.id) && this.views.get(t.id)?.webContents !== wc) return;
      const state = this.readers.get(t);
      this.readers.delete(t);
      state?.view?.webContents.close();
    };
    wc.once("destroyed", discard);
    // Electron gives us neither a gesture flag nor the opening frame. Consume
    // one trusted main-frame click, matching the exact link if its referrer is absent.
    let clicked: string | undefined;
    wc.ipc.on("page-click", (event, href) => {
      if (event.senderFrame !== wc.mainFrame) return;
      clicked = typeof href === "string" ? href : undefined;
      if (clicked !== undefined) activate();
      if (wc === this.page && (this.picker || this.fillRow)) {
        this.clearFill();
        this.paint();
      }
    });
    if (this.profile.canUsePasswords(wc.session)) {
      wc.ipc.on("can-generate", (event, enabled) => {
        if (event.senderFrame !== wc.mainFrame) return;
        if (canGenerate.has(wc) === enabled) return;
        if (enabled === true) canGenerate.add(wc);
        else canGenerate.delete(wc);
        if (wc === this.page) this.paint();
      });
      wc.ipc.on("login", async (event, ...args) => {
        if (this.page !== wc || event.senderFrame !== wc.mainFrame || args.length !== 1) return;
        const parsed = loginMessage.safeParse(args[0]);
        if (!parsed.success) return;
        const origin = loginOrigin({
          kind: "owner",
          privateMode: this.profile.privateMode,
          isMainFrame: true,
          pageUrl: wc.getURL(),
          frameOrigin: wc.mainFrame.origin,
          destination: parsed.data.destination,
        });
        if (!origin) return;
        this.clearFill();
        this.clearLogin();
        const binding = {
          windowId: this.win.id,
          tabId: t.id,
          origin,
          generation: nextGeneration(wc),
        };
        const pending = pendingLogins<PendingLogin>(Date.now);
        const timer = setTimeout(() => {
          this.clearLogin();
          this.paint();
        }, 30_000);
        this.login = { binding, pending, timer };
        this.paint();
        try {
          const access = passwordAccess(this, () => this.login?.binding === binding);
          const offer = await offerLogin({ ...access, pending }, binding, parsed.data);
          if (this.login?.binding !== binding) return;
          if (!offer) return this.clearLogin();
          this.login.offer = offer;
          this.paint();
        } catch {
          if (this.login?.binding === binding) this.clearLogin();
        }
      });
    }
    const leave = (url?: string) => {
      if (this.picker?.binding.tabId === t.id) {
        this.clearFill("stale");
        this.paint();
      }
      const current = this.login?.binding;
      if (current?.tabId === t.id && (!url || vaultOrigin(url) !== current.origin)) {
        this.clearLogin();
        this.paint();
      }
    };
    wc.setWindowOpenHandler(({ url, disposition, postBody, referrer }) => {
      const link = clicked;
      clicked = undefined;
      if (this.page === wc && !postBody) {
        const known = sameOrigin(wc.getURL(), referrer.url);
        const background = disposition === "background-tab";
        const open = () => {
          if (this.peek?.tab !== t) return this.open(url, background);
          // Finish Electron's window-open callback before destroying its sender.
          setImmediate(() => {
            if (this.peek?.tab !== t) return;
            this.dropPeek();
            this.open(url, background);
          });
        };
        if (web(url)) {
          if (link !== undefined && (known || (!referrer.url && link === url))) {
            // A trusted button click can also open a window. Only peek the clicked link itself.
            if (disposition === "new-window" && !this.peek && link === url) this.peekLink(t, url);
            else open();
          } else if (known)
            this.ask(["popups"], (ok) => {
              if (ok) open();
            });
        } else if (known) this.outside(url);
      }
      return { action: "deny" };
    });
    let attempt: { http: string; secure: string; timer: ReturnType<typeof setTimeout> } | undefined;
    const clearUpgrade = () => {
      clearTimeout(attempt?.timer);
      attempt = undefined;
    };
    const warn = () => {
      if (!attempt) return;
      t.url = attempt.http;
      t.error = "HTTPS unavailable";
      clearUpgrade();
      this.changed();
    };
    upgrades.set(wc, (http, secure) => {
      clearUpgrade();
      const timer = setTimeout(() => {
        warn();
        wc.stop();
      }, 5000);
      attempt = { http, secure, timer };
    });
    wc.once("destroyed", clearUpgrade);
    wc.on("will-navigate", (e) => {
      if (!web(e.url)) e.preventDefault();
    });
    wc.on("will-frame-navigate", (e) => {
      if (!frameAllowed(e.url, e.isMainFrame)) {
        e.preventDefault();
        if (e.isMainFrame && this.page === wc && sameOrigin(wc.getURL(), e.initiator?.origin ?? ""))
          this.outside(e.url);
      }
    });
    wc.on("will-redirect", (e) => {
      if (e.isMainFrame) leave(e.url);
      if (!web(e.url)) e.preventDefault();
      else if (e.isMainFrame && attempt) {
        if (httpsFallback(attempt.secure, e.url)) {
          e.preventDefault();
          warn();
        } else if (new URL(e.url).hostname !== new URL(attempt.secure).hostname) clearUpgrade();
      }
    });
    wc.on("did-start-navigation", (e) => {
      if (e.isMainFrame) discard();
      if (e.isMainFrame && !e.isSameDocument) clearUpgrade();
      if (e.isMainFrame && this.peek?.owner === t) this.finishPeek("close");
      if (e.isMainFrame && wc === this.ownerPage) {
        this.chat.syncPage();
        this.paletteCapture = undefined;
      }
      if (e.isMainFrame && !e.isSameDocument && this.findRequest?.wc === wc)
        this.findRequest = undefined;
      if (e.isMainFrame) leave(e.url);
      if (e.isMainFrame) clicked = undefined;
      if (e.isMainFrame && this.pending?.wc === wc) {
        this.cancel();
        this.paint();
      }
    });
    wc.on("did-start-loading", () => {
      t.loading = true;
      this.paint();
    });
    wc.on("did-stop-loading", () => {
      clearUpgrade();
      t.loading = false;
      this.paint();
    });
    wc.on("dom-ready", () => {
      if (!this.profile.privateMode) applySiteAppearance(wc, this.profile.prefs.sites);
    });
    wc.on("did-navigate", (_, url) => {
      canGenerate.delete(wc);
      clearUpgrade();
      usage.blocked = 0;
      usage.typed = usage.media = false;
      leave(url);
      if (!destination(url)) return;
      t.url = url;
      if (!canPair(t)) this.tabs.detachPane(t.id);
      t.title = internal(url) ? pages[url] : url;
      delete t.icon;
      delete t.error;
      const zoom = web(url) ? store.get(`zoom:${new URL(url).origin}`) : 1;
      wc.setZoomFactor(typeof zoom === "number" ? zoom : 1);
      this.changed();
    });
    wc.on("did-navigate-in-page", (_, url, main) => {
      if (main && !t.error && web(url)) {
        leave(url);
        wc.mainFrame.send("forget-generation");
        t.url = url;
        void this.probe(t);
        this.changed();
      }
    });
    wc.on("did-finish-load", () => {
      if (web(t.url) && !t.error) {
        void this.probe(t);
        t.title = wc.getTitle() || t.url;
        if (!this.profile.privateMode) {
          store.visit(t);
          for (const w of windows) if (w !== this && w.profile === this.profile) w.paint();
        }
        this.changed();
      }
    });
    wc.on("did-fail-load", (_, code, reason, url, main) => {
      if (main && attempt && httpsFallback(attempt.secure, url, code)) return warn();
      if (main && code !== -3 && destination(url)) {
        t.url = url;
        t.error = reason || "Page unavailable";
        this.changed();
      }
    });
    wc.on("page-title-updated", (_, title) => {
      if (!internal(t.url)) {
        t.title = title || t.url;
        this.paint();
      }
    });
    wc.on("audio-state-changed", (e) => {
      t.audio = e.audible;
      usage.silentSince = Date.now();
      this.paint();
    });
    wc.on("page-favicon-updated", (_, urls) => {
      const icon = urls[0];
      if (!icon) return;
      if (/^data:image\/(png|gif|webp|x-icon);base64,/i.test(icon) && icon.length < 100000) {
        t.icon = icon;
        this.paint();
      } else if (web(icon) && web(t.url) && new URL(icon).origin === new URL(t.url).origin) {
        const page = t.url;
        void wc.session
          .fetch(icon, { cache: "only-if-cached", mode: "same-origin", redirect: "error" })
          .then(async (r) => {
            if (
              !r.ok ||
              page !== t.url ||
              Number(r.headers.get("content-length") ?? Infinity) > 65536
            )
              return;
            const type = r.headers.get("content-type") ?? "";
            if (!/^image\/(png|gif|webp|x-icon|vnd.microsoft.icon)$/i.test(type)) return;
            const bytes = await r.arrayBuffer();
            if (bytes.byteLength <= 65536 && page === t.url) {
              t.icon = `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;
              this.paint();
            }
          })
          .catch(() => {});
      }
    });
    wc.on("render-process-gone", () => {
      leave();
      discard();
      t.crashed = true;
      t.loading = false;
      this.paint();
    });
  }
  translation?: { wc: WebContents; current: () => boolean; job: AbortController };
  get translationLabel() {
    return this.readers.get(this.front)?.translated ? "Show Original Page" : translateLabel;
  }
  runTranslation(input: string, signal: AbortSignal) {
    const file = translationPath(
      app.getAppPath(),
      app.isPackaged ? process.resourcesPath : undefined,
    );
    return runTranslation(file, input, signal);
  }
  async translate() {
    const t = this.front;
    const { url } = t;
    const wc = this.page;
    const displayed = this.displayed;
    if (!wc || !displayed || !canTranslate(url, this.profile.privateMode)) return;
    if (this.readers.get(t)?.translated) return this.toggleReader(t, wc);
    if (process.platform !== "darwin" || Number.parseInt(process.getSystemVersion(), 10) < 15)
      return this.paint(undefined, undefined, "Apple Translation requires macOS 15 or later.");
    const current = () =>
      !this.win.isDestroyed() &&
      this.front === t &&
      this.page === wc &&
      this.displayed === displayed &&
      !wc.isDestroyed() &&
      !displayed.isDestroyed() &&
      !wc.isLoadingMainFrame() &&
      !this.pending &&
      !t.crashed &&
      !t.error &&
      t.url === url &&
      wc.getURL() === url;
    if (!current()) return this.paint(undefined, undefined, "Wait for the page to finish loading.");
    this.translation?.job.abort();
    const job = new AbortController();
    this.translation = { wc, current, job };
    const result = await translatePage(
      app.getLocale(),
      job.signal,
      () => displayed.executeJavaScriptInIsolatedWorld(1001, [{ code: translationCode }]),
      (input, signal) => this.runTranslation(input, signal),
    );
    if (this.translation?.job !== job) return;
    delete this.translation;
    if (!result || job.signal.aborted || !current()) return;
    if (!result.html) return this.paint(undefined, undefined, result.message);
    const previous = this.readers.get(t);
    const state = { ready: !!previous?.ready, translated: true };
    this.readers.set(t, state);
    previous?.view?.webContents.close();
    this.showReader(t, wc, state, result.html);
  }
  bindMenu(t: Tab, wc: WebContents) {
    wc.on("context-menu", (_, p) => {
      const items: Item[] = [];
      if (web(p.linkURL))
        items.push(
          { label: "Open Link in New Tab", click: () => this.open(p.linkURL, true) },
          { label: "Copy Link", click: () => clipboard.writeText(p.linkURL) },
        );
      if (canPeek(t, this.front, p.linkURL))
        items.push({
          label: "Peek Link",
          sublabel: this.peek ? "" : "Shift-click",
          click: () => this.peekLink(t, p.linkURL),
        });
      if (p.mediaType === "image" && wc === this.page) {
        items.push({ label: "Copy Image", click: () => wc.copyImageAt(p.x, p.y) });
        if (web(p.srcURL))
          items.push(
            { label: "Open Image in New Tab", click: () => this.open(p.srcURL) },
            { label: "Save Image", click: () => wc.downloadURL(p.srcURL) },
          );
      }
      if (
        p.formControlType === "input-password" &&
        p.frame === wc.mainFrame &&
        wc === this.page &&
        canGenerate.has(wc) &&
        fillOrigin(this)
      )
        items.push({
          label: "Use a strong password",
          click: () => {
            if (wc === this.page) void this.fill("open");
          },
        });
      if (p.isEditable)
        items.push({ role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" });
      else if (p.selectionText) items.push({ role: "copy" });
      if (items.length) items.push({ type: "separator" });
      items.push(
        { label: "Back", enabled: wc.navigationHistory.canGoBack(), click: () => this.run("back") },
        {
          label: "Forward",
          enabled: wc.navigationHistory.canGoForward(),
          click: () => this.run("forward"),
        },
        { label: "Reload", click: () => this.run("reload") },
        {
          label: "Picture in Picture",
          visible: canPictureInPicture(wc, this.ownerPage, this.visible?.webContents, t.url),
          click: () => {
            if (wc === this.page) this.run("pictureInPicture");
          },
        },
      );
      const { url } = t;
      if (wc === this.displayed && canTranslate(url, this.profile.privateMode))
        items.push({
          label: this.translationLabel,
          click: () => {
            if (wc === this.displayed && url === this.front.url) this.translate();
          },
        });
      items.push(
        { label: "View Page Source", click: () => this.run("source") },
        { label: "Inspect", visible: wc === this.page, click: () => wc.inspectElement(p.x, p.y) },
      );
      if (hidden) {
        if (process.env.BROWZER_PEEK_CAPTURES || process.env.BROWZER_TRANSLATE_SMOKE)
          Object.assign(app, { linkItems: items });
        return;
      }
      Menu.buildFromTemplate(items).popup({ window: this.win });
    });
  }
  load(t: Tab, wc: WebContents) {
    delete t.asleep;
    const history = this.histories.get(t);
    this.histories.delete(t);
    if (history) {
      t.crashed = false;
      void wc.navigationHistory.restore(history);
    } else this.navigate(t, t.url);
  }
  open(url = home, background = false) {
    if (!destination(url)) return;
    this.attach(this.tabs.open(url, background));
    this.changed();
    if (!background && url === home) this.paint("address");
  }
  closing = false;
  async closePages(targets = this.tabs.all, protectPeek = false) {
    if (this.closing) return false;
    this.closing = true;
    try {
      if (this.peek && targets.includes(this.peek.owner)) {
        if (protectPeek && !(await closeInOrder(this, [this.peek.tab]))) return false;
        this.finishPeek("close");
      }
      const closed = await closeInOrder(this, targets);
      if (!closed) {
        syncRecent();
        this.changed();
      }
      return closed;
    } finally {
      this.closing = false;
    }
  }
  async deleteSpace(id: string) {
    const source = this.tabs.state.spaces.find((s) => s.id === id);
    const target = moveDestination(this.tabs.state, id);
    if (!source || !target || this.closing) return;
    if (!source.separateLogins && !target.separateLogins) {
      this.tabs.deleteSpace(id);
      return this.changed();
    }

    // WebContents cannot switch sessions. Respect unsaved edits and keep only URLs,
    // never the old page state (including form data in sleeping navigation entries).
    const moving = [...source.tabs];
    if (!(await this.closePages(moving, true))) return;
    if (this.win.isDestroyed()) return;
    // A shortcut or an incoming link can change the workspace while pages unload.
    if (
      target !== moveDestination(this.tabs.state, id) ||
      source.tabs.some((t) => this.views.has(t.id))
    ) {
      for (const t of moving) if (!this.views.has(t.id)) t.asleep = true;
      return this.changed();
    }
    if (source.tabs.includes(this.tabs.active)) {
      this.clearLogin();
      this.clearFill();
    }
    this.tabs.deleteSpace(id);
    for (const t of source.tabs) {
      this.histories.delete(t);
      delete t.icon;
      delete t.audio;
      if (!t.asleep) this.attach(t);
    }
    this.changed();
    try {
      await this.profile.deletePartition(source);
    } catch {
      this.paint(undefined, undefined, "Couldn’t clear workspace data. Try Clear browsing data.");
    }
  }
  get recent() {
    return this.tabs.recent(this.profile.privateMode);
  }
  reopen(id?: string) {
    if (id !== undefined && !this.recent.some((row) => row.id === id)) return;
    const tab = this.tabs.reopen(id);
    if (tab) this.attach(tab);
    syncRecent();
    this.changed();
  }
  async close(id: string) {
    const tab = this.tabs.current.tabs.find((t) => t.id === id);
    if (!tab) return;
    if (this.tabs.all.length === 1) {
      this.win.close();
      return;
    }
    if (!(await this.closePages([tab]))) return;
    if (!this.tabs.current.tabs.includes(tab)) this.tabs.select(id);
    this.tabs.close(id);
    syncRecent();
    if (!this.page) this.attach(this.tabs.active);
    this.changed();
  }
  toggleMute(t: Tab) {
    if (!this.tabs.current.tabs.includes(t)) return;
    t.muted = !t.muted;
    const view = this.views.get(t.id);
    if (view && !view.webContents.isDestroyed()) view.webContents.audioMuted = t.muted;
    this.changed();
  }
  tabMenu(t: Tab) {
    const option = (label: string, command: Command): Item => ({
      label,
      click: () => {
        this.tabs.select(t.id);
        this.changed();
        this.run(command);
      },
    });
    const paired = this.tabs.split?.ids.includes(t.id);
    const split: Item = {
      label: paired ? "Close split view" : this.tabs.partner ? "Split right" : "Open in split view",
      enabled: paired || (canPair(t) && canPair(this.tabs.active)),
      click: () => {
        if (paired) {
          this.tabs.split = undefined;
          this.paint();
        } else this.pair(t === this.tabs.active ? undefined : t.id);
      },
    };
    Menu.buildFromTemplate([
      split,
      {
        label: "Split down",
        visible: !paired && t !== this.tabs.active && canPair(t) && canPair(this.tabs.active),
        click: () => this.pair(t.id, "down"),
      },
      { label: "Duplicate", click: () => this.open(t.url) },
      option(t.pinned ? "Unpin" : "Pin", "pin"),
      { label: t.muted ? "Unmute" : "Mute", click: () => this.toggleMute(t) },
      { label: "Close Tab", click: () => this.close(t.id) },
      option("Reopen Closed Tab", "reopen"),
    ]).popup({ window: this.win });
  }
  select(index: number) {
    const list = tabList(this.tabs.current).ordered;
    const tab = index === 8 ? list.at(-1) : list[index];
    if (tab) {
      this.tabs.select(tab.id);
      this.changed();
    }
  }
  search(direction: string) {
    const wc = this.displayed;
    if (!wc) return;
    const previous = this.findRequest?.wc;
    if (previous && previous !== wc && !previous.isDestroyed())
      previous.stopFindInPage("clearSelection");
    if (!this.find || direction === "stop") {
      this.findRequest = undefined;
      wc.stopFindInPage("clearSelection");
      this.paint();
      return;
    }
    const id = wc.findInPage(this.find, {
      forward: direction !== "previous",
      findNext: direction === "start",
    });
    this.findRequest = { wc, id };
  }
  pair(id?: string, direction: "right" | "down" = "right") {
    if (this.peek) return;
    this.paint(
      undefined,
      undefined,
      this.tabs.pair(this.pageWidth, id, direction, this.pageHeight),
    );
  }
  capturing = false;
  async capture(command: Capture, wc: WebContents) {
    const { profile, win } = this;
    const { url, title } = this.front;
    const source = this.page;
    const tell = (text: string) => this.displayed === wc && this.paint(undefined, undefined, text);
    const unavailable = Error("Select a visible web page that has finished loading.");
    if (this.capturing) return tell("A capture is already in progress.");
    this.capturing = true;
    try {
      const frame = wc.mainFrame;
      const check = () => {
        const visible =
          !win.isDestroyed() &&
          (!!hidden || win.isFocused()) &&
          this.page === source &&
          this.displayed === wc &&
          this.visible?.webContents === wc &&
          this.visible.getVisible();
        if (
          !source ||
          wc.isLoadingMainFrame() ||
          !canCapture(url, source.getURL(), visible, source.isLoadingMainFrame()) ||
          wc.mainFrame !== frame
        )
          throw unavailable;
      };
      check();
      const name = captureName(title, profile.privateMode);
      if (command === "savePDF") {
        const path = hidden
          ? join(process.env.BROWZER_CAPTURE_DIR || hidden, "page.pdf")
          : (
              await dialog.showSaveDialog(win, {
                defaultPath: join(profile.folder, `${name}.pdf`),
                filters: [{ name: "PDF", extensions: ["pdf"] }],
                properties: ["dontAddToRecent"],
              })
            ).filePath;
        if (!path) return;
        check();
        const pdf = await wc.printToPDF({ printBackground: true });
        check();
        await writeFile(path, pdf);
        return tell("PDF saved.");
      }
      let png: Buffer;
      if (command === "fullScreenshot") {
        const cdp = wc.debugger;
        cdp.attach();
        try {
          const { cssContentSize: box } = await cdp.sendCommand("Page.getLayoutMetrics");
          if (!captureFits(box.width, box.height))
            return tell("Full screenshots are limited to 12,000 px tall and 24 megapixels.");
          const ratio =
            source !== wc
              ? screen.getDisplayMatching(win.getBounds()).scaleFactor * wc.getZoomFactor()
              : await wc.executeJavaScriptInIsolatedWorld(1001, [{ code: "devicePixelRatio" }]);
          check();
          // CDP clips in device-independent pixels. Preserve the CSS bounds at page zoom.
          const zoom = wc.getZoomFactor();
          const result = await cdp.sendCommand("Page.captureScreenshot", {
            captureBeyondViewport: true,
            clip: {
              x: box.x * zoom,
              y: box.y * zoom,
              width: box.width * zoom,
              height: box.height * zoom,
              scale: 1 / ratio,
            },
          });
          png = Buffer.from(result.data, "base64");
        } finally {
          cdp.detach();
        }
      } else {
        const image = await wc.capturePage(undefined, { stayHidden: true });
        check();
        if (image.isEmpty()) throw Error("Empty screenshot");
        png = image.toPNG();
        if (command === "copyScreenshot") {
          const blob = new Blob([new Uint8Array(png)], { type: "image/png" });
          const item = new ClipboardItem({ "image/png": blob });
          if (hidden) Object.assign(app, { copied: item });
          else await clipboard.write([item]);
          return tell("Screenshot copied.");
        }
      }
      check();
      const path = filePath(
        profile.folder,
        `${name}.png`,
        (p) => existsSync(p) || [...profile.items.values()].some((d) => d.getSavePath() === p),
      );
      await writeFile(path, png, { flag: "wx" });
      if (win.isDestroyed()) return;
      profile.store.transfer({
        id: newId(),
        path,
        name: basename(path),
        state: "completed",
        received: png.length,
        total: png.length,
      });
      for (const w of windows) if (w !== this && w.profile === profile) w.paint();
      const folder = basename(dirname(path));
      tell(folder ? `Screenshot saved to ${folder}.` : "Screenshot saved.");
    } catch (error) {
      tell(error === unavailable ? unavailable.message : "Couldn’t capture this page.");
    } finally {
      this.capturing = false;
    }
  }
  run(command: Command) {
    const { tabs, profile } = this;
    const { store } = profile;
    const t = this.front;
    const wc = this.page;
    if (!wc) return;
    switch (command) {
      case "reader":
        return void this.toggleReader(t, wc);
      case "pictureInPicture": {
        const { url } = t;
        const current = () =>
          canPictureInPicture(wc, this.ownerPage, this.visible?.webContents, url);
        if (!current()) return;
        const code = `(${togglePictureInPicture})(${pictureInPictureTarget})`;
        return void wc.executeJavaScript(code, true).then(
          (ok) => {
            if (!ok && current())
              this.paint(undefined, undefined, "No video to show in Picture in Picture.");
          },
          () => {
            if (current()) this.paint(undefined, undefined, "Couldn’t toggle Picture in Picture.");
          },
        );
      }
      case "split":
        if (!tabs.partner) return this.pair();
        tabs.split = undefined;
        return this.paint();
      case "otherPane": {
        const other = tabs.partner;
        if (!other) return;
        tabs.select(other.id);
        break;
      }
      case "window":
        new Shell();
        return;
      case "private":
        new Shell(true);
        return;
      case "new":
        return this.open();
      case "close":
        return this.close(tabs.active.id);
      case "reopen":
        return this.reopen();
      case "pin":
        tabs.active.pinned = !tabs.active.pinned;
        tabs.sort();
        break;
      case "mute":
        wc.audioMuted = t.muted = !t.muted;
        break;
      case "duplicate":
        return this.open(t.url);
      case "previous":
      case "next": {
        const list = tabList(tabs.current).ordered;
        const next =
          list[
            (list.indexOf(tabs.active) + (command === "next" ? 1 : -1) + list.length) % list.length
          ];
        if (next) tabs.select(next.id);
        break;
      }
      case "bar":
        profile.prefs = { ...profile.prefs, bar: !profile.prefs.bar };
        store.set("prefs", profile.prefs);
        return refresh();
      case "chat":
        return this.paint("chat");
      case "revealChrome":
        return this.paint("revealChrome");
      case "sidebar":
        tabs.state.collapsed = !tabs.state.collapsed;
        break;
      case "back":
        if (t.error === "HTTPS unavailable") {
          // A cancelled redirect or timeout leaves the previous page in place.
          const current = wc.getURL();
          if (current !== new URL(t.url.replace(/^http:/, "https:")).href) {
            if (!destination(current)) return this.navigate(t, home);
            t.url = current;
            t.title = wc.getTitle();
            delete t.error;
            return this.changed();
          }
          if (!wc.navigationHistory.canGoBack()) return this.navigate(t, home);
        }
        wc.navigationHistory.goBack();
        return;
      case "forward":
        wc.navigationHistory.goForward();
        return;
      case "stop":
        wc.stop();
        return;
      case "reload":
        if (t.crashed || t.error) this.navigate(t, t.url);
        else wc.reload();
        return;
      case "workspace":
      case "palette": {
        const wc = this.displayed;
        if (!wc) return;
        // Native owner views sit above the shell. Start the capture before hiding
        // that view, and deliver it once, only to the window that requested it.
        const capture = Symbol();
        this.paletteCapture = capture;
        if (this.visible?.webContents === wc && web(t.url) && !t.loading && !wc.isLoading()) {
          void wc
            .capturePage()
            .then((image) => {
              if (
                this.paletteCapture !== capture ||
                this.win.isDestroyed() ||
                this.visible?.webContents !== wc ||
                wc.isDestroyed() ||
                image.isEmpty() ||
                this.win.webContents.getURL() !== chromeURL
              )
                return;
              this.paint(
                undefined,
                `data:image/jpeg;base64,${image.toJPEG(82).toString("base64")}`,
              );
            })
            .catch(() => {}); // An unavailable frame leaves the tinted backdrop.
        }
        return this.paint(command);
      }
      case "address":
      case "find":
        return this.paint(command);
      case "findNext":
      case "findPrevious":
        if (internal(this.front.url)) return this.paint("find");
        return this.search(command === "findNext" ? "next" : "previous");
      case "zoomIn":
      case "zoomOut":
      case "zoomReset": {
        if (!web(t.url)) return;
        const wc = this.displayed;
        if (!wc) return;
        const factor =
          command === "zoomReset" ? 1 : wc.getZoomFactor() * (command === "zoomIn" ? 1.1 : 1 / 1.1);
        wc.setZoomFactor(Math.max(0.3, Math.min(5, factor)));
        if (wc === this.page) store.set(`zoom:${new URL(t.url).origin}`, wc.getZoomFactor());
        break;
      }
      case "screenshot":
      case "fullScreenshot":
      case "copyScreenshot":
      case "savePDF":
        if (this.displayed) void this.capture(command, this.displayed);
        return;
      case "print":
        if (!hidden && web(t.url)) this.displayed?.print();
        return;
      case "tools":
        if (!hidden) wc.toggleDevTools();
        return;
      case "source":
        if (web(t.url)) this.open(`view-source:${t.url}`);
        return;
      case "bookmark":
        if (web(t.url)) {
          if (store.bookmarks.some((b) => b.url === t.url)) store.remove(t.url);
          else store.save({ ...t, folder: "" });
          refresh();
        }
        return;
      case "stopAgents":
        void savedTasks.stopAll();
        void control.stopAll().catch(() => this.run("agents"));
        return;
      case "agents": {
        const tab = tabs.current.tabs.find((t) => t.url === "browzer://agents/");
        if (!tab) return this.open("browzer://agents/");
        tabs.select(tab.id);
        break;
      }
      case "checkUpdates":
        void updates.check();
        if (t.url !== "browzer://settings/") this.open("browzer://settings/");
        if (!this.ready) this.showUpdatesOnReady = true;
        else this.paint("updates");
        return;
      case "settings":
      case "downloads":
      case "history":
      case "bookmarks":
        return this.open(`browzer://${command}/`);
      case "menu":
        if (!hidden) {
          const menu = popup();
          const bookmark = menu.getMenuItemById("bookmark");
          const current = Menu.getApplicationMenu()?.getMenuItemById("bookmark");
          if (bookmark && current) {
            bookmark.label = current.label;
            bookmark.enabled = current.enabled;
          }
          menu.popup({ window: this.win });
        }
        return;
      case "directory":
        if (!hidden)
          void dialog
            .showOpenDialog(this.win, { properties: ["openDirectory", "createDirectory"] })
            .then(({ filePaths }) => {
              if (filePaths[0]) {
                profile.folder = filePaths[0];
                store.set("folder", profile.folder);
                refresh();
              }
            });
        return;
      case "clear":
        if (!hidden)
          void dialog
            .showMessageBox(this.win, {
              message: "Clear browsing data?",
              detail:
                "Removes history, cookies, cache, site permissions, ad and tracker blocking exceptions, zoom and finished download records. Open tabs, bookmarks and downloaded files stay." +
                (profile.privateMode
                  ? ""
                  : " Saved chat history, task results and schedules are removed. Saved tasks stay."),
              buttons: ["Cancel", "Clear"],
              defaultId: 0,
              cancelId: 0,
            })
            .then(async ({ response }) => {
              if (response !== 1) return;
              try {
                await this.clearBrowsingData();
              } catch {
                this.paint(undefined, undefined, "Couldn’t clear all browsing data. Try again.");
              }
            });
        return;
    }
    this.changed();
  }
  async clearBrowsingData() {
    const { profile } = this;
    for (const w of windows)
      if (w.profile === profile) {
        w.cancel();
        w.tabs.closed = [];
      }
    if (importing?.owner.profile === profile) importing.cancelled = true;
    syncRecent();
    profile.store.clear();
    if (!profile.privateMode) savedTasks.clearResults();
    const clearedChats = profile.privateMode || chatHistory.remove();
    profile.exemptHosts.clear();
    refresh();
    await profile.clearData(
      [...windows].flatMap((w) => (w.profile === profile ? w.tabs.state.spaces : [])),
    );
    if (!clearedChats) throw Error("Couldn’t clear chat history");
  }
  act(a: Action) {
    const { store } = this.profile;
    switch (a[0]) {
      case "command":
        return this.run(a[1]);
      case "peek":
        if (this.peek?.tab.id === a[1]) this.finishPeek(a[2]);
        return;
      case "pair":
        return this.pair(a[1]);
      case "splitPane":
        if (a[1] === this.tabs.active.id) return this.pair(a[2], a[3]);
        return;
      case "divider":
        if (!this.peek && this.tabs.resizePane(a[1], a[2])) this.paint();
        return;
      case "filterRules": {
        if (!canImport(this)) return;
        const feedback: typeof this.filterResult = { result: "" };
        if (a[2]) feedback.request = a[2];
        feedback.result = applyFilterRules(bundled, a[1], (engine, skipped, line) => {
          store.set("filterRules", a[1]);
          filterRules = a[1];
          blocker = engine;
          for (const w of windows) w.filterResult = { result: "" };
          if (skipped) feedback.skipped = skipped;
          if (line) feedback.line = line;
        });
        this.filterResult = feedback;
        return refresh();
      }
      case "exemptSite": {
        const { exemptHosts, privateMode } = this.profile;
        const [, id, host, exempt] = a;
        if (!canExempt(this.front, id, host) || exemptHosts.has(host) === exempt) return;
        if (exempt) exemptHosts.add(host);
        else exemptHosts.delete(host);
        if (!privateMode) store.set("exemptHosts", [...exemptHosts]);
        refresh();
        return this.run("reload");
      }
      case "memory":
        if (!canImport(this) || !changeMemory(this.profile, a)) return;
        for (const w of windows)
          if (w.profile === this.profile) w.chat.syncMemory(a[1] === "delete" || a[1] === "clear");
        return refresh();
      case "chat":
        if (!quitting) void this.chat.act(a, this.profile.prefs);
        return;
      case "connections": {
        if (!canImport(this) || connections === "busy") return;
        const root = app.getAppPath();
        const resources = app.isPackaged ? process.resourcesPath : undefined;
        const helper = resources
          ? join(resources, "service/connections.js")
          : join(root, "../cli/connections.ts");
        const args = ["--no-install", helper, hidden || app.getPath("home"), ...a.slice(1)];
        connections = "busy";
        refresh();
        execFile(servicePaths(root, resources).bun, args, { timeout: 5000 }, (error, out) => {
          try {
            connections = error ? "failed" : JSON.parse(out);
          } catch {
            connections = "failed";
          }
          refresh();
        });
        return;
      }
      case "continueHttp": {
        const t = this.front;
        if (!canContinueHttp(t, a[1], a[2])) return;
        this.profile.allowedHttp.add(new URL(t.url).hostname);
        return this.navigate(t, t.url);
      }
      case "verification_open": {
        const site = verificationTarget(this.tabs.active.url, control.state(true), a[1]);
        if (!site) return;
        const space = this.tabs.verificationSpace;
        if (!space) {
          new Shell(false, newWindow(site));
          return;
        }
        if (space !== this.tabs.current) this.tabs.select(space.active);
        return this.open(site);
      }
      case "background":
        return this.open(a[1], true);
      case "muteTab": {
        const tab = this.tabs.current.tabs.find((t) => t.id === a[1]);
        if (tab) this.toggleMute(tab);
        return;
      }
      case "navigate": {
        const url = resolve(a[1], this.profile.prefs.engine);
        if (url && destination(url)) this.navigate(this.tabs.active, url);
        else if (url) this.outside(url);
        return;
      }
      case "bounds":
        if (a[2] > 0) this.paletteCapture = undefined;
        this.bounds = { x: a[1], y: a[2], inset: a[3], bottom: a[4] ?? pageInset };
        return this.layout();
      case "ready":
        this.ready = true;
        syncRecent();
        if (this.showUpdatesOnReady) this.paint("updates");
        else this.paint(this.tabs.active.url === home ? "address" : undefined);
        this.showUpdatesOnReady = false;
        if (!hidden) this.win.show();
        if (blocker === undefined) {
          blocker = "unavailable";
          void loadBlocker(
            join(app.getAppPath(), "dist", "lists"),
            join(app.getPath("userData"), "blocking.bin"),
          ).then((engine) => {
            bundled = engine;
            blocker = engine;
            if (filterRules)
              applyFilterRules(bundled, filterRules, (updated) => {
                blocker = updated;
              });
            refresh();
          });
        }
        return;
      case "takeoverReady":
        this.takeoverTab = a[1];
        updateTakeover();
        return;
      case "focusPage":
        if (!hidden) this.visible?.webContents.focus();
        return;
      case "select":
        this.tabs.select(a[1]);
        break;
      case "close":
        return this.close(a[1]);
      case "reopen":
        return this.reopen(a[1]);
      case "clearStale":
        return closeOlderTabs(this, a[1], a[2]).then((closed) => {
          if (!closed || this.win.isDestroyed()) return;
          syncRecent();
          this.changed();
        });
      case "undoClear":
        for (const tab of this.tabs.undoClear(a[1])) this.attach(tab);
        syncRecent();
        break;
      case "tabsMenu": {
        const t = this.tabs.current.tabs.find((t) => t.id === a[1]);
        if (t && !hidden) this.tabMenu(t);
        return;
      }
      case "move":
        this.tabs.move(a[1], a[2]);
        break;
      case "space": {
        const space = this.tabs.state.spaces.find((s) => s.id === a[1]);
        if (space) this.tabs.select(space.active);
        break;
      }
      case "create":
        this.attach(this.tabs.addSpace(a[1], a[2], !this.profile.privateMode && a[3]));
        break;
      case "editSpace":
        this.tabs.editSpace(a[1], a[2], a[3]);
        break;
      case "deleteSpace":
        return this.deleteSpace(a[1]);
      case "inbox":
        if (this.tabs.active.url !== "browzer://agents/") return;
        inbox.edit(a);
        return refresh();
      case "watchingTask":
        if (this.tabs.active.url === "browzer://agents/") this.watchingTask = a[1];
        return;
      case "makeDefault": {
        if (!canImport(this)) return;
        if (hidden) {
          defaultRequests.push("makeDefault");
          return;
        }
        if (!app.isPackaged) return;
        // ponytail: one system request per click. Never ask again after a refusal.
        const scheme = missingWebScheme();
        if (scheme) app.setAsDefaultProtocolClient(scheme);
        return this.paint();
      }
      case "notifications":
        if (!canImport(this)) return;
        regular.store.set("notifications", a[1]);
        mode = a[1];
        return refresh();
      case "agentPreset":
        if (!canImport(this)) return;
        return void control.setPreset(a[1]).then((applied) => {
          if (applied) {
            regular.prefs.agentPreset = a[1];
            regular.store.set("prefs", regular.prefs);
          }
          refresh();
        });
      case "reading":
        if (!this.readers.get(this.front)?.view) return;
        regular.prefs.reader = a[1];
        regular.store.set("prefs", regular.prefs);
        return refresh();
      case "adjustWorkspace": {
        // Consecutive changes can arrive before the renderer receives the first update.
        const [, id, patch] = a;
        if (id !== this.tabs.current.id) return;
        const p = this.profile.prefs;
        const look = p.appearance ?? {};
        const workspaces = { ...look.workspaces };
        const next = { ...workspaces[id], ...patch };
        if (Object.values(next).every((value) => value === undefined)) delete workspaces[id];
        else workspaces[id] = next;
        if (Object.keys(workspaces).length > 256) return;
        p.appearance = { ...look, workspaces };
        store.set("prefs", p);
        return refresh();
      }
      case "adjustLayout": {
        const p = this.profile.prefs;
        const id = a[1];
        if (id && id !== this.tabs.current.id) return;
        const base = resolveLook(p, id ?? "").arrangement;
        const layout = layoutSchema.safeParse({ ...base, ...a[2] }).data;
        if (!layout) return;
        const look = p.appearance ?? {};
        if (id) {
          const workspaces = { ...look.workspaces, [id]: { ...look.workspaces?.[id], layout } };
          if (Object.keys(workspaces).length > 256) return;
          p.appearance = { ...look, workspaces };
        } else {
          p.appearance = { ...look, layout };
          p.layout = layout.tabs === "Top" ? "horizontal" : "vertical";
        }
        store.set("prefs", p);
        return refresh();
      }
      case "display": {
        // A native picker may stay open while another window changes preferences.
        const p = this.profile.prefs;
        const { appearance, sites, agentAppearance, theme, layout } = a[1];
        if (appearance) {
          if ("wallpaper" in appearance && !selectWallpaper(this.profile, appearance.wallpaper))
            return;
          p.appearance = { ...p.appearance, ...appearance };
        }
        if (theme) p.theme = theme;
        if (layout) p.layout = layout;
        if (agentAppearance) p.agentAppearance = { ...p.agentAppearance, ...agentAppearance };
        if (sites && !this.profile.privateMode) {
          p.sites = { ...p.sites, ...sites };
          for (const w of windows)
            if (w.profile === this.profile)
              for (const view of w.views.values()) applySiteAppearance(view.webContents, p.sites);
        }
        store.set("prefs", p);
        return refresh();
      }
      case "prefs": {
        // Model changes and notice dismissal can arrive before either repaint.
        if (a[1] === "chat") {
          Object.assign(this.profile.prefs, a[2]);
          store.set("prefs", this.profile.prefs);
          return refresh();
        }
        a[1].chatModel = this.profile.prefs.chatModel;
        a[1].chatEffort = this.profile.prefs.chatEffort;
        // A stale preferences snapshot must never opt a profile back in.
        a[1].chatMemory = this.profile.prefs.chatMemory;
        a[1].reader = this.profile.prefs.reader;
        // Only an acknowledged change from regular Settings can update capacity.
        a[1].agentPreset = this.profile.prefs.agentPreset;
        // A stale settings window cannot bring back a retired suggestion.
        a[1].hints = this.profile.prefs.hints?.filter((h) => a[1].hints?.includes(h) ?? true);
        // General settings can be older than edits made in another window.
        const { theme, layout, appearance, sites, agentAppearance } = this.profile.prefs;
        Object.assign(a[1], { theme, layout, appearance, sites, agentAppearance });
        this.profile.prefs = a[1];
        store.set("prefs", a[1]);
        return refresh();
      }
      case "project": {
        if (this.profile.privateMode) return;
        const result = savedTasks.projects.change(a[1], false, this.front, savedTasks.list());
        if (result !== true)
          return this.paint(undefined, undefined, result || "Couldn’t update project.");
        const message = a[1][0] === "add" || a[1][0] === "create" ? "Project saved." : undefined;
        for (const w of windows) w.paint(undefined, undefined, w === this ? message : undefined);
        return;
      }
      case "openProject": {
        const project = savedTasks.projects
          .list(this.profile.privateMode)
          .find((p) => p.id === a[1]);
        if (!project) return;
        openProject(this.tabs, project);
        break;
      }
      case "folder": {
        const bookmarks = store.bookmarks;
        const b = bookmarks.find((item) => item.url === a[1]);
        if (a[3] && !bookmarks.some((item) => item.folder === a[2])) return refresh();
        if (b && b.folder !== a[2]) store.save({ ...b, folder: a[2] });
        return refresh();
      }
      case "deleteVisit":
        if (this.tabs.active.url !== "browzer://history/") return;
        store.deleteVisit(a[1]);
        return refresh();
      case "remove":
        store.remove(a[1]);
        return refresh();
      case "download":
        if (hidden && a[2] === "show") return;
        return this.profile.download(a[1], a[2]);
      case "revoke":
        store.grant(a[1], a[2]);
        return refresh();
      case "fill":
        return void this.fill(a[1]);
      case "answer": {
        const p = this.pending;
        if (p && p.prompt.id === a[1] && this.page === p.wc && performance.now() >= p.readyAt) {
          this.pending = null;
          if (a[2] !== "dismiss")
            for (const right of p.prompt.rights) store.grant(p.prompt.origin, right, a[2]);
          p.done(a[2] === "allow");
          refresh();
        }
        return;
      }
      case "find":
        this.find = a[1];
        return this.search(a[2]);
    }
    this.changed();
  }
}
function sender(e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) {
  return [...windows].find((w) =>
    trusted(w.win.webContents, e.sender, e.sender.mainFrame, e.senderFrame, e.senderFrame?.url),
  );
}
ipcMain.handle("theme", async (e, ...args) => {
  const w = sender(e);
  if (
    !w ||
    !canImport(w) ||
    quitting ||
    (hidden && (app.isPackaged || !process.env.BROWZER_APPEARANCE_CAPTURES))
  )
    return {};
  const id = w.tabs.active.id;
  const active = () =>
    !quitting && windows.has(w) && sender(e) === w && canImport(w) && w.tabs.active.id === id;
  const reply = await manageThemes(w.profile, w.win, args, active, themeSync);
  if (!active()) return {};
  refresh();
  return reply;
});
ipcMain.handle("chat-folder", async (e, ...args) => {
  const w = sender(e);
  if (!w || args.length || quitting || w.profile.privateMode) return null;
  const path = hidden
    ? process.env.BROWZER_CHAT_FOLDER
    : (await dialog.showOpenDialog(w.win, { properties: ["openDirectory", "createDirectory"] }))
        .filePaths[0];
  return path && !quitting && windows.has(w) && sender(e) === w ? w.chat.choose(path) : null;
});
ipcMain.on("chat-state", (e) => {
  if (!quitting) void sender(e)?.chat.inspect();
});
ipcMain.on("action", (e, ...args) => {
  const w = sender(e);
  if (!w || args.length !== 1) return;
  const parsed = action.safeParse(args[0]);
  if (parsed.success) w.act(parsed.data);
});
ipcMain.on("update", (e, ...args) => {
  if (args.length !== 1 || !canImport(sender(e))) return;
  const parsed = updateAction.safeParse(args[0]);
  if (!parsed.success) return;
  const [action, token] = parsed.data;
  if (action === "restart") void updates.restart();
  else if (action === "later") updates.later();
  else void updates.check(action === "remove" ? "" : token);
});
let passwords: Vault | undefined;
function canAuth() {
  return hidden
    ? !!(app as { smokeCrypto?: VaultCrypto }).smokeCrypto
    : process.platform === "darwin" && systemPreferences.canPromptTouchID();
}
function passwordAccess(w: Shell, active: () => boolean) {
  const smoke = passwordSmoke(
    hidden,
    app.getPath("userData"),
    (app as { smokeCrypto?: VaultCrypto }).smokeCrypto,
  );
  if (hidden && !smoke) throw new Error("unavailable");
  passwords ??= openVault(
    w.profile.store.db,
    smoke ? smoke.provider : safeStorage,
    smoke && process.env.BROWZER_TOTP_SMOKE ? () => 30000 : Date.now,
  );
  async function auth(reason: string) {
    if (smoke) return smoke.approved && active();
    await systemPreferences.promptTouchID(reason);
    return active();
  }
  return { vault: passwords, canAuth, auth, smoke };
}

ipcMain.handle("reveal-strong", (e, token) => {
  const picker = sender(e)?.picker;
  if (picker?.token === token) return picker?.strong;
});
ipcMain.handle("login-answer", async (e, ...args) => {
  const w = sender(e);
  const current = w?.login;
  const parsed = loginAnswer.safeParse(args);
  const missing = { error: "not_found" };
  if (!w || !current?.offer || !parsed.success || w.pending) return missing;
  const [id, choice] = parsed.data;
  const { binding, pending, offer } = current;
  const active = () =>
    w.login === current &&
    w.front.id === binding.tabId &&
    w.page?.mainFrame.origin === binding.origin;
  if (id !== offer.id || !active()) return missing;
  try {
    const access = passwordAccess(w, active);
    const result = await answerLogin({ ...access, pending }, id, binding, choice);
    if (w.login === current && ("ok" in result || choice === "dismiss")) {
      w.clearLogin();
      refresh();
    }
    return result;
  } catch {
    return { error: "unavailable" };
  }
});
ipcMain.handle("passwords", async (e, ...args) => {
  const w = sender(e);
  const refused = { error: "invalid_request" };
  if (!w || !canImport(w) || args.length !== 1) return refused;
  const tab = w.tabs.active.id;
  const active = () => windows.has(w) && w.tabs.active.id === tab && canImport(sender(e));
  const filters = [{ name: "CSV", extensions: ["csv"] }];
  try {
    const { vault, canAuth, auth, smoke } = passwordAccess(w, active);
    let exported = 0;
    const handle = passwordsHandler({
      store: w.profile.store,
      vault,
      canAuth,
      auth,
      async pickCsv() {
        const path = smoke
          ? smoke.input
          : (
              await dialog.showOpenDialog(w.win, {
                filters,
                properties: ["openFile"],
              })
            ).filePaths[0];
        if (!path) return;
        const text = await readPasswordFile(path);
        return active() ? text : undefined;
      },
      async saveCsv(text, count) {
        if (!active()) return false;
        const path = smoke
          ? smoke.output
          : (
              await dialog.showSaveDialog(w.win, {
                filters,
                defaultPath: "browzer passwords.csv",
              })
            ).filePath;
        if (!path || !active()) return false;
        await writePasswordFile(path, text);
        exported = count;
        return true;
      },
    });
    const result = await handle(args[0]);
    if (["import", "remove", "fill-touch-id"].includes(args[0]?.op)) refresh();
    if (!active()) return refused;
    return "omitted" in result ? { ...result, exported } : result;
  } catch {
    return { error: "unavailable" };
  }
});
// A profile path comes only from the native picker. The renderer gets a per-tab ID.
const importFolders = new WeakMap<Shell, FolderChoice & { tab: string }>();
let importing: { owner: Shell; cancelled: boolean } | undefined;
ipcMain.handle("browser-import", async (e, ...args) => {
  const w = sender(e);
  if (!w || !canImport(w) || args.length !== 1)
    return { error: "Open Settings in a regular window." };
  if (args[0]?.op === "cancel") {
    if (importing?.owner === w) importing.cancelled = true;
    return {};
  }
  if (importing) return { error: "Another import is running. Try again in a moment." };
  const job = { owner: w, cancelled: false };
  importing = job;
  const tab = w.tabs.active.id;
  const before = w.profile.store.historyRevision;
  if (["list", "profiles"].includes(args[0]?.op)) importFolders.delete(w);
  const folder = importFolders.get(w);
  try {
    const result = await browserImport(
      w.profile.store,
      hidden || app.getPath("appData"),
      args[0],
      (percent) => {
        if (
          job.cancelled ||
          quitting ||
          !windows.has(w) ||
          w.tabs.active.id !== tab ||
          !canImport(sender(e))
        )
          throw new DOMException("Cancelled", "AbortError");
        if (percent) e.sender.send("import-progress", percent);
      },
      async (kind) => {
        const history = kind === "historyFile";
        if (hidden) return join(hidden, history ? "History.json" : "bookmarks.html");
        const result = await dialog.showOpenDialog(w.win, {
          properties: ["openFile"],
          filters: history
            ? [{ name: "History", extensions: ["json"] }]
            : [{ name: "Bookmarks", extensions: ["html", "htm"] }],
        });
        return result.filePaths[0];
      },
      {
        ...(process.platform === "darwin" && {
          safari: hidden ? join(hidden, "Safari") : join(app.getPath("home"), "Library", "Safari"),
        }),
        selected: folder?.tab === tab ? folder : undefined,
        async choose() {
          const path = hidden
            ? join(hidden, "Google", "Chrome", "Default")
            : (
                await dialog.showOpenDialog(w.win, {
                  title: "Choose a browser profile folder",
                  properties: ["openDirectory", "showHiddenFiles"],
                })
              ).filePaths[0];
          if (!path || w.tabs.active.id !== tab || !canImport(sender(e))) return;
          const choice = { id: newId(), path, tab };
          importFolders.set(w, choice);
          return choice;
        },
      },
    );
    if (result.runs || before !== w.profile.store.historyRevision) refresh();
    return result;
  } finally {
    importing = undefined;
  }
});
ipcMain.handle("history", (e, ...args) => {
  const w = sender(e);
  const q = query.safeParse(args[0]);
  if (!w || args.length !== 1 || !q.success) return [];
  return typeof q.data === "string"
    ? w.profile.store.search(q.data)
    : w.profile.store.historyPage(q.data);
});
ipcMain.handle("savedResult", (e, ...args) => {
  const w = sender(e);
  return savedTasks.readResult(
    args,
    w && !quitting
      ? { privateMode: w.profile.privateMode, agents: w.tabs.active.url === "browzer://agents/" }
      : undefined,
  );
});
const canRunTask = () => control.canRunTask(quitting);
ipcMain.handle("saved", (e, ...args) => {
  const w = sender(e);
  if (!w || quitting || args.length !== 1) return "Couldn’t update saved tasks.";
  return savedTasks.act(args[0], {
    privateMode: w.profile.privateMode,
    agents: w.tabs.active.url === "browzer://agents/",
    library: w.tabs.active.url === "browzer://bookmarks/",
    available: canRunTask(),
  });
});
ipcMain.handle("agent", (e, ...args) => {
  const w = sender(e);
  if (!w || args.length !== 1 || w.tabs.active.url !== "browzer://agents/") return false;
  const a = agentAction.safeParse(args[0]);
  if (!a.success) return false;
  if (
    (a.data[0] === "approve_once" ||
      a.data[0] === "always_allow" ||
      a.data[0] === "verification_resolve") &&
    performance.now() < w.approveAfter
  )
    return false;
  if (a.data[0] === "emergency_stop") void savedTasks.stopAll();
  return control.act(a.data);
});
ipcMain.handle("remote", (e, ...args) => {
  const w = sender(e);
  if (w?.tabs.active.url !== "browzer://agents/" || args.length !== 1) return false;
  if (!hidden && (!w.win.isFocused() || !e.sender.isFocused())) return false;
  const request = remote.safeParse(args[0]);
  return (
    request.success &&
    control.remote(
      w,
      request.data,
      async ({ multiple, extensions, suggestedFile, fileOrigin }, suggested) => {
        if (suggested) {
          if (!suggestedFile || !fileOrigin) return null;
          const result = await dialog.showOpenDialog(w.win, {
            message: `Choose the folder containing “${suggestedFile}”. You’ll confirm before sharing.`,
            properties: ["openDirectory", "noResolveAliases"],
          });
          const folder = result.filePaths[0];
          if (result.canceled || !folder) return null;
          return confirmUpload(folder, suggestedFile, fileOrigin, async (options) => {
            const { response } = await dialog.showMessageBox(w.win, options);
            return (
              response === 1 &&
              !quitting &&
              sender(e) === w &&
              w.tabs.active.url === "browzer://agents/"
            );
          });
        }
        const result = await dialog.showOpenDialog(w.win, {
          ...(fileOrigin && { message: `Choose files to share with ${fileOrigin}` }),
          properties: multiple ? ["openFile", "multiSelections"] : ["openFile"],
          filters: extensions.length
            ? [
                { name: "Suggested files", extensions },
                { name: "All files", extensions: ["*"] },
              ]
            : [],
        });
        return result.canceled ? null : result.filePaths;
      },
    )
  );
});
ipcMain.on("thumbnails", (e, enabled) => {
  const w = sender(e);
  if (!w) return;
  if (enabled !== true || !control.gridVisible(w, !!hidden)) return control.preview.leave(w);
  control.thumbnails(w, (frame) => {
    if (sender(e) === w && control.gridVisible(w, !!hidden)) e.reply("thumbnails", frame);
  });
});
ipcMain.on("preview", (e, ...args) => {
  const w = sender(e);
  if (w?.tabs.active.url !== "browzer://agents/" || args.length !== 2) return;
  const [key, tabId] = args;
  if (!id.safeParse(key).success) return;
  if (tabId === null) {
    if (key === w.previewKey) void control.preview.stop(w);
    return;
  }
  if (!id.safeParse(tabId).success) return;
  if (!hidden && (!w.win.isVisible() || w.win.isMinimized()))
    return e.reply("preview", key, "paused");
  // The old listener needs its pause notice before its key is replaced.
  void control.preview.stop(w);
  w.previewKey = key;
  control.watch(w, tabId, (update) => {
    if (update === "paused" || update === "unavailable") updateTakeover();
    if (
      w.previewKey === key &&
      !w.win.isDestroyed() &&
      w.tabs.active.url === "browzer://agents/" &&
      sender(e) === w
    )
      e.reply("preview", key, update);
  });
});
ipcMain.handle("timeline", (e, ...args) => {
  const w = sender(e);
  const task = id.safeParse(args[0]);
  return w?.tabs.active.url === "browzer://agents/" && args.length === 1 && task.success
    ? control.timeline(task.data)
    : null;
});
let checkingQuit = false;
async function closeForQuit() {
  if (checkingQuit) return false;
  checkingQuit = true;
  const closed: Shell[] = [];
  try {
    for (const w of [...windows]) {
      if (!(await w.closePages())) {
        for (const previous of closed) previous.win.close();
        return false;
      }
      closed.push(w);
    }
    return true;
  } finally {
    checkingQuit = false;
  }
}
function prepareQuit() {
  if (regular) save();
  const pending = regular?.store.runs.find((r) => !r.imported);
  if (pending) regular.store.undo(pending.id);
  quitting = true;
  themeSync?.stop();
  savedTasks?.suspend();
  return Promise.allSettled([
    savedTasks ? savedTasks.stopAll().then(() => control.close()) : control.close(),
    ...closingChats,
    ...(regular?.clearing ?? []),
    ...[...windows].map((w) => w.chat.close()),
  ]);
}
app.on("before-quit", (e) => {
  if (quitting) return;
  e.preventDefault();
  void closeForQuit().then((closed) => {
    if (closed) void prepareQuit().finally(() => app.quit());
  });
});
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
app.on("activate", () => {
  if (regular && !windows.size && !hidden) new Shell();
});
// macOS delivers open-url to the running instance, or before ready on cold launch.
const pendingLinks: string[] = [];
function openLink(url: string) {
  const w = [...windows].findLast((w) => !w.profile.privateMode);
  if (!w) {
    new Shell(false, newWindow(url));
    return;
  }
  w.open(url);
  // A new window shows itself after its chrome is ready.
  if (!hidden && w.ready) w.win.show();
}
app.on("open-url", (event, address) => {
  event.preventDefault();
  const url = incomingLink(address);
  if (!url || quitting) return;
  if (regular) openLink(url);
  else pendingLinks.push(url);
});
void app.whenReady().then(() => {
  // Keep productName unchanged until Electron captures the existing macOS Keychain name.
  app.setName("Browzer");
  if (!app.isPackaged && !hidden)
    app.dock?.setIcon(join(app.getAppPath(), "../../scripts/Browzer.png"));
  app.setAboutPanelOptions({ applicationVersion: desktopVersion(app) });
  const ui = session.fromPartition("chrome");
  ui.setPermissionRequestHandler((_, __, done) => done(false));
  ui.setPermissionCheckHandler(() => false);
  const csp =
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; object-src 'none'; form-action 'none'; frame-ancestors 'none'";
  const html =
    '<!doctype html><html lang="en"><meta charset="utf-8"><title>Browzer</title><link rel="stylesheet" href="/style.css"><body><div id="root"></div><script src="/chrome.js"></script></body></html>';
  ui.protocol.handle("browzer", ({ url }) => {
    const headers = { "Content-Security-Policy": csp, "X-Content-Type-Options": "nosniff" };
    if (url.startsWith(chromeURL + "wallpaper/")) {
      const saved = regular.store.get("wallpaper") as import("./wallpaper").Wallpaper | null;
      if (saved) {
        const base = chromeURL + "wallpaper/" + saved.id;
        if (url === base || url === base + "/motion") {
          const motion = url === base ? undefined : saved.motion;
          return new Response(Buffer.from(motion?.data ?? saved.jpg, "base64"), {
            headers: {
              ...headers,
              "Content-Type": motion?.type ?? "image/jpeg",
              "Cache-Control": "no-store",
            },
          });
        }
      }
      return new Response(null, { status: 404 });
    }
    if (url === chromeURL)
      return new Response(html, { headers: { ...headers, "Content-Type": "text/html" } });
    for (const file of ["chrome.js", "style.css"])
      if (url === chromeURL + file)
        return new Response(readFileSync(join(app.getAppPath(), "dist", file)), {
          headers: {
            ...headers,
            "Content-Type": file.endsWith(".js") ? "application/javascript" : "text/css",
          },
        });
    return new Response(null, { status: 404 });
  });
  reading = readerSession();
  regular = profile(false);
  themeSync = new ThemeSync(regular, refresh);
  themeSync.start();
  if (!hidden) restoreIcon(regular);
  chatHistory = new ChatHistory(regular.store, (removed) => {
    for (const w of windows) if (w.profile === regular) w.chat.syncHistory(removed);
  });
  const taskRoot = app.getPath("userData");
  clearTaskFolders(taskRoot);
  savedTasks = new SavedTasks(
    regular.store,
    (input) =>
      runTask(input, {
        root: taskRoot,
        discover: async () => {
          const agents = await discoverAgents(
            agentPath()
              .split(delimiter)
              .map((dir) => join(dir, "codex")),
          );
          const codex = agents.find((a) => a.agent === "codex");
          return codex?.status === "supported" ? codex.file : undefined;
        },
        connect: () => connect({ name: "Saved task", socketPath }),
        spawn: (file, cwd, emit, token) =>
          new CodexChat(
            file,
            cwd,
            emit,
            desktopLauncher(app.getAppPath(), app.isPackaged ? process.resourcesPath : undefined),
            { token, socketPath },
          ),
        stop: (id) => stopSession(control, id),
        read: (id, signal) => control.task(id, signal),
      }),
    refresh,
    { ...clock, available: canRunTask },
  );
  powerMonitor.on("suspend", () => savedTasks.suspend());
  powerMonitor.on("resume", () => savedTasks.resume());
  const savedRules = regular.store.get("filterRules");
  if (typeof savedRules === "string") filterRules = savedRules;
  setInterval(sleepTabs, 60_000).unref();
  inbox = createInbox(regular.store);
  const saved = regular.store.get("notifications");
  if (saved === "everything" || saved === "off") mode = saved;
  if (hidden) {
    Object.assign(app, { notifications: records, defaultRequests });
    // The renderer bridge only grants identity access. Keep fixture submissions
    // on the main-process side of the isolated smoke app.
    const origin = process.env.BROWZER_LOAD_ORIGIN;
    if (origin && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
      Object.assign(app, {
        trackFixtureGrid(count: (event: "start" | "frame") => void) {
          // biome-ignore lint/complexity/useLiteralKeys: local counters only in the isolated smoke app.
          const client = control["client"];
          if (!client) throw Error("Service unavailable");
          const subscribe = client.preview_subscribe;
          client.preview_subscribe = (...args) => {
            count("start");
            return subscribe(...args);
          };
          client.onPreview(() => count("frame"));
        },
        grantFixtureSubmit: (agentId: string) =>
          // biome-ignore lint/complexity/useLiteralKeys: the control client stays private outside smoke tests.
          control["client"]?.grant_create({
            agentId,
            operation: "submit",
            resources: [origin],
            reusable: false,
            expiresAt: Date.now() + 120000,
          }),
      });
  }
  const smoke = app as { updateRequests?: number; sleepTabs?: typeof sleepTabs };
  if (hidden) smoke.sleepTabs = sleepTabs;
  if (hidden) smoke.updateRequests = 0;
  updates = updater(
    app.isPackaged ? desktopVersion(app) : "",
    !!hidden,
    regular.store,
    safeStorage,
    autoUpdater,
    hidden
      ? async () => {
          smoke.updateRequests = (smoke.updateRequests ?? 0) + 1;
          throw Error("Updates disabled");
        }
      : fetch,
    prepareUpdate,
    updateChanged,
    control,
    () => hasDownloads(regular, windows),
    closeForQuit,
  );
  if (updates.state.status !== "unavailable") {
    const check = () => void updates.check();
    setTimeout(check, 30_000).unref();
    setInterval(check, 4 * 60 * 60_000).unref();
    // Squirrel closes windows before before-quit. Preserve the session while it is still intact.
    autoUpdater.on("before-quit-for-update", () => void prepareQuit().catch(() => {}));
  }
  // Standalone owner smoke runs don't need a second browser.
  if (hidden && process.env.BROWZER_TIMELINE_CAPTURES) Object.assign(app, { control });
  else if (
    !hidden ||
    !(
      process.env.BROWZER_NOTES_CAPTURES ||
      process.env.BROWZER_FILL_TOUCH_ID_SMOKE ||
      process.env.BROWZER_TOTP_SMOKE ||
      process.env.BROWZER_READER_CAPTURES ||
      process.env.BROWZER_PIP_SMOKE ||
      spaceSmoke ||
      process.env.BROWZER_TRANSLATE_SMOKE ||
      process.env.BROWZER_IMPORT_CAPTURES ||
      process.env.BROWZER_FILTER_CAPTURES ||
      process.env.BROWZER_PEEK_CAPTURES ||
      process.env.BROWZER_SPLIT_CAPTURES ||
      process.env.BROWZER_CAPTURE_DIR ||
      process.env.BROWZER_RECENT_CAPTURES
    )
  )
    void control.start();
  popup = menus(
    (c) => {
      const w = focused();
      if (w) w.run(c);
      else if (c === "checkUpdates") new Shell().run(c);
      else if (c === "stopAgents") void control.stopAll().catch(() => {});
      else if (["window", "new", "private"].includes(c)) new Shell(c === "private");
    },
    (i) => focused()?.select(i),
    () => updateTakeover()?.send("takeover"),
    (id) => focused()?.reopen(id),
    () => focused()?.translate(),
  );
  updateChanged();
  const states = regular.prefs.startup === "restore" ? restore(regular.store.get("session")) : [];
  const restored = states.map((state) => new Shell(false, state));
  // A window may have been discarded or a previous deletion interrupted. Failed
  // clears remain registered for the next launch or Clear browsing data.
  void regular
    .clearData(
      states.flatMap((w) => w.spaces),
      "orphans",
    )
    .catch(() => console.warn("Couldn’t clear unused workspace data."));
  if (!restored.length && !pendingLinks.length) new Shell();
  if (spaceSmoke) Object.assign(app, { spaceShell: focused() });
  if (hidden && process.env.BROWZER_TRANSLATE_SMOKE)
    Object.assign(app, { translateShell: focused() });
  // Restored windows can finish loading out of order. Keep the incoming tab in front.
  const target = restored.pop();
  if (!hidden && target && pendingLinks.length)
    for (const w of restored)
      w.win.once("show", () => {
        if (target.ready && !target.win.isDestroyed()) target.win.show();
      });
  for (const url of pendingLinks.splice(0)) openLink(url);
  save();
});
