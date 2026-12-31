import {
  type ErrorCode,
  type Output,
  operations,
  type PreviewFrame,
  type PreviewPointer,
  type ServiceEvent,
} from "@browzer/protocol";
import { z } from "zod";
import type { Connections } from "../cli/connections";
import type { AgentState } from "./agent-model";
import { layout, type Pack, type Theme, workspace } from "./appearance";
import type { ChatState } from "./chat/host";
import type { ImportReply, ImportRequest } from "./import";
import type { LoginChoice, LoginOffer, LoginReply } from "./login";
import { type MemoryEntry, memoryText } from "./memory";
import {
  colours,
  type FindResult,
  type Preferences,
  preferences,
  type Split,
  type Tab,
  type WindowState,
  web,
  workspaceName,
} from "./model";
import type { Mode } from "./notify";
import type { PasswordReply, PasswordRequest } from "./passwords";
import { type Project, projectChange } from "./projects";
import type { SavedAction, SavedRow } from "./saved-tasks";
import type { UpdateState } from "./updater";

export const chromeURL = "browzer://chrome/";
export const captures = ["screenshot", "fullScreenshot", "copyScreenshot", "savePDF"] as const;
export type Capture = (typeof captures)[number];
export function captureName(title: string, privateMode: boolean, date = new Date()) {
  const time = date.toISOString().slice(0, 19).replace("T", " ").replaceAll(":", "-");
  const clean = privateMode ? "" : title.replace(/[\p{Cc}\p{Cf}/\\:*?"<>|]+/gu, " ").trim();
  const short = [...clean].slice(0, 48).join("");
  const name = short.replace(/^\.+|[. ]+$/g, "").trim();
  return `${name || "Page"} ${time} UTC`;
}
export function captureFits(width: number, height: number) {
  return width > 0 && height > 0 && height <= 12000 && width * height <= 24000000;
}
export function canCapture(url: string, committed: string, visible: boolean, loading: boolean) {
  return visible && !loading && web(url) && url === committed;
}
export function canPictureInPicture(
  page: { getURL(): string; isLoadingMainFrame(): boolean },
  owner: object | undefined,
  displayed: object | undefined,
  url: string,
) {
  return (
    page === owner &&
    page === displayed &&
    web(url) &&
    page.getURL() === url &&
    !page.isLoadingMainFrame()
  );
}

// Sent to the top frame as source. Keep this function self-contained.
export function pictureInPictureTarget<
  T extends Pick<
    HTMLVideoElement,
    "paused" | "ended" | "videoWidth" | "videoHeight" | "disablePictureInPicture"
  > & { getBoundingClientRect(): { width: number; height: number } },
>(active: Element | null, videos: Iterable<T>) {
  if (active) return "exit";
  let best: T | undefined;
  let area = 0;
  for (const video of videos) {
    if (video.disablePictureInPicture || video.ended || !video.videoWidth || !video.videoHeight)
      continue;
    const { width, height } = video.getBoundingClientRect();
    const size = width * height;
    if (!best || (best.paused !== video.paused ? best.paused : size > area)) {
      best = video;
      area = size;
    }
  }
  return best;
}
export const commands = [
  "new",
  "close",
  "reopen",
  "window",
  "private",
  "back",
  "forward",
  "reload",
  "reader",
  "pictureInPicture",
  "stop",
  "address",
  "palette",
  "find",
  "findNext",
  "findPrevious",
  "zoomIn",
  "zoomOut",
  "zoomReset",
  ...captures,
  "print",
  "source",
  "tools",
  "bookmark",
  "history",
  "bookmarks",
  "downloads",
  "settings",
  "checkUpdates",
  "agents",
  "stopAgents",
  "revealChrome",
  "sidebar",
  "chat",
  "next",
  "previous",
  "split",
  "otherPane",
  "bar",
  "duplicate",
  "mute",
  "pin",
  "clear",
  "directory",
  "workspace",
  "menu",
] as const;
export type Command = (typeof commands)[number];
export const rights = ["camera", "microphone", "location", "notifications", "popups"] as const;
export type Right = (typeof rights)[number];
export type Decision = "allow" | "block";
export type Grant = { origin: string; right: Right; decision: Decision };
export type Entry = { url: string; title: string };
export type Visit = Entry & { time: number };
const storedVisit = z.object({
  rowid: z.int().positive(),
  url: z.string().refine(web),
  time: z.number(),
  title: z.string(),
});
export type StoredVisit = z.infer<typeof storedVisit>;
export type Bookmark = Entry & { folder: string };
export type Transfer = {
  id: string;
  name: string;
  path: string;
  state: string;
  received: number;
  total: number;
};
export function chatSelection(
  models: ChatState["models"],
  { chatModel, chatEffort }: Pick<Preferences, "chatModel" | "chatEffort">,
) {
  const selected = models.find((m) => m.model === chatModel);
  const current = selected ?? models.find((m) => m.isDefault);
  const efforts = current?.supportedReasoningEfforts.map((e) => e.reasoningEffort) ?? [];
  return {
    model: selected?.model,
    effort: efforts.find((e) => e === chatEffort),
    efforts,
  };
}
export const promptDelay = 500;
export type Prompt = { id: string; origin: string; rights: Right[]; external: string };
export type State = WindowState & {
  agentChoices?: { id: string; name: string | null }[];
  themeFolder?: string;
  themeSync?: import("./theme-sync").ThemeSync["status"];
  reader?: "available" | "active";
  split?: Split;
  peek?: Tab;
  backdrop?: string;
  message?: string;
  paletteStill?: string;
  findResult?: FindResult;
  undoClear: { id: string; expires: number; count: number } | null;
  private: boolean;
  agents: AgentState & { presetFailed?: boolean };
  update: UpdateState;
  defaultBrowser?: boolean;
  fillTouchID?: { enabled: boolean; available: boolean };
  connections?: Connections | "busy" | "failed";
  notifications: Mode;
  blocking: { available: boolean; blocked: number; exempt: boolean };
  filterRules?: { text: string; result: string; request?: string; skipped?: number; line?: number };
  prefs: Preferences;
  memory?: MemoryEntry[];
  folder: string;
  grants: Grant[];
  recent: (Entry & { id: string })[];
  historyRevision: number;
  bookmarks: Bookmark[];
  projects?: Project[];
  projectTasks?: (Pick<SavedRow, "id" | "name" | "mode"> & { outcome: string; running: boolean })[];
  downloads: Transfer[];
  back: boolean;
  forward: boolean;
  zoom: number;
  prompt: Prompt | null;
  login?: LoginOffer;
  canFill?: boolean;
  fill?: { id: string; username: string; otp?: boolean }[] | { generate: string } | FillError;
};
export const id = z.string().uuid();
type FillError = "stale" | "none" | "unavailable";
export const fillProbe = z.strictObject({
  token: id,
  length: z.number().optional(),
  otp: z.boolean().optional(),
});
export const loginMessage = z.strictObject({
  username: z.string(),
  password: z.string(),
  destination: z.string(),
});
export const loginAnswer = z.tuple([id, z.enum(["save", "update", "never", "dismiss"])]);
export const agentAction = z.union([
  z.tuple([z.literal("display"), z.enum(["pin", "unpin", "archive", "restore"]), id]),
  z.tuple([z.literal("display"), z.literal("archive_all")]),
  z.tuple([z.literal("usage"), operations.agent_usage.input]),
  z.tuple([z.literal("verification_resolve"), operations.verification_resolve.input]),
  z.tuple([z.enum(["restart", "replace", "refresh", "emergency_stop", "emergency_resume"])]),
  z.tuple([
    z.literal("sign_in"),
    z.string().trim().min(1).max(80),
    z.string().trim().max(8192).refine(web),
  ]),
  z.tuple([z.enum(["save_sign_in", "cancel_sign_in", "delete_identity"]), id]),
  z.tuple([
    z.enum(["pause", "resume", "stop", "revoke", "approve_once", "always_allow", "reject"]),
    id,
  ]),
  z.tuple([
    z.literal("grant"),
    id,
    z.literal("identity"),
    z.string().trim().min(1).max(256),
    z.boolean(),
  ]),
]);
export type AgentAction = z.infer<typeof agentAction>;
const text = z.string().max(8192);
export const action = z.union([
  z.tuple([z.literal("project"), projectChange]),
  z.tuple([z.literal("openProject"), id]),
  z.tuple([z.literal("memory"), z.literal("enabled"), z.boolean()]),
  z.tuple([z.literal("memory"), z.literal("add"), memoryText]),
  z.tuple([z.literal("memory"), z.literal("delete"), id]),
  z.tuple([z.literal("memory"), z.literal("clear")]),
  z.tuple([
    z.literal("chat"),
    z.enum(["stop", "close", "retry", "history", "back", "clearHistory"]),
  ]),
  z.tuple([z.literal("chat"), z.enum(["history", "deleteHistory"]), id]),
  z.tuple([z.literal("chat"), z.literal("saveHistory"), z.boolean()]),
  z.tuple([z.literal("chat"), z.literal("start"), text.startsWith("/")]),
  z.tuple([
    z.literal("chat"),
    z.literal("send"),
    text.refine((s) => s.trim().length > 0),
    id.optional(),
    z.literal("skipMemory").optional(),
  ]),
  z.tuple([z.literal("chat"), z.literal("decide"), id, z.enum(["allow", "deny"])]),
  z.tuple([z.literal("command"), z.enum(commands)]),
  z.tuple([z.literal("connections")]),
  z.tuple([
    z.literal("connections"),
    z.enum(["codex", "claude", "cursor"]),
    z.enum(["Connect", "Repair", "Remove"]),
  ]),
  z.tuple([z.enum(["select", "close", "muteTab", "tabsMenu", "space", "pair", "reopen"]), id]),
  z.tuple([z.literal("peek"), id, z.enum(["close", "tab", "split"])]),
  z.tuple([z.literal("splitPane"), id, id, z.enum(["right", "down"])]),
  z.tuple([z.literal("divider"), z.number().min(0).max(1), id.optional()]),
  z.tuple([z.literal("clearStale"), id, z.array(id)]),
  z.tuple([z.literal("undoClear"), id]),
  z.tuple([z.literal("move"), id, id]),
  z.tuple([z.literal("create"), workspaceName, z.enum(colours), z.boolean().optional()]),
  z.tuple([z.literal("editSpace"), id, workspaceName, z.enum(colours)]),
  z.tuple([z.literal("deleteSpace"), id]),
  z.tuple([z.literal("background"), text.refine(web)]),
  z.tuple([z.literal("navigate"), text.trim().min(1)]),
  z.tuple([z.literal("verification_open"), id]),
  z.tuple([z.literal("continueHttp"), id, z.string()]),
  z.tuple([z.literal("exemptSite"), id, text.min(1), z.boolean()]),
  z.tuple([z.literal("filterRules"), z.string(), id.optional()]),
  z.tuple([z.literal("notifications"), z.enum(["everything", "needed", "off"])]),
  z.tuple([z.literal("agentPreset"), operations.service_preset.input.shape.preset]),
  z.tuple([z.literal("inbox"), z.enum(["read", "dismiss"]), id]),
  z.tuple([z.literal("inbox"), z.enum(["readAll", "clear"])]),
  z.tuple([z.literal("watchingTask"), id.nullable()]),
  z.tuple([z.literal("reading"), preferences.shape.reader.removeDefault()]),
  z.tuple([z.literal("prefs"), preferences]),
  z.tuple([z.literal("adjustLayout"), id.nullable(), layout.partial()]),
  z.tuple([z.literal("adjustWorkspace"), id, workspace]),
  z.tuple([
    z.literal("display"),
    preferences
      .pick({
        appearance: true,
        layout: true,
        theme: true,
        sites: true,
        agentAppearance: true,
      })
      .partial(),
  ]),
  z.tuple([
    z.literal("prefs"),
    z.literal("chat"),
    preferences.pick({ chatModel: true, chatEffort: true }),
  ]),
  z.tuple([z.literal("folder"), text.refine(web), z.string().trim().max(80)]),
  // Firefox imports up to 80 Unicode characters, which may occupy 160 UTF-16 units.
  z.tuple([z.literal("folder"), text.refine(web), z.string().max(160), z.literal("existing")]),
  z.tuple([z.literal("deleteVisit"), storedVisit]),
  z.tuple([z.literal("remove"), text.refine(web)]),
  z.tuple([z.literal("download"), id, z.enum(["cancel", "pause", "resume", "show"])]),
  z.tuple([z.literal("fill"), z.union([id, z.enum(["open", "dismiss"])])]),
  z.tuple([z.literal("answer"), id, z.enum(["allow", "block", "dismiss"])]),
  z.tuple([z.literal("revoke"), text.refine(web), z.enum(rights)]),
  z.tuple([z.literal("find"), z.string().max(1024), z.enum(["start", "next", "previous", "stop"])]),
  z.tuple([
    z.literal("bounds"),
    z.int().min(0).max(4096),
    z.int().min(0).max(4096),
    z.int().min(0).max(16384),
    z.int().min(0).max(128).optional(),
  ]),
  z.tuple([z.literal("takeoverReady"), id.nullable()]),
  z.tuple([z.literal("focusPage")]),
  z.tuple([z.literal("makeDefault")]),
  z.tuple([z.literal("ready")]),
]);
export type Action = z.infer<typeof action>;
const searchTerm = z.string().max(8192);
const historyQuery = z.object({
  q: searchTerm,
  day: z.iso.date().optional(),
  after: storedVisit.pick({ time: true, rowid: true }).optional(),
});
export const query = z.union([searchTerm, historyQuery]);
export type HistoryQuery = z.infer<typeof historyQuery>;
export type HistoryPage = { rows: StoredVisit[]; more: boolean };
export type Signal =
  "revealChrome" | "chat" | "address" | "palette" | "find" | "workspace" | "updates";
const chooser = operations.files_answer.input.omit({ paths: true, fileId: true });
export const remote = z.union([
  z.tuple([z.literal("takeover"), operations.takeover.input]),
  z.tuple([z.literal("handback"), operations.handback.input]),
  z.tuple([z.literal("release"), operations.handback.input]),
  z.tuple([z.literal("human_input"), operations.human_input.input]),
  z.tuple([z.literal("files_choose"), chooser]),
  z.tuple([z.literal("files_suggested"), chooser]),
  z.tuple([z.literal("files_answer"), chooser.extend({ paths: z.null() })]),
]);
export type Remote = z.infer<typeof remote>;
export type Chooser = {
  suggestedFile?: string | undefined;
  fileOrigin?: string | undefined;
  tabId: string;
  generation: number;
  requestId: string;
  multiple: boolean;
  extensions: string[];
};
export function takeoverReady(
  status: string,
  generation: number | null,
  busy: boolean,
  held: boolean,
) {
  return status === "Live" && generation === null && !busy && !held;
}
export function verificationTarget(url: string, state: AgentState, recordId: string) {
  if (url !== "browzer://agents/") return;
  const record = state.centre?.verifications.find((item) => item.id === recordId);
  if (record && web(record.site)) return record.site;
}
export function takeoverTarget(
  view: { owner: object; tabId: string; generation: number | null } | undefined,
  owner: object | undefined,
  tabId?: string | null,
) {
  return !!view && view.owner === owner && view.tabId === tabId && view.generation === null;
}
export type PreviewUpdate =
  PreviewFrame | PreviewPointer | Chooser | "takeover" | "paused" | "unavailable" | "released";
export function canImport(w?: {
  profile: { privateMode: boolean };
  tabs: { active: { url: string } };
}) {
  return !!w && !w.profile.privateMode && w.tabs.active.url === "browzer://settings/";
}
export const updateAction = z.union([
  z.tuple([z.enum(["restart", "later", "remove"])]),
  z.tuple([
    z.literal("token"),
    z
      .string()
      .trim()
      .min(1)
      .max(512)
      .regex(/^[!-~]+$/),
  ]),
]);
export type UpdateAction = z.infer<typeof updateAction>;
export type ThemeReply = {
  message?: string;
  wallpaper?: string;
  pack?: Pack;
  gallery?: { name: string; theme: Theme; repository?: string }[];
};
export type ThemeRequest =
  | [
      | "wallpaper"
      | "icon"
      | "resetIcon"
      | "import"
      | "gallery"
      | "community"
      | "upload"
      | "download"
      | "connect"
      | "enableSync"
      | "disableSync"
      | "disconnect",
    ]
  | ["export" | "contribute", { name: string; theme: Theme }];
export interface Bridge {
  theme: (...args: ThemeRequest) => Promise<ThemeReply>;
  saved: (...args: SavedAction) => Promise<true | string>;
  savedResult: (id: string) => Promise<{ at: number; text: string } | null>;
  chooseChatFolder: () => Promise<string | null>;
  chat: (listener: (state: ChatState) => void) => () => void;
  update: (...args: UpdateAction) => void;
  revealStrong: (token: string) => Promise<string | undefined>;
  answerLogin: (id: string, choice: LoginChoice) => Promise<LoginReply>;
  passwords: (request: PasswordRequest) => Promise<PasswordReply>;
  browserImport: (
    request: ImportRequest,
    progress?: (percent: number) => void,
  ) => Promise<ImportReply>;

  remote: (
    ...args: Remote
  ) => Promise<number | boolean | "outcome_unknown" | Output<"human_input">>;
  thumbnails: (receive: (frame: PreviewFrame) => void) => () => void;
  preview: (tabId: string, receive: (update: PreviewUpdate) => void) => () => void;
  send: (...args: Action) => void;
  agent: <A extends AgentAction>(
    ...args: A
  ) => Promise<
    A extends ["usage", unknown]
      ? Output<"agent_usage"> | false
      :
          | boolean
          | ErrorCode
          | (A[0] extends "sign_in" | "save_sign_in" ? { signInError: string } : never)
  >;
  timeline: (taskId: string) => Promise<ServiceEvent[] | null>;
  history: (q: string) => Promise<StoredVisit[]>;
  historyPage: (request: HistoryQuery) => Promise<HistoryPage>;
  subscribe: (listener: (state: State, signal?: Signal) => void) => () => void;
}
export function trusted(
  owner: unknown,
  sender: unknown,
  main: unknown,
  frame: unknown,
  url?: string,
) {
  return !!owner && owner === sender && !!main && main === frame && url === chromeURL;
}
export function requested(permission: string, media: string[] = []): Right[] {
  if (permission === "geolocation" || permission === "geolocation-approximate") return ["location"];
  if (permission === "notifications") return ["notifications"];
  if (permission === "media" && media.every((t) => t === "video" || t === "audio"))
    return media.map((t) => (t === "video" ? "camera" : "microphone"));
  return [];
}
export function sameOrigin(page: string, request: string) {
  return web(page) && web(request) && new URL(page).origin === new URL(request).origin;
}
export function sameSite(page: string, request: string, top: boolean) {
  return top && sameOrigin(page, request);
}
export function decision(grants: Grant[], origin: string, needs: Right[]) {
  if (!needs.length) return "block";
  const values = needs.map(
    (r) => grants.find((g) => g.origin === origin && g.right === r)?.decision,
  );
  return values.includes("block") ? "block" : values.every((v) => v === "allow") ? "allow" : "ask";
}
