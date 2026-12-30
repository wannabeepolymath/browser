import { BookOpen, Briefcase, Code, Globe, Heart, House, Leaf, Star } from "lucide-react";
import { type CSSProperties, useRef } from "react";
import { type Layout, type Look, palette, preset, resolveLook, type Theme } from "./appearance";
import type { State } from "./contract";
import { send } from "./ui";

export function WorkspaceMark({ state: s }: { state: State }) {
  const name = s.prefs.appearance?.workspaces?.[s.current]?.icon;
  if (!name || name === "Dot") return <span className="dot" />;
  const Mark = { Book: BookOpen, Briefcase, Code, Globe, Heart, House, Leaf, Star }[name];
  return <Mark size={16} className="text-(--accent)" aria-hidden="true" />;
}

export function surface(
  a: Look,
  chosen: Theme | undefined,
  layout: Layout,
  privateMode: boolean,
  dark: boolean,
  site: string,
) {
  const style: Record<string, string> = {
    "--ui-scale": String((a.scale ?? 100) / 100),
    "--rail-width": layout.width + "px",
    "--rail-text": (a.sidebarText ?? 13) + "px",
  };
  if (privateMode) {
    if (a.contrast)
      Object.assign(style, {
        "--ink": "#ffffff",
        "--paper": "#12101d",
        "--muted": "#eeeaf5",
        "--accent": "#e0c7ff",
      });
    return style as CSSProperties;
  }
  if (!chosen && !a.contrast && !a.palette && !a.wallpaper) return style as CSSProperties;
  const t = chosen ?? preset("Browzer");
  const p = palette(t, dark, a, site);
  const glass = ["Glass", "Frosted", "Transparent"].includes(t.finish) && !a.opaque && !a.contrast;
  const transparent = glass && t.finish === "Transparent";
  const opacity = glass ? (t.finish === "Glass" ? 74 : t.finish === "Frosted" ? 87 : 55) : 100;
  const background =
    a.wallpaper && !a.opaque && !a.contrast
      ? `linear-gradient(color-mix(in srgb,${p.paper} 74%, transparent),color-mix(in srgb,${p.paper} 78%, transparent)), var(--wallpaper-source,url("browzer://chrome/wallpaper/${a.wallpaper}")) center / cover,${p.gradient}`
      : p.gradient;
  return {
    ...style,
    "--frame": t.frame + "px",
    "--panel-radius": t.radius + "px",
    "--tab-radius": t.radius + "px",
    "--control-radius": Math.max(0, t.radius - 2) + "px",
    "--space": p.accent,
    "--ink": p.ink,
    "--muted": p.muted,
    "--accent": p.accent,
    "--paper": p.paper,
    "--bg": p.backgrounds[0],
    "--shade": p.backgrounds.at(-1),
    "--glass": `color-mix(in srgb,${p.paper} ${opacity}%,transparent)`,
    "--frost": glass && !transparent && t.blur ? "blur(" + t.blur + "px)" : "none",
    "--edge": `color-mix(in srgb,${p.ink} ${a.contrast ? 60 : 15}%,transparent)`,
    "--field": `color-mix(in srgb,${p.ink} 6%,${p.paper})`,
    "--tint": `color-mix(in srgb,${p.accent} 12%,${p.paper})`,
    "--hover": `color-mix(in srgb,${p.ink} 8%,transparent)`,
    ...(a.wallpaper &&
      !a.opaque &&
      !a.contrast && {
        "--motion-source": `url("browzer://chrome/wallpaper/${a.wallpaper}/motion")`,
      }),
    "--grain": String(a.opaque ? 0 : t.grain / 160),
    "--lift": `0 8px 28px -8px rgb(4 8 18 / ${t.shadow / 135})`,
    background,
  } as CSSProperties;
}
export function SidebarResize({ state: s }: { state: State }) {
  const { arrangement: l } = resolveLook(s.prefs, s.current);
  const a = s.prefs.appearance ?? {};
  const start = useRef(0);
  const direction = l.tabs === "Right" ? -1 : 1;
  const save = (size: number) => {
    const width = Math.max(192, Math.min(380, Math.round(size)));
    send("adjustLayout", a.workspaces?.[s.current]?.layout ? s.current : null, { width });
  };
  return (
    <hr
      className="rail-resize"
      aria-label="Resize sidebar"
      aria-orientation="vertical"
      tabIndex={0}
      aria-valuemin={192}
      aria-valuemax={380}
      aria-valuenow={l.width}
      title="Drag or use arrow keys to resize the sidebar"
      onPointerDown={(e) => {
        if (e.button === 0) {
          start.current = l.width - (direction * e.clientX) / ((a.scale ?? 100) / 100);
          e.currentTarget.setPointerCapture(e.pointerId);
        }
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId))
          save(start.current + (direction * e.clientX) / ((a.scale ?? 100) / 100));
      }}
      onDoubleClick={() => save(234)}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          save(l.width + (e.key === "ArrowRight" ? 10 : -10) * direction);
        }
      }}
    />
  );
}
