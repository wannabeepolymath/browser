import { z } from "zod";
// @ts-expect-error Native Node loads the desktop store with explicit TypeScript extensions.
import { agentAppearance } from "./agent-appearance.ts";
// @ts-expect-error Native Node loads the desktop store with explicit TypeScript extensions.
import { appearance } from "./appearance.ts";
import {
  addPane,
  type Direction,
  divider,
  findSplit,
  paneLayout,
  paneMin,
  removePane,
  type Split,
  sibling,
  // @ts-expect-error Native Node loads the desktop store with explicit TypeScript extensions.
} from "./panes.ts";
// @ts-expect-error Native Node loads the desktop store with explicit TypeScript extensions.
import { siteAppearance } from "./site-appearance.ts";

export const pages = {
  "browzer://new/": "New tab",
  "browzer://history/": "History",
  "browzer://bookmarks/": "Bookmarks",
  "browzer://downloads/": "Downloads",
  "browzer://agents/": "Agents",
  "browzer://settings/": "Settings",
};
export const home = "browzer://new/";
export function internal(url: string): url is keyof typeof pages {
  return Object.hasOwn(pages, url);
}
export function web(url: string) {
  const u = URL.parse(url);
  return !!u && (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password;
}
export function incomingLink(url: string) {
  // ponytail: keep local HTML out until file navigation is supported in owner tabs.
  return web(url) ? new URL(url).href : null;
}
export function httpsUpgrade(
  { url, method, resourceType }: { url: string; method: string; resourceType: string },
  enabled: boolean,
  allowed: ReadonlySet<string>,
) {
  // ponytail: leave submissions alone. Continue must never replay a request body over HTTP.
  if (!enabled || method !== "GET" || resourceType !== "mainFrame") return;
  const u = new URL(url);
  const host = u.hostname.replace(/\.$/, "");
  if (
    u.protocol !== "http:" ||
    !host.includes(".") ||
    /\.(local|localhost|\d+)$/.test(host) ||
    allowed.has(u.hostname)
  )
    return;
  u.protocol = "https:";
  return u.href;
}
export function httpsFallback(secure: string, url: string, code?: number) {
  if (code !== undefined) {
    // Chromium net_error_list.h: timeouts, closed/reset/refused connections, TLS and certificates.
    const connection = [-7, -100, -101, -102, -107, -113, -118].includes(code);
    return url === secure && (connection || (code <= -200 && code > -220));
  }
  const target = new URL(url);
  return target.protocol === "http:" && target.hostname === new URL(secure).hostname;
}
export function canContinueHttp(t: Tab, id: string, url: string) {
  return t.error === "HTTPS unavailable" && t.id === id && t.url === url;
}
export function canExempt(t: Tab, id: string, hostname: string) {
  return t.id === id && !t.error && web(t.url) && new URL(t.url).hostname === hostname;
}
export const maxFilterRuleBytes = 256 * 1024;
export function blockingStatus(
  enabled: boolean,
  { blocked, exempt }: { blocked: number; exempt: boolean },
) {
  const summary = blocked
    ? `${blocked} ${blocked === 1 ? "ad or tracker" : "ads and trackers"} blocked on this page`
    : "Nothing blocked on this page";
  if (!enabled || exempt)
    return {
      summary,
      label: enabled
        ? "Ad and tracker blocking is off for this site"
        : "Ad and tracker blocking is off everywhere",
      badge: "",
    };
  return {
    summary,
    label: blocked ? summary : `Ad and tracker blocking is on. ${summary}`,
    badge: blocked > 99 ? "99+" : String(blocked || ""),
  };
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
  // Plain navigation to each provider's public results page: no API, key or proxy.
  "Brave Search": "https://search.brave.com/search?q=",
};
export const sleepMinutes = {
  "15 minutes": 15,
  "30 minutes": 30,
  "1 hour": 60,
  "2 hours": 120,
  Never: Infinity,
};
export const taskDisplay = z.record(z.uuid(), z.enum(["pinned", "archived"]));
export const preferences = z.strictObject({
  appearance: appearance.optional(),
  sites: siteAppearance.optional(),
  agentAppearance: agentAppearance.optional(),
  agentPreset: z.enum(["battery-saver", "balanced", "performance"]).default("balanced"),
  reader: z
    .object({ size: z.enum(["Small", "Medium", "Large"]), serif: z.boolean() })
    .default({ size: "Medium", serif: true }),
  blocking: z.boolean().default(true),
  httpsFirst: z.boolean().default(true),
  sleep: z.enum(Object.keys(sleepMinutes) as (keyof typeof sleepMinutes)[]).default("2 hours"),
  engine: z.enum(Object.keys(engines) as (keyof typeof engines)[]),
  theme: z.enum(["system", "light", "dark"]),
  layout: z.enum(["vertical", "horizontal"]),
  startup: z.enum(["restore", "new"]),
  bar: z.boolean(),
  chatMemory: z.boolean().default(false),
  chatNoticeDismissed: z.boolean().optional(),
  chatModel: z.string().max(256).optional(),
  chatEffort: z.string().max(64).optional(),
  hints: z.array(z.enum(["import", "agents"])).optional(),
});
export type Preferences = z.infer<typeof preferences>;
export const defaults: Preferences = {
  agentPreset: "balanced",
  reader: { size: "Medium", serif: true },
  blocking: true,
  httpsFirst: true,
  sleep: "2 hours",
  engine: "DuckDuckGo",
  theme: "system",
  layout: "vertical",
  startup: "restore",
  bar: true,
  chatMemory: false,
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
  url: z
    .string()
    .transform((url) => url.replace(/^pool:\/\//, "browzer://"))
    .refine(destination),
  lastSelected: z
    .int()
    .nonnegative()
    .default(() => Date.now()),
  pinned: z.boolean(),
  muted: z.boolean(),
  title: z.string(),
});
export const workspaceName = z.string().trim().min(1).max(40);
const workspace = z.object({
  id,
  name: workspaceName,
  separateLogins: z.boolean().optional(),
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
  asleep?: boolean;
  inactiveSince?: number;
  icon?: string;
  loading?: boolean;
  audio?: boolean;
  crashed?: boolean;
  error?: string;
};
export function canSleep(
  t: Tab,
  activity: {
    active: boolean;
    privateMode: boolean;
    typed: boolean;
    media: boolean;
    captured: boolean;
    downloads: number;
    devTools: boolean;
    silentSince: number;
  },
  setting: Preferences["sleep"],
  now: number,
) {
  return (
    !activity.active &&
    !activity.privateMode &&
    !t.pinned &&
    !t.audio &&
    now - activity.silentSince >= 60_000 &&
    !activity.typed &&
    !activity.media &&
    !activity.captured &&
    !activity.downloads &&
    !activity.devTools &&
    t.url !== "browzer://agents/" &&
    now - (t.inactiveSince ?? t.lastSelected) >= sleepMinutes[setting] * 60_000
  );
}
export type Space = Omit<z.infer<typeof workspace>, "tabs"> & { tabs: Tab[] };
export type WindowState = { current: string; collapsed: boolean; spaces: Space[] };
export function moveDestination({ current, spaces }: WindowState, removed: string) {
  return spaces.find((s) => (current === removed ? s.id !== removed : s.id === current));
}
export const newId = () => crypto.randomUUID();
export function tab(url: string): Tab {
  return {
    id: newId(),
    url,
    lastSelected: Date.now(),
    pinned: false,
    muted: false,
    title: internal(url) ? pages[url] : url,
  };
}
function space(name: string, colour: Space["colour"], url = home): Space {
  const first = tab(url);
  return { id: newId(), name, colour, active: first.id, tabs: [first] };
}
export function newWindow(url = home): WindowState {
  const first = space("Personal", "Sage", url);
  return { current: first.id, spaces: [first], collapsed: false };
}
export function snapshot(state: WindowState) {
  return savedWindow.parse(state);
}
export function restore(raw: unknown): WindowState[] {
  const result = z.array(savedWindow).safeParse(raw);
  if (!result.success) return [];
  const restored = new Set<string>();
  return result.data.filter((w) => {
    const ids = new Set<string>();
    const unique = (id: string) => !restored.has(id) && !ids.has(id) && ids.add(id);
    const valid =
      w.spaces.some((s) => s.id === w.current) &&
      w.spaces.every(
        (s) =>
          unique(s.id) &&
          s.tabs.some((t) => t.id === s.active) &&
          s.tabs.every((t) => unique(t.id)),
      );
    if (valid) for (const id of ids) restored.add(id);
    return valid;
  });
}
export function tabTitle(t: Pick<Tab, "url" | "title" | "error">) {
  return t.error ? URL.parse(t.url)?.host || t.url : t.title;
}
const tileColours = ["#315eb6", "#7642b1", "#ad394c", "#965018", "#146e63", "#44683b", "#5554a9"];

export function siteTile(host: string) {
  let hue = 0;
  for (const char of host) hue = (31 * hue + char.charCodeAt(0)) % tileColours.length;
  return { color: tileColours[hue], letter: host.charAt(0).toUpperCase() };
}

// Compact task rows hide the group name. Keep unique site icons, and use
// positions across the whole task list where the icons would look alike.
export function compactAgentNumbers(groups: { tabs: { id: string; label: string }[] }[]) {
  const counts = new Map<string, number>();
  const entries = groups.flatMap(({ tabs }) =>
    tabs.map(({ id, label }) => {
      const host =
        tabs.length === 1 && URL.parse(`https://${label}`)?.hostname.replace(/^www\./, "");
      if (!host) return { id, key: "" };
      const tile = siteTile(host);
      const key = tile.letter + tile.color;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return { id, key };
    }),
  );
  const numbers = new Map<string, number>();
  entries.forEach(({ id, key }, index) => {
    if (!key || counts.get(key) !== 1) numbers.set(id, index + 1);
  });
  return numbers;
}

export function compactTabNames(
  tabs: Pick<Tab, "id" | "title" | "url" | "error" | "icon" | "loading" | "crashed">[],
) {
  const counts = new Map<string, number>();
  const firstHost = new Map<string, string>();
  const mixedHosts = new Set<string>();
  const locations = new Map<string, number>();
  const sites = new Map<string, Map<string, number>>();
  const tiles = new Map<string, number>();
  const titles = tabs.map((tab) => {
    const name = tabTitle(tab);
    // A loading or untitled page uses the URL as its title. A fragment change
    // can leave the old URL in place until the page supplies its own title.
    const fallback = !name || name === tab.url || /^https?:\/\//i.test(name);
    const url = web(tab.url) ? new URL(tab.url) : null;
    const site = url?.hostname.replace(/^www\./, "");
    // A pending or failed navigation must not reuse the previous page's favicon.
    const icon = tab.loading || tab.crashed || tab.error ? undefined : tab.icon;
    let matches = tiles;
    let image = icon;
    if (site && !icon) {
      const tile = siteTile(site);
      image = tile.color + tile.letter;
    } else if (site) {
      matches = sites.get(site) ?? new Map<string, number>();
      sites.set(site, matches);
    }
    if (site && image) matches.set(image, (matches.get(image) ?? 0) + 1);
    const title = fallback && url ? url.host + url.pathname : name || "Untitled";
    counts.set(title, (counts.get(title) ?? 0) + 1);
    const destination = url && url.host + url.pathname;
    const key = JSON.stringify([title, destination]);
    if (url) {
      if (!firstHost.has(title)) firstHost.set(title, url.host);
      if (url.host !== firstHost.get(title)) mixedHosts.add(title);
      locations.set(key, (locations.get(key) ?? 0) + 1);
    }
    const heading = fallback && url ? url.host : title;
    return { tab, title, url, destination, key, heading, matches, image };
  });
  const names = new Map<
    string,
    { title: string; label: string; position?: number; subtitle?: string; heading?: string }
  >();
  titles.forEach(({ tab, title, url, destination, key, heading, matches, image }, index) => {
    const duplicate = counts.get(title) !== 1;
    let subtitle: string | undefined;
    if (duplicate && url && destination) {
      subtitle = mixedHosts.has(title) ? destination : url.pathname;
      if (locations.get(key) !== 1) subtitle = `Tab ${index + 1} · ${subtitle}`;
      if (title !== destination) title += ` · ${destination}`;
    }
    names.set(tab.id, {
      title,
      ...(subtitle && { subtitle, heading }),
      label: duplicate ? `${title} · Tab ${index + 1}` : title,
      ...(image && (matches.get(image) ?? 0) > 1 && { position: index + 1 }),
    });
  });
  return names;
}
export function loadFailure(t: Pick<Tab, "error" | "crashed">) {
  if (t.crashed) return { heading: "This tab stopped responding", reload: "Reload" };
  if (t.error === "ERR_UNSAFE_PORT")
    return {
      heading: "Browzer blocked this port for safety",
      advice: "Check the address and port number.",
    };
  if (t.error === "ERR_NAME_NOT_RESOLVED")
    return { heading: "Couldn’t find this site", reload: "Reload" };
  if (t.error === "ERR_INTERNET_DISCONNECTED")
    return { heading: "You’re offline", reload: "Reload" };
  if (t.error === "ERR_TIMED_OUT" || t.error === "ERR_CONNECTION_TIMED_OUT")
    return { heading: "This page took too long to respond", reload: "Reload" };
  return { heading: "Couldn’t open this page", reload: "Reload" };
}
export function paletteHint(
  group: "Tabs" | "Commands" | "Bookmarks" | "History" | "Recently Closed",
) {
  if (group === "Recently Closed") return "Reopen";
  return group === "Tabs" ? "Switch to tab" : group === "Commands" ? "Run" : "Open";
}
export type FindResult = { query: string; current: number; total: number };
export function findCount(query: string, result?: FindResult) {
  if (!query || result?.query !== query) return "";
  return result.total ? `${result.current} of ${result.total}` : "No matches";
}
export function exportMessage(partial?: { omitted: number; exported: number }) {
  if (!partial?.omitted) return "Passwords exported.";
  const { exported, omitted } = partial;
  const written = exported === 1 ? "1 password" : `${exported} passwords`;
  const skipped = omitted === 1 ? "1 saved login" : `${omitted} saved logins`;
  return `${skipped} couldn't be read on this Mac and ${omitted === 1 ? "was" : "were"} left out. Exported ${written}.`;
}
export function olderTabsLabel(count: number) {
  return `Close ${count} older ${count === 1 ? "tab" : "tabs"}`;
}
export const staleAfter = 12 * 60 * 60 * 1000;

// Partition for display only. Selecting a tab brings it back to its saved position.
export function tabList(space: Space, now = Date.now()) {
  const recent: Tab[] = [],
    stale: Tab[] = [];
  let expires = Infinity;
  for (const tab of space.tabs) {
    if (tab.id !== space.active && !tab.pinned && !tab.audio && tab.url !== "browzer://agents/") {
      const at = tab.lastSelected + staleAfter;
      if (at <= now) {
        stale.push(tab);
        continue;
      }
      expires = Math.min(expires, at);
    }
    recent.push(tab);
  }
  return { ordered: recent.concat(stale), stale, expires };
}

type Closed = {
  space: string;
  items: { tab: Tab; index: number }[];
  undo?: { id: string; expires: number; count: number };
};

export { divider, paneMin, type Split };
export function splitLeft(width: number, ratio: number) {
  const available = width - divider;
  if (available < 2 * paneMin) return 0;
  return Math.max(paneMin, Math.min(available - paneMin, Math.round(available * ratio)));
}
export function canPeek(source: Tab, front: Tab, url: string) {
  // Identity, not a matching URL or id. Only Shell's current owner page can offer a peek.
  return source === front && web(source.url) && web(url);
}
export const peekBar = 48;
export const peekInset = (width: number) => Math.min(64, Math.round(width * 0.06));
export function canPair(t: Tab) {
  return t.url !== "browzer://agents/";
}
export class Tabs {
  state: WindowState;
  closed: Closed[] = [];
  split: Split | undefined;
  previous: string | undefined;
  get partner() {
    const ids = this.split?.ids;
    const { active, tabs } = this.current;
    if (!ids?.includes(active)) return undefined;
    const next = ids[(ids.indexOf(active) + 1) % ids.length];
    return tabs.find((t) => t.id === next);
  }
  pair(
    width: number,
    id = this.previous,
    direction: Direction = "right",
    height = Number.MAX_SAFE_INTEGER,
  ) {
    // Only this workspace's owner tabs can resolve here, even in a private window.
    const other = this.current.tabs.find((t) => t.id === id);
    if (!other || other === this.active || !canPair(this.active) || !canPair(other))
      return "Choose another tab in this workspace.";
    const next = addPane(this.split, this.active.id, other.id, direction, width, height);
    if (typeof next === "string") return next;
    this.split = next;
  }
  resizePane(ratio: number, id = this.split?.id) {
    if (!id || !this.split || !this.partner || !(ratio >= 0 && ratio <= 1)) return false;
    const node = findSplit(this.split, id);
    if (!node) return false;
    node.ratio = ratio;
    return true;
  }
  detachPane(id: string) {
    if (this.split?.ids.includes(id)) this.split = removePane(this.split, id);
  }
  paneViews(width: number, height: number) {
    const { active, tabs } = this.current;
    const { panes, handles } = paneLayout(this.split, active, width, height);
    const views = [];
    for (const [id, rect] of panes) {
      const tab = tabs.find((t) => t.id === id);
      if (tab) views.push({ tab, rect });
    }
    const root = handles[0];
    return { views, left: root && !root.down ? root.position : 0 };
  }
  layout(width: number, height = Number.MAX_SAFE_INTEGER) {
    const { views, left } = this.paneViews(width, height);
    return { panes: views.map((v) => v.tab), left };
  }
  constructor(state?: WindowState) {
    this.state = state ?? newWindow();
    if (state) this.active.lastSelected = Date.now();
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
  get verificationSpace() {
    // Shared agents always use the default sign-ins.
    return this.current.separateLogins
      ? this.state.spaces.find((s) => !s.separateLogins)
      : this.current;
  }
  spaceFor(t: Tab) {
    // Peek is the only unsaved tab. It belongs to the current workspace.
    return this.state.spaces.find((space) => space.tabs.includes(t)) ?? this.current;
  }
  addSpace(name: string, colour: Space["colour"], separateLogins = false) {
    const s = space(name, colour);
    if (separateLogins) s.separateLogins = true;
    this.state.spaces.push(s);
    this.select(s.active);
    return this.active;
  }
  editSpace(id: string, name: string, colour: Space["colour"]) {
    const target = this.state.spaces.find((s) => s.id === id);
    if (target) Object.assign(target, { name, colour });
  }
  deleteSpace(id: string) {
    const { spaces } = this.state;
    const source = spaces.find((s) => s.id === id);
    const target = moveDestination(this.state, id);
    if (!source || !target) return;
    for (const batch of this.closed) {
      if (batch.space !== id) continue;
      batch.space = target.id;
      for (const item of batch.items) item.index += target.tabs.length;
    }
    // The shell reloads these tabs if the move crosses a login boundary.
    target.active = this.active.id;
    this.state.current = target.id;
    target.tabs = target.tabs.concat(source.tabs);
    spaces.splice(spaces.indexOf(source), 1);
  }
  select(id: string, now = Date.now()) {
    const s = this.state.spaces.find((s) => s.tabs.some((t) => t.id === id));
    if (s) {
      if (this.active) {
        this.active.inactiveSince = now;
        if (this.active.id !== id) this.previous = this.active.id;
      }
      this.state.current = s.id;
      s.active = id;
      this.active.lastSelected = now;
    }
  }
  open(url = home, background = false) {
    const t = tab(url);
    this.current.tabs.push(t);
    if (!background) this.select(t.id);
    return t;
  }
  promote(page: Tab, width: number, split: boolean, height = Number.MAX_SAFE_INTEGER) {
    if (split) {
      if (!canPair(this.active) || !canPair(page)) return false;
      const next = addPane(this.split, this.active.id, page.id, "right", width, height);
      if (typeof next === "string") return false;
      this.split = next;
    }
    const { tabs } = this.current;
    tabs.splice(tabs.indexOf(this.active) + 1, 0, page);
    this.sort();
    this.select(page.id);
    return true;
  }
  private remember(entry: Closed) {
    this.closed.unshift(entry);
    this.closed.length = Math.min(25, this.closed.length);
  }
  close(id: string) {
    const s = this.current;
    const index = s.tabs.findIndex((t) => t.id === id);
    const t = s.tabs[index];
    if (!t) return;
    this.remember({ space: s.id, items: [{ index, tab: savedTab.parse(t) }] });
    if (this.split?.ids.includes(id)) {
      const other = sibling(this.split, id);
      if (s.active === id && other) this.select(other);
      this.detachPane(id);
    }
    if (s.active === id && s.tabs.length > 1) {
      const { ordered } = tabList(s);
      const i = ordered.indexOf(t);
      this.select((ordered[i + 1] ?? (ordered[i - 1] as Tab)).id);
    }
    s.tabs.splice(index, 1);
    if (!s.tabs.length) this.open();
  }
  clearStale(space: string, ids: string[]) {
    const s = this.current;
    if (space !== s.id) return [];
    const requested = new Set(ids);
    const remove = new Set(tabList(s).stale.filter((t) => requested.has(t.id)));
    if (!remove.size) return [];
    for (const t of remove) this.detachPane(t.id);
    const items = s.tabs.flatMap((t, index) =>
      remove.has(t) ? [{ index, tab: savedTab.parse(t) }] : [],
    );
    this.remember({
      space,
      items,
      undo: { id: newId(), expires: Date.now() + 8000, count: items.length },
    });
    s.tabs = s.tabs.filter((t) => !remove.has(t));
    return items.map((item) => item.tab.id);
  }
  get undo() {
    const batch = this.closed[0];
    return batch?.space === this.state.current && batch.undo && batch.undo.expires > Date.now()
      ? batch.undo
      : null;
  }
  undoClear(id: string) {
    if (this.undo?.id !== id) return [];
    const restored = this.closed.shift()?.items ?? [];
    for (const { tab, index } of restored) {
      tab.lastSelected = Date.now();
      this.current.tabs.splice(index, 0, tab);
    }
    this.sort();
    return restored.map((item) => item.tab);
  }
  recent(privateMode: boolean) {
    const rows: Pick<Tab, "id" | "title" | "url">[] = [];
    if (privateMode) return rows;
    for (const batch of this.closed)
      for (const {
        tab: { id, title, url },
      } of batch.items) {
        if (url === home || url === "browzer://agents/") continue;
        rows.push({ id, title, url });
        if (rows.length === 25) return rows;
      }
    return rows;
  }
  reopen(id?: string) {
    const batch =
      id === undefined
        ? this.closed[0]
        : this.closed.find((b) => b.items.some((i) => i.tab.id === id));
    if (!batch) return;
    const offset = id === undefined ? 0 : batch.items.findIndex((i) => i.tab.id === id);
    const [item] = batch.items.splice(offset, 1);
    if (!item) return;
    delete batch.undo;
    if (!batch.items.length) this.closed.splice(this.closed.indexOf(batch), 1);
    const space = this.state.spaces.find((s) => s.id === batch.space) ?? this.current;
    // Earlier members of the same batch still leave gaps in the original order.
    space.tabs.splice(item.index - offset, 0, item.tab);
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

export function chatWidth(request: number, available: number) {
  return Math.max(320, Math.min(Math.round(request), Math.floor(available / 2)));
}
