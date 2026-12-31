import { z } from "zod";

export const presets = [
  "Browzer",
  "Minimal",
  "Glass",
  "Midnight",
  "Paper",
  "Professional",
] as const;
export const finishes = ["Gradient", "Solid", "Glass", "Frosted", "Transparent"] as const;
export const modes = ["system", "light", "dark"] as const;
export const icons = [
  "Dot",
  "Briefcase",
  "Book",
  "Globe",
  "House",
  "Code",
  "Heart",
  "Star",
  "Leaf",
] as const;
export const toolbar = ["Back", "Forward", "Reload", "Chat", "Search"] as const;
export const sidebarGroups = [
  "Tab list",
  "New tab button",
  "Bookmark list",
  "Agent tasks",
] as const;
export const sections = ["History", "Bookmarks", "Downloads"] as const;
const bounded = (max: number, min = 0) => z.int().min(min).max(max);
export const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const mode = z.enum(modes);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const theme = z.strictObject({
  preset: z.enum(presets),
  finish: z.enum(finishes),
  colors: z.array(hex).min(1).max(5),
  accent: hex,
  angle: bounded(360),
  intensity: bounded(100),
  blur: bounded(40),
  grain: bounded(50),
  shadow: bounded(100),
  radius: bounded(24),
  frame: bounded(20),
  siteAccent: z.boolean(),
  motion: z.boolean(),
});
export type Theme = z.infer<typeof theme>;
export function generatedTheme(reply: string) {
  return theme.parse(JSON.parse(reply.trim().replace(/^```(?:json)?\s*|\s*```$/g, "")));
}
export function preset(name: Theme["preset"]): Theme {
  const base: Theme = {
    preset: name,
    finish: "Gradient",
    colors: ["#c1dfd7", "#91b6ce"],
    accent: "#16685f",
    angle: 160,
    intensity: 42,
    blur: 14,
    grain: 0,
    shadow: 35,
    radius: 9,
    frame: 8,
    siteAccent: false,
    motion: false,
  };
  switch (name) {
    case "Minimal":
      return {
        ...base,
        finish: "Solid",
        colors: ["#dadfe5"],
        accent: "#48556c",
        radius: 5,
        frame: 0,
        shadow: 0,
      };
    case "Glass":
      return {
        ...base,
        finish: "Glass",
        colors: ["#a0dfe4", "#abb6f8", "#eab7d4"],
        angle: 125,
        intensity: 72,
        accent: "#3549a0",
        radius: 14,
        frame: 10,
        blur: 18,
      };
    case "Midnight":
      return {
        ...base,
        colors: ["#171e35", "#323455"],
        accent: "#92b4ff",
        intensity: 90,
        radius: 8,
      };
    case "Paper":
      return {
        ...base,
        colors: ["#f3e0bb", "#e3cea3"],
        accent: "#89502d",
        intensity: 56,
        grain: 12,
        radius: 6,
        shadow: 18,
      };
    case "Professional":
      return {
        ...base,
        finish: "Solid",
        colors: ["#a1aabb"],
        accent: "#294f87",
        intensity: 32,
        radius: 4,
        frame: 4,
        shadow: 10,
      };
    default:
      return base;
  }
}
const unique = <T extends string>(keys: readonly T[]) =>
  z
    .array(z.enum(keys))
    .max(keys.length)
    .refine((xs) => new Set(xs).size === xs.length);
export const layout = z.strictObject({
  tabs: z.enum(["Left", "Right", "Top"]),
  width: bounded(380, 192),
  autoHide: z.boolean(),
  address: z.enum(["Toolbar", "Sidebar"]),
  density: z.enum(["Compact", "Comfortable", "Spacious"]),
  chat: z.enum(["Left", "Right"]),
  hideToolbar: z.boolean(),
  hideSidebar: z.boolean(),
  toolbar: unique(toolbar),
  sections: unique(sections),
  groups: unique(sidebarGroups).optional(),
});
export type Layout = z.infer<typeof layout>;
export const defaultLayout: Layout = {
  tabs: "Left",
  width: 234,
  autoHide: false,
  address: "Toolbar",
  density: "Comfortable",
  chat: "Right",
  hideToolbar: false,
  hideSidebar: false,
  toolbar: [...toolbar],
  sections: [...sections],
};
export const workspace = z.strictObject({
  theme: theme.optional(),
  icon: z.enum(icons).optional(),
  mode: mode.optional(),
  layout: layout.optional(),
});
export type WorkspaceLook = z.infer<typeof workspace>;
export const namedTheme = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(48)
    .regex(/^[^\p{C}]+$/u),
  theme,
});
const portable = z.strictObject({
  theme: theme.optional(),
  layout: layout.optional(),
  scale: bounded(135, 85).optional(),
  sidebarText: bounded(20, 11).optional(),
  contrast: z.boolean().optional(),
  reduceMotion: z.boolean().optional(),
  opaque: z.boolean().optional(),
  palette: z.enum(["Standard", "Blue & orange", "Purple & gold", "Monochrome"]).optional(),
  schedule: z
    .strictObject({ day: time, night: time, dayTheme: theme, nightTheme: theme })
    .refine((v) => v.day !== v.night)
    .optional(),
  saved: z.array(namedTheme).max(32).optional(),
});
export const appearance = portable.extend({
  workspaces: z
    .record(z.uuid(), workspace)
    .refine((v) => Object.keys(v).length <= 256)
    .optional(),
  wallpaper: z.uuid().optional(),
});
export const sharePack = z.strictObject({ version: z.literal(1), appearance: portable, mode });
export type Look = z.infer<typeof appearance>;
export type Pack = z.infer<typeof sharePack>;
export function pack(look: Look, mode: Pack["mode"]): Pack {
  const { workspaces: _, wallpaper: __, ...appearance } = look;
  return { version: 1, appearance, mode };
}
export function resolveLook(
  p: { appearance?: Look | undefined; theme: Pack["mode"]; layout: "horizontal" | "vertical" },
  space: string,
  date = new Date(),
) {
  const a = p.appearance ?? {};
  const w = a.workspaces?.[space];
  const plan = a.schedule;
  const clock =
    String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0");
  const day =
    plan &&
    (plan.day < plan.night
      ? clock >= plan.day && clock < plan.night
      : clock >= plan.day || clock < plan.night);
  const chosen = w?.theme ?? (plan ? (day ? plan.dayTheme : plan.nightTheme) : a.theme);
  const scheme = w?.mode ?? (plan ? (day ? "light" : "dark") : p.theme);
  const arrangement = w?.layout ??
    a.layout ?? {
      ...defaultLayout,
      tabs: p.layout === "horizontal" ? ("Top" as const) : ("Left" as const),
      density: chosen?.preset === "Professional" ? ("Compact" as const) : defaultLayout.density,
    };
  return { chosen, scheme, arrangement, icon: w?.icon ?? "Dot" };
}
export function rgb(value: string) {
  return [1, 3, 5].map((i) => Number.parseInt(value.slice(i, i + 2), 16));
}
export function color(channels: number[]) {
  return (
    "#" +
    channels
      .map((v) =>
        Math.min(255, Math.max(0, Math.round(v)))
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}
function mix(a: string, b: string, amount: number) {
  const target = rgb(b);
  return color(rgb(a).map((n, i) => n + ((target[i] ?? 0) - n) * amount));
}
function luminance(c: string) {
  return rgb(c).reduce((sum, n, i) => {
    const v = n / 255;
    return (
      sum +
      (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4) * ([0.2126, 0.7152, 0.0722][i] ?? 0)
    );
  }, 0);
}
export function ratio(a: string, b: string) {
  const x = luminance(a),
    y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
export function readable(c: string, backgrounds: string[], dark: boolean, minimum = 4.5) {
  for (let step = 0; step <= 20; step++) {
    const candidate = mix(c, dark ? "#ffffff" : "#000000", step / 20);
    if (backgrounds.every((bg) => ratio(candidate, bg) >= minimum)) return candidate;
  }
  return dark ? "#ffffff" : "#000000";
}
export function palette(t: Theme, dark: boolean, a: Look = {}, site = "") {
  const neutral = dark ? "#14171e" : "#f9fafb";
  const paper = a.contrast
    ? dark
      ? "#000000"
      : "#ffffff"
    : t.preset === "Paper"
      ? dark
        ? "#26211b"
        : "#fffaf0"
      : t.preset === "Midnight" && dark
        ? "#101423"
        : neutral;
  const ink = dark ? "#f8faff" : "#14171e";
  const backgrounds = t.colors.map((c) => {
    let blend = mix(neutral, c, t.intensity / 100);
    while (ratio(blend, ink) < (a.contrast ? 10 : 7)) blend = mix(blend, neutral, 0.1);
    return blend;
  });
  const colors = [paper, ...backgrounds];
  const accents = {
    "Blue & orange": "#1266c1",
    "Purple & gold": "#7e4aab",
    Monochrome: ink,
    Standard: t.accent,
  };
  const hash = Array.from(site).reduce((v, k) => (31 * v + k.charCodeAt(0)) >>> 0, 0);
  const source =
    t.siteAccent && site && (!a.palette || a.palette === "Standard")
      ? "#" + (hash & 0xffffff).toString(16).padStart(6, "0")
      : accents[a.palette ?? "Standard"];
  const accent = readable(source, colors, dark, a.contrast ? 7 : 4.5);
  const gradient =
    backgrounds.length === 1 || t.finish === "Solid"
      ? (backgrounds[0] ?? paper)
      : `linear-gradient(${t.angle}deg,${backgrounds.join(",")})`;
  return {
    gradient,
    paper,
    ink,
    accent,
    backgrounds,
    adjusted: source.toLowerCase() !== accent,
    muted: readable(dark ? "#c4c9d1" : "#565c64", colors, dark, a.contrast ? 7 : 4.5),
  };
}
