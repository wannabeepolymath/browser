import {
  Accessibility,
  ArrowDownToLine,
  ArrowUpFromLine,
  BookOpen,
  Bot,
  Check,
  ChevronRight,
  Cloud,
  CloudOff,
  FolderOpen,
  Globe,
  Image,
  Palette,
  RotateCcw,
  Sparkles,
  SunMoon,
  SwatchBook,
  Undo2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AgentControls } from "./agent-controls";
import {
  color,
  finishes,
  generatedTheme,
  hex,
  icons,
  type Look,
  modes,
  namedTheme,
  type Pack,
  palette,
  preset,
  presets,
  resolveLook,
  rgb,
  type Theme,
  type WorkspaceLook,
} from "./appearance";
import type { State, ThemeReply, ThemeRequest } from "./contract";
import { LayoutControls, Range, Select, Toggle } from "./layout-controls";
import { SiteControls } from "./site-controls";
import { run, send } from "./ui";

const designs = [
  {
    name: "Tidepool",
    theme: { ...preset("Glass"), colors: ["#65a9b0", "#d3ebb8", "#a8ceda"], accent: "#06675e" },
  },
  {
    name: "Fig",
    theme: { ...preset("Paper"), colors: ["#dc9b9e", "#976592"], accent: "#813d5c", intensity: 58 },
  },
  {
    name: "Cobalt",
    theme: { ...preset("Midnight"), colors: ["#18253f", "#343c8e"], accent: "#91bdff" },
  },
];
function Paint({
  channels,
  label,
  value,
  change,
}: {
  channels: boolean;
  label: string;
  value: string;
  change: (v: string) => void;
}) {
  const [draft, edit] = useState<string>();
  return (
    <div className="row look-paint">
      <label>
        {label}
        <input type="color" value={value} onChange={(e) => change(e.target.value)} />
      </label>
      {!channels ? (
        <input
          className="field"
          aria-label={label + " HEX"}
          spellCheck={false}
          maxLength={7}
          value={draft ?? value}
          aria-invalid={draft !== undefined && !hex.safeParse(draft).success}
          onBlur={() => edit(undefined)}
          onChange={(e) => {
            const text = e.target.value;
            edit(text);
            if (hex.safeParse(text).success) change(text);
          }}
        />
      ) : (
        <div className="look-rgb">
          {rgb(value).map((v, i) => (
            <label key={["R", "G", "B"][i]}>
              {["R", "G", "B"][i]}
              <input
                className="field"
                aria-label={label + " " + ["red", "green", "blue"][i]}
                type="number"
                min="0"
                max="255"
                value={v}
                onChange={(e) => {
                  const next = rgb(value);
                  next[i] = e.target.valueAsNumber || 0;
                  change(color(next));
                }}
              />
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

function ThemeEditor({ value: t, change }: { value: Theme; change: (v: Theme) => void }) {
  const [format, setFormat] = useState<"HEX" | "RGB">("HEX");
  const set = (part: Partial<Theme>) => change({ ...t, ...part });
  return (
    <details>
      <summary>
        <Palette size={17} aria-hidden="true" />
        Colors and finish
        <ChevronRight size={16} aria-hidden="true" />
      </summary>
      <Select
        label="Finish"
        value={t.finish}
        options={finishes}
        change={(finish) => set({ finish })}
      />
      <div className="row">
        Color values
        <fieldset className="look-format" aria-label="Color values">
          {(["HEX", "RGB"] as const).map((name) => (
            <button
              key={name}
              type="button"
              aria-pressed={format === name}
              onClick={() => setFormat(name)}
            >
              {name}
            </button>
          ))}
        </fieldset>
      </div>
      <Paint
        channels={format === "RGB"}
        label="Accent"
        value={t.accent}
        change={(accent) => set({ accent })}
      />
      <Toggle
        label="Derive accent from site hostname"
        value={t.siteAccent}
        change={(siteAccent) => set({ siteAccent })}
      />
      {t.finish !== "Solid" && (
        <div className="look-gradient">
          <strong>Background gradient</strong>
          <span
            aria-hidden="true"
            style={{
              background:
                t.colors.length > 1
                  ? `linear-gradient(${t.angle}deg, ${t.colors.join(",")})`
                  : t.colors[0],
            }}
          />
        </div>
      )}
      {t.colors.slice(0, t.finish === "Solid" ? 1 : 5).map((c, i) => (
        <Paint
          channels={format === "RGB"}
          key={["first", "second", "third", "fourth", "fifth"][i]}
          label={i ? "Stop " + (i + 1) : "Background"}
          value={c}
          change={(v) =>
            set({ colors: t.colors.map((original, index) => (index === i ? v : original)) })
          }
        />
      ))}
      {t.finish !== "Solid" && (
        <>
          <div className="row look-actions">
            <button
              type="button"
              disabled={t.colors.length === 5}
              onClick={() => set({ colors: [...t.colors, t.accent] })}
            >
              Add color
            </button>
            <button
              type="button"
              disabled={t.colors.length === 1}
              onClick={() => set({ colors: t.colors.slice(0, -1) })}
            >
              Remove last color
            </button>
          </div>
          <Range
            label="Direction"
            value={t.angle}
            max={360}
            unit="°"
            change={(angle) => set({ angle })}
          />
        </>
      )}
      <h3>Surface and frame</h3>
      <Range
        label="Intensity"
        value={t.intensity}
        max={100}
        unit="%"
        change={(intensity) => set({ intensity })}
      />
      <Range label="Blur" value={t.blur} max={40} unit="px" change={(blur) => set({ blur })} />
      <Range label="Grain" value={t.grain} max={50} unit="%" change={(grain) => set({ grain })} />
      <Range
        label="Shadow"
        value={t.shadow}
        max={100}
        unit="%"
        change={(shadow) => set({ shadow })}
      />
      <Range
        label="Corner radius"
        value={t.radius}
        max={24}
        unit="px"
        change={(radius) => set({ radius })}
      />
      <Range
        label="Frame width"
        value={t.frame}
        max={20}
        unit="px"
        change={(frame) => set({ frame })}
      />
      <Toggle label="Borderless" value={!t.frame} change={(v) => set({ frame: v ? 0 : 8 })} />
      <Toggle
        label="Animate wallpaper and gradient"
        value={t.motion}
        change={(motion) => set({ motion })}
      />
    </details>
  );
}

function isDark(mode: Pack["mode"]) {
  return (
    mode === "dark" || (mode === "system" && matchMedia("(prefers-color-scheme: dark)").matches)
  );
}

function Preview({ value: t, dark, look }: { value: Theme; dark: boolean; look?: Look }) {
  const p = palette(t, dark, look);
  return (
    <span
      aria-hidden="true"
      className="look-sample"
      style={{ background: p.gradient, color: p.ink, borderRadius: t.radius / 2 + 3 }}
    >
      <span style={{ background: p.accent }} />
      <span style={{ background: p.paper, borderRadius: t.radius / 2 }}>
        <span className="sample-bar" style={{ color: p.accent }} />
        <i />
        <i />
        <i />
      </span>
    </span>
  );
}

function Generate({
  choose,
  preview,
}: {
  choose: (t: Theme) => void;
  preview: (t: Theme) => React.ReactNode;
}) {
  const [brief, setBrief] = useState("");
  const [connected, connect] = useState(false);
  const [pending, start] = useState<number>();
  const [suggestion, suggest] = useState<Theme>();
  const [error, fail] = useState("");
  useEffect(
    () =>
      window.browzer.chat((chat) => {
        connect(chat.status === "ready" && !chat.reading);
        if (!pending) return;
        const item = chat.items.findLast((i) => i.type === "assistant" && i.at >= pending);
        if (chat.status === "running" || chat.status === "starting") return;
        if (item?.type === "assistant") {
          try {
            suggest(generatedTheme(item.text));
          } catch {
            fail("The reply wasn’t a valid theme. Try a simpler description.");
          }
          start(undefined);
        } else if (chat.status !== "ready" || Date.now() - pending > 1500) {
          fail("No theme returned. Check Agent Chat for details.");
          start(undefined);
        }
      }),
    [pending],
  );
  return (
    <div className="look-generate">
      <label>
        Describe your theme
        <input
          className="field"
          placeholder="Foggy coast, cool blue, soft edges"
          maxLength={450}
          value={brief}
          onChange={(e) => setBrief(e.target.value)}
        />
      </label>
      <small>
        Uses one turn in your connected Codex conversation. Provider usage limits and charges apply.
        No page or saved memory is attached.
      </small>
      <div className="row">
        {connected || pending ? (
          <button
            type="button"
            disabled={!!pending || !brief.trim()}
            onClick={() => {
              start(Date.now());
              suggest(undefined);
              fail("");
              send(
                "chat",
                "send",
                `Design a desktop theme. Return only a single JSON object matching this example, keeping the same keys and types. No tools or actions. Use 1–5 six-digit HEX colors, angle 0–360, intensity and shadow 0–100, radius 0–24, blur 0–40, grain 0–50, frame 0–20, integers. Preset must be one of ${presets.join(", ")} and finish one of ${finishes.join(", ")}. Example: ${JSON.stringify(preset("Browzer"))}. Design description: ${JSON.stringify(brief)}`,
                undefined,
                "skipMemory",
              );
            }}
          >
            {pending ? "Generating…" : "Generate once"}
          </button>
        ) : (
          <button type="button" onClick={() => run("chat")}>
            Toggle Agent Chat to connect
          </button>
        )}
        {pending && (
          <button
            type="button"
            onClick={() => {
              send("chat", "stop");
              start(undefined);
            }}
          >
            Stop
          </button>
        )}
        {suggestion && (
          <button type="button" onClick={() => choose(suggestion)}>
            {preview(suggestion)}
            Apply generated theme
          </button>
        )}
      </div>
      <small role="status">{error}</small>
    </div>
  );
}

function ThemeLibrary({
  state: s,
  look: a,
  current,
  preview,
  apply,
  editTheme,
  change,
}: {
  state: State;
  look: Look;
  current: Theme;
  preview: (t: Theme) => React.ReactNode;
  apply: (t: Theme) => void;
  editTheme: (t: Theme) => void;
  change: (part: Look, mode?: Pack["mode"]) => void;
}) {
  const [name, setName] = useState("");
  const [reply, show] = useState<ThemeReply>({});
  const [busy, setBusy] = useState(false);
  const [action, setAction] = useState<ThemeRequest[0]>();
  const received =
    reply.pack &&
    resolveLook(
      {
        theme: reply.pack.mode,
        appearance: reply.pack.appearance,
        layout: s.prefs.layout,
      },
      "",
    );
  const automatic = !!s.themeSync && s.themeSync !== "off";
  const message = (...actions: ThemeRequest[0][]) =>
    action &&
    actions.includes(action) &&
    reply.message && (
      <p role="status" className="look-feedback">
        {reply.message}
      </p>
    );
  const saved = a.saved ?? [];
  const item = { name: name.trim() || current.preset, theme: current };
  const valid = namedTheme.safeParse(item).success;
  const others = saved.filter((v) => v.name !== item.name);
  const file = async (...args: ThemeRequest) => {
    if (busy) return;
    setBusy(true);
    setAction(args[0]);
    show({});
    try {
      const r = await window.browzer.theme(...args);
      show(r);
      if (r.wallpaper) change({ wallpaper: r.wallpaper });
    } catch {
      show({ message: "Couldn’t access that file." });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <details>
        <summary>
          <SwatchBook size={17} aria-hidden="true" />
          Saved themes and sharing
          <ChevronRight size={16} aria-hidden="true" />
        </summary>
        <small>Saving, replacing or removing a theme changes the library for all workspaces.</small>
        <label className="row">
          Theme name
          <input
            className="field"
            maxLength={48}
            value={name}
            placeholder={current.preset}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <div className="row">
          <button
            type="button"
            className="primary"
            disabled={!valid || others.length >= 32}
            onClick={() => change({ saved: [...others, item] })}
          >
            {others.length !== saved.length ? "Replace saved theme" : "Save theme"}
          </button>
          <button type="button" disabled={!valid || busy} onClick={() => file("export", item)}>
            Export…
          </button>
          <button type="button" disabled={busy} onClick={() => file("import")}>
            Import theme…
          </button>
        </div>
        {saved.map((v) => (
          <div key={v.name} className="row">
            <strong className="flex-1">{v.name}</strong>
            <button type="button" onClick={() => apply(v.theme)}>
              Apply
            </button>
            <button
              type="button"
              onClick={() => change({ saved: saved.filter((i) => i.name !== v.name) })}
            >
              Remove
            </button>
          </div>
        ))}
        {message("export", "import")}
        <h3 tabIndex={-1}>Community gallery</h3>
        <small>
          Apply a design from Browzer, browse public themes on GitHub or open a shared folder.
        </small>
        <div className="look-grid">
          {designs.map((v) => (
            <button key={v.name} type="button" onClick={() => apply(v.theme)}>
              {preview(v.theme)}
              <span>{v.name}</span>
            </button>
          ))}
        </div>
        <div className="row look-actions">
          <button type="button" disabled={busy} onClick={() => file("community")}>
            <Globe size={15} />
            {busy && action === "community" ? "Checking GitHub…" : "Browse GitHub"}
          </button>
          <button type="button" disabled={busy} onClick={() => file("gallery")}>
            <FolderOpen size={15} />
            Open gallery…
          </button>
          <button type="button" disabled={!valid || busy} onClick={() => file("contribute", item)}>
            Share to folder…
          </button>
        </div>
        {message("gallery", "community", "contribute")}
        {action === "gallery" && reply.gallery?.length === 0 && (
          <small>No valid themes found in that folder.</small>
        )}
        <details className="look-help">
          <summary>How to publish a public theme</summary>
          <small>
            Export your theme as <code>theme.browzer.json</code>. Put it at the root of a public
            GitHub repository and add the topic <code>browzer-theme</code>. Browse GitHub lists up
            to 12 repositories by stars. Browzer never uploads a theme for you.
          </small>
        </details>
        <div className="look-grid">
          {reply.gallery?.map((v, i) => (
            <button type="button" key={v.name + String(i)} onClick={() => apply(v.theme)}>
              {preview(v.theme)}
              <span>{v.name}</span>
              {v.repository && <small>{v.repository}</small>}
            </button>
          ))}
        </div>
        <h3 tabIndex={-1}>Sync between devices</h3>
        <small>
          {s.themeFolder
            ? "Themes, layout and display settings sync. Wallpapers, site styles and workspace overrides stay local."
            : "Choose the same iCloud Drive or shared folder on each device."}
        </small>
        {s.themeFolder && (
          <>
            <div className="row look-actions look-folder">
              <FolderOpen size={16} aria-hidden="true" />
              <strong className="truncate" title={s.themeFolder}>
                {s.themeFolder}
              </strong>
              <button type="button" disabled={busy} onClick={() => file("connect")}>
                Change sync folder…
              </button>
              <button
                type="button"
                className="link"
                disabled={busy}
                onClick={() => file("disconnect")}
              >
                Disconnect
              </button>
            </div>
            <label className="row look-sync">
              {automatic ? <Cloud size={17} /> : <CloudOff size={17} />} Automatic sync
              <input
                type="checkbox"
                checked={automatic}
                disabled={busy}
                onChange={() => file(automatic ? "disableSync" : "enableSync")}
              />
            </label>
            <small role="status">
              {s.themeSync === "conflict"
                ? "These copies differ. Turn off automatic sync, then send your settings or review the folder copy."
                : s.themeSync === "offline"
                  ? "Can’t read the shared file. Check the folder or turn sync off to send a new copy."
                  : automatic
                    ? "Connected. Browzer checks for changes every five seconds."
                    : "Send replaces the folder copy. Receive lets you review it before applying."}
            </small>
          </>
        )}
        {!automatic && (
          <div className="row look-actions">
            {!s.themeFolder ? (
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => file("connect")}
              >
                <FolderOpen size={16} />
                Choose sync folder…
              </button>
            ) : (
              <>
                <button type="button" disabled={busy} onClick={() => file("upload")}>
                  <ArrowUpFromLine size={15} />
                  Send
                </button>
                <button type="button" disabled={busy} onClick={() => file("download")}>
                  <ArrowDownToLine size={15} />
                  Receive
                </button>
              </>
            )}
          </div>
        )}
        {message("connect", "upload", "download", "disconnect", "disableSync", "enableSync")}
        {reply.pack && received && s.themeFolder && !automatic && (
          <div className="look-received">
            <Preview
              value={received.chosen ?? preset("Browzer")}
              dark={isDark(received.scheme)}
              look={reply.pack.appearance}
            />
            <p>
              {received.chosen?.preset ?? "Browzer"} · {received.scheme} ·{" "}
              {reply.pack.appearance.saved?.length ?? 0} saved themes. Applying replaces this
              device’s browser defaults and saved themes.
            </p>
            <button
              className="primary"
              type="button"
              onClick={() => {
                if (!reply.pack) return;
                change(
                  {
                    theme: undefined,
                    layout: undefined,
                    schedule: undefined,
                    saved: undefined,
                    palette: undefined,
                    reduceMotion: undefined,
                    opaque: undefined,
                    contrast: undefined,
                    scale: undefined,
                    sidebarText: undefined,
                    ...reply.pack.appearance,
                  },
                  reply.pack.mode,
                );
                show({ message: "Synced appearance applied." });
              }}
            >
              Apply received settings
            </button>
          </div>
        )}
      </details>
      <details>
        <summary>
          <Image size={17} aria-hidden="true" />
          Wallpaper and Dock icon
          <ChevronRight size={16} aria-hidden="true" />
        </summary>
        <small>
          Wallpaper and Dock icon changes apply to all workspaces. PNG, JPEG, GIF or WebP up to 12
          MB and 40 megapixels. Animations can have up to 600 frames and 300 megapixels in total.
        </small>
        <div className="row">
          <button type="button" disabled={busy} onClick={() => file("wallpaper")}>
            Choose wallpaper…
          </button>
          {a.wallpaper && (
            <button type="button" onClick={() => change({ wallpaper: undefined })}>
              Remove wallpaper
            </button>
          )}
        </div>
        {a.wallpaper && (
          <Toggle
            label="Play wallpaper animation"
            value={current.motion}
            change={(motion) => editTheme({ ...current, motion })}
          />
        )}
        {message("wallpaper")}
        <div className="row">
          <button type="button" disabled={busy} onClick={() => file("icon")}>
            Choose Dock icon…
          </button>
          <button type="button" onClick={() => file("resetIcon")}>
            Reset icon
          </button>
        </div>
        {message("icon", "resetIcon")}
      </details>
    </>
  );
}
export function AppearancePanel({ state: s }: { state: State }) {
  const p = s.prefs;
  const a = p.appearance ?? {};
  const [local, scope] = useState(false);
  const [history, remember] = useState<
    {
      appearance: Look;
      theme?: Pack["mode"];
      layout?: "vertical" | "horizontal";
      workspace?: { id: string; patch: WorkspaceLook };
    }[]
  >([]);
  const [generator, openGenerator] = useState(false);
  const sliderDrag = useRef<{ recorded: boolean } | null>(null);
  const endDrag = () => {
    sliderDrag.current = null;
  };
  const id = s.current;
  const workspace = s.spaces.find((w) => w.id === id);
  const w = a.workspaces?.[id] ?? {};
  const { chosen, arrangement, scheme } = resolveLook(p, local ? id : "");
  const t = chosen ?? preset("Browzer");
  const customized = JSON.stringify(t) !== JSON.stringify(preset(t.preset));
  const dark = isDark(scheme);
  function record(part: Look, mode?: Pack["mode"], delta?: WorkspaceLook) {
    // The live preview receives every value, but one slider drag is one Undo.
    if (sliderDrag.current?.recorded) return;
    if (sliderDrag.current) sliderDrag.current.recorded = true;
    // Undo only fields changed here, even if another window edited settings meanwhile.
    const before = Object.fromEntries(Object.keys(part).map((k) => [k, a[k as keyof Look]]));
    const patch =
      delta &&
      Object.fromEntries(Object.keys(delta).map((key) => [key, w[key as keyof WorkspaceLook]]));
    const tabs = "layout" in part;
    // Keep one complete wallpaper replacement undoable, including its animation.
    remember((h) => [
      ...h
        .slice("wallpaper" in part ? h.findLastIndex((v) => "wallpaper" in v.appearance) + 1 : -15)
        .slice(-15),
      {
        appearance: before,
        ...(patch && { workspace: { id, patch } }),
        ...(mode && { theme: p.theme }),
        ...(tabs && { layout: p.layout }),
      },
    ]);
  }
  function change(part: Look, mode?: Pack["mode"]) {
    record(part, mode);
    const tabs = "layout" in part;
    send("display", {
      appearance: part,
      ...(mode && { theme: mode }),
      ...(tabs && { layout: part.layout?.tabs === "Top" ? "horizontal" : "vertical" }),
    });
  }
  const update = (delta: WorkspaceLook) => {
    record({}, undefined, delta);
    send("adjustWorkspace", id, delta);
  };
  const switchesToDark = (theme: Theme) => theme.preset === "Midnight" && t.preset !== "Midnight";
  // Browser selections clear the schedule. Workspace selections inherit the active period.
  const preview = (theme: Theme) => (
    <Preview
      value={theme}
      dark={switchesToDark(theme) || (local ? dark : isDark(p.theme))}
      look={a}
    />
  );
  const apply = (theme: Theme) => {
    const midnight = switchesToDark(theme);
    if (local) update({ theme, ...(midnight && { mode: "dark" }) });
    else change({ theme, schedule: undefined }, midnight ? "dark" : undefined);
  };
  const { adjusted, accent, gradient } = palette(t, dark, a);
  const schedule = a.schedule;
  const editTheme = (theme: Theme) => {
    if (local || !schedule) return apply(theme);
    const key = chosen === schedule.dayTheme ? "dayTheme" : "nightTheme";
    change({ schedule: { ...schedule, [key]: theme } });
  };
  const reset = () => {
    if (!local) {
      const { saved: _, workspaces: __, ...defaults } = a;
      return change(
        {
          ...Object.fromEntries(Object.keys(defaults).map((key) => [key, undefined])),
          layout: undefined,
        },
        "system",
      );
    }
    const workspaces = { ...a.workspaces };
    delete workspaces[id];
    change({ workspaces });
  };
  return (
    <div
      data-setting="appearance"
      tabIndex={-1}
      className="look"
      onPointerDownCapture={(e) => {
        sliderDrag.current =
          e.target instanceof HTMLInputElement && e.target.type === "range"
            ? { recorded: false }
            : null;
      }}
      onPointerUpCapture={endDrag}
      onPointerCancelCapture={endDrag}
      onKeyDownCapture={endDrag}
    >
      <div className="look-title">
        <h2>Appearance</h2>
        <button
          type="button"
          disabled={!history.length}
          aria-label="Undo"
          title="Undo"
          onClick={() => {
            const last = history.at(-1);
            if (last) {
              if (last.workspace) send("adjustWorkspace", last.workspace.id, last.workspace.patch);
              else send("display", last);
              remember(history.slice(0, -1));
            }
          }}
        >
          <Undo2 size={14} />
          <span>Undo</span>
        </button>
        <button
          type="button"
          onClick={reset}
          aria-label={local ? "Reset workspace" : "Reset defaults"}
          title={local ? "Reset workspace" : "Reset defaults"}
        >
          <RotateCcw size={14} />
          <span>Reset {local ? "workspace" : "defaults"}</span>
        </button>
      </div>
      <div className="look-scope">
        <button type="button" aria-pressed={!local} onClick={() => scope(false)}>
          {!local && <Check aria-hidden="true" size={14} />} Browser defaults
        </button>
        <button type="button" className="truncate" aria-pressed={local} onClick={() => scope(true)}>
          {local && <Check aria-hidden="true" size={14} />}{" "}
          <span className="truncate">Workspace · {workspace?.name}</span>
        </button>
      </div>
      {local ? (
        <>
          <Select
            label="Workspace icon"
            options={icons}
            value={w.icon ?? "Dot"}
            change={(icon) => update({ icon })}
          />
          <Select
            label="Workspace mode"
            options={["inherit", ...modes] as const}
            value={w.mode ?? "inherit"}
            change={(mode) => update({ mode: mode === "inherit" ? undefined : mode })}
          />
          {w.theme && (
            <button
              type="button"
              className="look-inherit"
              onClick={() => update({ theme: undefined })}
            >
              <Undo2 size={14} /> Use browser theme
            </button>
          )}
          {w.layout && (
            <button
              type="button"
              className="look-inherit ml-3"
              onClick={() => update({ layout: undefined })}
            >
              <Undo2 size={14} /> Use browser layout
            </button>
          )}
        </>
      ) : (
        <Select
          label="Appearance"
          caption="Color mode"
          options={modes}
          value={p.theme}
          change={(mode) => change({}, mode)}
        />
      )}
      <div className="look-presets">
        <h3>Themes</h3>
        <span>
          {customized && (
            <i aria-hidden="true" style={{ background: gradient, borderColor: accent }} />
          )}
          {customized ? "Custom · Based on " : ""}
          {t.preset}
        </span>
      </div>
      <small className="block mb-3">
        {s.private && "Private windows keep their dark palette. "}
        {local ? (
          "Theme and layout changes apply only to this workspace. "
        ) : (
          <>
            {w.theme && "This workspace uses its own theme. "}
            {schedule
              ? "Choosing a browser preset turns off the day and night schedule. "
              : "Changes apply immediately. "}
          </>
        )}
        {t.preset !== "Midnight" && "Midnight also switches to dark mode. "}
        {adjusted && chosen ? "Accent adjusted to " + accent + " for readable text." : ""}
      </small>
      <fieldset className="look-grid" aria-label="Themes">
        {presets.map((name) => {
          const selected = !customized && t.preset === name;
          const original = preset(name);
          return (
            <button
              key={name}
              type="button"
              aria-pressed={selected}
              onClick={() => apply(original)}
            >
              {preview(original)}
              <span>
                {name}
                {selected && <Check size={14} />}
              </span>
            </button>
          );
        })}
      </fieldset>
      <ThemeEditor value={t} change={editTheme} />
      <LayoutControls
        layout={arrangement}
        change={(patch) => {
          if (local) record({}, undefined, { layout: w.layout });
          else record({ layout: a.layout });
          send("adjustLayout", local ? id : null, patch);
        }}
      />
      {!local && (
        <>
          <details>
            <summary>
              <SunMoon size={17} aria-hidden="true" />
              Day and night
              <ChevronRight size={16} aria-hidden="true" />
            </summary>
            <Toggle
              label="Schedule themes"
              value={!!schedule}
              change={(enabled) =>
                change({
                  schedule: enabled
                    ? { day: "07:00", night: "19:00", dayTheme: t, nightTheme: preset("Midnight") }
                    : undefined,
                })
              }
            />
            {schedule && (
              <>
                {(["day", "night"] as const).map((period) => {
                  const key = period === "day" ? "dayTheme" : "nightTheme";
                  const options = [...presets, ...(a.saved ?? []).map((v) => "Saved · " + v.name)];
                  const selected = a.saved?.find(
                    (v) => JSON.stringify(v.theme) === JSON.stringify(schedule[key]),
                  );
                  return (
                    <div key={period}>
                      <label className="row">
                        {period === "day" ? "Day begins" : "Night begins"}
                        <input
                          type="time"
                          value={schedule[period]}
                          onChange={(e) => {
                            if (
                              e.target.value &&
                              e.target.value !== schedule[period === "day" ? "night" : "day"]
                            )
                              change({ schedule: { ...schedule, [period]: e.target.value } });
                          }}
                        />
                      </label>
                      <Select
                        label={period === "day" ? "Day theme" : "Night theme"}
                        value={selected ? "Saved · " + selected.name : schedule[key].preset}
                        options={options}
                        change={(name) =>
                          change({
                            schedule: {
                              ...schedule,
                              [key]:
                                a.saved?.find((v) => "Saved · " + v.name === name)?.theme ??
                                preset(name as Theme["preset"]),
                            },
                          })
                        }
                      />
                    </div>
                  );
                })}
                <small>
                  Uses this device’s clock. Choosing a new browser preset turns off scheduling.
                </small>
              </>
            )}
          </details>
          <details>
            <summary>
              <Accessibility size={17} aria-hidden="true" />
              Accessibility and text
              <ChevronRight size={16} aria-hidden="true" />
            </summary>
            <Range
              label="Browser interface size"
              min={85}
              max={135}
              unit="%"
              value={a.scale ?? 100}
              change={(scale) => change({ scale })}
            />
            <Range
              label="Sidebar text"
              min={11}
              max={20}
              unit="px"
              value={a.sidebarText ?? 13}
              change={(sidebarText) => change({ sidebarText })}
            />
            <Select
              label="Color palette"
              options={["Standard", "Blue & orange", "Purple & gold", "Monochrome"] as const}
              value={a.palette ?? "Standard"}
              change={(palette) => change({ palette })}
            />
            <Toggle
              label="High contrast"
              value={a.contrast}
              change={(contrast) => change({ contrast })}
            />
            <Toggle
              label="Reduce motion"
              value={a.reduceMotion}
              change={(reduceMotion) => change({ reduceMotion })}
            />
            <Toggle
              label="Reduce transparency"
              value={a.opaque}
              change={(opaque) => change({ opaque })}
            />
          </details>
        </>
      )}
      {!s.private && (
        <>
          <ThemeLibrary
            state={s}
            current={t}
            preview={preview}
            look={a}
            change={change}
            apply={apply}
            editTheme={editTheme}
          />
          <details onToggle={(e) => openGenerator(e.currentTarget.open)}>
            <summary>
              <Sparkles size={17} aria-hidden="true" />
              Generate with Codex
              <ChevronRight size={16} aria-hidden="true" />
            </summary>
            {generator && <Generate choose={apply} preview={preview} />}
          </details>
          <details hidden={local}>
            <summary>
              <BookOpen size={17} aria-hidden="true" />
              Websites and Reader
              <ChevronRight size={16} aria-hidden="true" />
            </summary>
            <SiteControls state={s} />
          </details>
          {!local && (
            <details>
              <summary>
                <Bot size={17} aria-hidden="true" />
                Agent display and alerts
                <ChevronRight size={16} aria-hidden="true" />
              </summary>
              <AgentControls state={s} />
            </details>
          )}
        </>
      )}
    </div>
  );
}
