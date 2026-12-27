import { z } from "zod";

export const pages = {
  "pool://new/": "New tab",
  "pool://history/": "History",
  "pool://bookmarks/": "Bookmarks",
  "pool://downloads/": "Downloads",
  "pool://agents/": "Agents",
  "pool://settings/": "Settings",
};
export const home = "pool://new/";
export function internal(url: string): url is keyof typeof pages {
  return Object.hasOwn(pages, url);
}
export function web(url: string) {
  const u = URL.parse(url);
  return !!u && (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password;
}
export function frameAllowed(url: string, main: boolean) {
  return web(url) || (!main && /^(about:(blank|srcdoc)([?#]|$)|blob:|data:)/.test(url));
}
export function destination(url: string) {
  return internal(url) || web(url) || (url.startsWith("view-source:") && web(url.slice(12)));
}
export function external(url: string) {
  const u = URL.parse(url);
  return u &&
    ["mailto:", "tel:", "sms:"].includes(u.protocol) &&
    !Array.from(url).some((c) => c.charCodeAt(0) < 32)
    ? u.href
    : null;
}
export const engines = {
  DuckDuckGo: "https://duckduckgo.com/?q=",
  Google: "https://www.google.com/search?q=",
  Bing: "https://www.bing.com/search?q=",
};
export const preferences = z.strictObject({
  engine: z.enum(Object.keys(engines) as (keyof typeof engines)[]),
  theme: z.enum(["system", "light", "dark"]),
  layout: z.enum(["vertical", "horizontal"]),
  startup: z.enum(["restore", "new"]),
  bar: z.boolean(),
});
export type Preferences = z.infer<typeof preferences>;
export const defaults: Preferences = {
  engine: "DuckDuckGo",
  theme: "system",
  layout: "vertical",
  startup: "restore",
  bar: true,
};
export function resolve(input: string, engine: keyof typeof engines) {
  const s = input.trim();
  if (!s) return home;
  if (internal(s) || internal(`${s}/`)) return internal(s) ? s : `${s}/`;
  if (web(s)) return new URL(s).href;
  const host = URL.parse(`https://${s}`);
  if (host && !/\s/.test(s) && !host.username && !host.password && !s.includes("://")) {
    const local = /^(localhost|127(?:\.\d+){3}|\[::1\])$/.test(host.hostname);
    if (local) return `http:${host.href.slice(6)}`;
    if (host.hostname.includes(".") || host.hostname.startsWith("[")) return host.href;
  }
  if (/^[a-z][\w+.-]*:/i.test(s)) return external(s);
  return engines[engine] + encodeURIComponent(s);
}
export const colours = ["Sage", "Blue", "Clay", "Iris", "Gold"] as const;
const id = z.string().uuid();
const savedTab = z.object({
  id,
  url: z.string().refine(destination),
  pinned: z.boolean(),
  muted: z.boolean(),
  title: z.string(),
});
const workspace = z.object({
  id,
  name: z.string().trim().min(1).max(40),
  colour: z.enum(colours),
  tabs: z.array(savedTab).min(1),
  active: id,
});
const savedWindow = z.object({
  spaces: z.array(workspace).min(1),
  current: id,
  collapsed: z.boolean(),
});
export type Tab = z.infer<typeof savedTab> & {
  icon?: string;
  loading?: boolean;
  audio?: boolean;
  crashed?: boolean;
  error?: string;
};
export type Space = Omit<z.infer<typeof workspace>, "tabs"> & { tabs: Tab[] };
export type WindowState = { current: string; collapsed: boolean; spaces: Space[] };
export const newId = () => crypto.randomUUID();
function tab(url: string): Tab {
  return { id: newId(), url, pinned: false, muted: false, title: internal(url) ? pages[url] : url };
}
function space(name: string, colour: Space["colour"]): Space {
  const first = tab(home);
  return { id: newId(), name, colour, active: first.id, tabs: [first] };
}
export function snapshot(state: WindowState) {
  return savedWindow.parse(state);
}
export function restore(raw: unknown): WindowState[] {
  const result = z.array(savedWindow).safeParse(raw);
  if (!result.success) return [];
  return result.data.filter((w) => {
    const ids = new Set<string>();
    const unique = (id: string) => !ids.has(id) && ids.add(id);
    return (
      w.spaces.some((s) => s.id === w.current) &&
      w.spaces.every(
        (s) =>
          unique(s.id) &&
          s.tabs.some((t) => t.id === s.active) &&
          s.tabs.every((t) => unique(t.id)),
      )
    );
  });
}
export class Tabs {
  state: WindowState;
  closed: { space: string; tab: Tab; index: number }[] = [];
  constructor(state?: WindowState) {
    const first = space("Personal", "Sage");
    this.state = state ?? { current: first.id, spaces: [first], collapsed: false };
  }
  get current() {
    return (
      this.state.spaces.find((s) => s.id === this.state.current) ?? (this.state.spaces[0] as Space)
    );
  }
  get all() {
    return this.state.spaces.flatMap((s) => s.tabs);
  }
  get active() {
    return this.current.tabs.find((t) => t.id === this.current.active) as Tab;
  }
  addSpace(name: string, colour: Space["colour"]) {
    const s = space(name, colour);
    this.state.spaces.push(s);
    this.state.current = s.id;
    return this.active;
  }
  select(id: string) {
    const s = this.state.spaces.find((s) => s.tabs.some((t) => t.id === id));
    if (s) {
      this.state.current = s.id;
      s.active = id;
    }
  }
  open(url = home, background = false) {
    const t = tab(url);
    this.current.tabs.push(t);
    if (!background) this.current.active = t.id;
    return t;
  }
  close(id: string) {
    const s = this.current;
    const index = s.tabs.findIndex((t) => t.id === id);
    const t = s.tabs[index];
    if (!t) return;
    this.closed.unshift({ space: s.id, index, tab: savedTab.parse(t) });
    this.closed.length = Math.min(25, this.closed.length);
    s.tabs.splice(index, 1);
    if (!s.tabs.length) this.open();
    if (s.active === id) s.active = (s.tabs[index] ?? (s.tabs[index - 1] as Tab)).id;
  }
  reopen() {
    const item = this.closed.shift();
    if (!item) return;
    this.state.current = item.space;
    this.current.tabs.splice(item.index, 0, item.tab);
    this.select(item.tab.id);
    this.sort();
    return item.tab;
  }
  move(id: string, to: string) {
    const list = this.current.tabs;
    const from = list.findIndex((t) => t.id === id),
      target = list.findIndex((t) => t.id === to);
    if (from < 0 || target < 0) return;
    const [t] = list.splice(from, 1);
    if (t) list.splice(target, 0, t);
    this.sort();
  }
  sort() {
    this.current.tabs.sort((a, b) => Number(b.pinned) - Number(a.pinned));
  }
}
