import { z } from "zod";
import { colours, type Preferences, preferences, type WindowState, web } from "./model.ts";

export const chromeURL = "pool://chrome/";
export const commands = [
  "new",
  "close",
  "reopen",
  "window",
  "private",
  "back",
  "forward",
  "reload",
  "stop",
  "address",
  "palette",
  "find",
  "findNext",
  "findPrevious",
  "zoomIn",
  "zoomOut",
  "zoomReset",
  "print",
  "source",
  "tools",
  "bookmark",
  "history",
  "bookmarks",
  "downloads",
  "settings",
  "sidebar",
  "next",
  "previous",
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
export type Bookmark = Entry & { folder: string };
export type Transfer = {
  id: string;
  name: string;
  path: string;
  state: string;
  received: number;
  total: number;
};
export const promptDelay = 500;
export type Prompt = { id: string; origin: string; rights: Right[]; external: string };
export type State = WindowState & {
  private: boolean;
  prefs: Preferences;
  folder: string;
  grants: Grant[];
  bookmarks: Bookmark[];
  downloads: Transfer[];
  back: boolean;
  forward: boolean;
  zoom: number;
  prompt: Prompt | null;
};
const id = z.string().uuid();
const text = z.string().max(8192);
export const action = z.union([
  z.tuple([z.literal("command"), z.enum(commands)]),
  z.tuple([z.enum(["select", "close", "tabsMenu", "space"]), id]),
  z.tuple([z.literal("move"), id, id]),
  z.tuple([z.literal("create"), z.string().trim().min(1).max(40), z.enum(colours)]),
  z.tuple([z.literal("navigate"), text.trim().min(1)]),
  z.tuple([z.literal("prefs"), preferences]),
  z.tuple([z.literal("folder"), text.refine(web), z.string().trim().max(80)]),
  z.tuple([z.literal("remove"), text.refine(web)]),
  z.tuple([z.literal("download"), id, z.enum(["cancel", "pause", "resume", "show"])]),
  z.tuple([z.literal("answer"), id, z.enum(["allow", "block", "dismiss"])]),
  z.tuple([z.literal("revoke"), text.refine(web), z.enum(rights)]),
  z.tuple([z.literal("find"), z.string().max(1024), z.enum(["start", "next", "previous", "stop"])]),
  z.tuple([z.literal("bounds"), z.int().min(0).max(4096), z.int().min(0).max(4096)]),
  z.tuple([z.literal("focusPage")]),
  z.tuple([z.literal("ready")]),
]);
export type Action = z.infer<typeof action>;
export const query = z.string().max(8192);
export type Signal = "address" | "palette" | "find" | "workspace";
export interface Bridge {
  send: (...args: Action) => void;
  history: (q: string) => Promise<Visit[]>;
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
