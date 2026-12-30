import { Check, RotateCcw, Undo2 } from "lucide-react";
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

function Paint({
  label,
  value,
  change,
}: {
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
    </div>
  );
}

function ThemeEditor({ value: t, change }: { value: Theme; change: (v: Theme) => void }) {
  const set = (part: Partial<Theme>) => change({ ...t, ...part });
  return (
    <details>
      <summary>Colors and finish</summary>
      <Select
        label="Finish"
        value={t.finish}
        options={finishes}
        change={(finish) => set({ finish })}
      />
      <Paint label="Accent" value={t.accent} change={(accent) => set({ accent })} />
      <Toggle
        label="Derive accent from site hostname"
        value={t.siteAccent}
        change={(siteAccent) => set({ siteAccent })}
      />
      {t.colors.slice(0, t.finish === "Solid" ? 1 : 5).map((c, i) => (
        <Paint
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
          <div className="row">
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

function Preview({ value: t, dark }: { value: Theme; dark: boolean }) {
  const p = palette(t, dark || t.preset === "Midnight");
  return (
    <span
      aria-hidden="true"
      className="look-sample"
      style={{ background: p.gradient, color: p.ink, borderRadius: t.radius / 2 + 3 }}
    >
      <span style={{ background: p.accent }} />
      <span style={{ background: p.paper, borderRadius: t.radius / 2 }}>
        <i />
        <i />
        <i />
      </span>
    </span>
  );
}

function Generate({ choose }: { choose: (t: Theme) => void }) {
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
            <Preview value={suggestion} dark={false} />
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
  apply,
  change,
}: {
  state: State;
  look: Look;
  current: Theme;
  apply: (t: Theme) => void;
  change: (part: Look, mode?: Pack["mode"]) => void;
}) {
  const [name, setName] = useState("");
  const [reply, show] = useState<ThemeReply>({});
  const [busy, setBusy] = useState(false);
  const saved = a.saved ?? [];
  const item = { name: name.trim() || current.preset, theme: current };
  const valid = namedTheme.safeParse(item).success;
  const others = saved.filter((v) => v.name !== item.name);
  const file = async (...args: ThemeRequest) => {
    if (busy) return;
    setBusy(true);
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
        <summary>Saved themes and sharing</summary>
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
        <h3>Community gallery</h3>
        <small>
          Browse a shared folder of Browzer themes or add your own. Only colors and finish settings
          are shared.
        </small>
        <div className="row">
          <button type="button" disabled={busy} onClick={() => file("gallery")}>
            Open gallery…
          </button>
          <button type="button" disabled={!valid || busy} onClick={() => file("contribute", item)}>
            Share to folder…
          </button>
        </div>
        {reply.gallery?.length === 0 && <small>No valid themes found in that folder.</small>}
        <div className="look-grid">
          {reply.gallery?.map((v, i) => (
            <button type="button" key={v.name + String(i)} onClick={() => apply(v.theme)}>
              <Preview value={v.theme} dark={false} />
              {v.name}
            </button>
          ))}
        </div>
        <h3>Sync between devices</h3>
        <small>
          Choose the same synced folder on each device. Send replaces the shared settings. Receive
          imports global themes, display options and layout. Wallpapers, websites and workspace
          overrides stay local.
        </small>
        <div className="row">
          <button type="button" disabled={busy} onClick={() => file("connect")}>
            {s.themeFolder ? "Change sync folder…" : "Choose sync folder…"}
          </button>
          {s.themeFolder && (
            <>
              <button type="button" disabled={busy} onClick={() => file("upload")}>
                Send
              </button>
              <button type="button" disabled={busy} onClick={() => file("download")}>
                Receive
              </button>
              <button type="button" onClick={() => file("disconnect")}>
                Disconnect
              </button>
            </>
          )}
        </div>
        {reply.pack && (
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
        )}
      </details>
      <details>
        <summary>Wallpaper and Dock icon</summary>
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
        <div className="row">
          <button type="button" disabled={busy} onClick={() => file("icon")}>
            Choose Dock icon…
          </button>
          <button type="button" onClick={() => file("resetIcon")}>
            Reset icon
          </button>
        </div>
      </details>
      {reply.message && <p role="status">{reply.message}</p>}
    </>
  );
}
export function AppearancePanel({ state: s }: { state: State }) {
  const p = s.prefs;
  const a = p.appearance ?? {};
  const [local, scope] = useState(false);
  const [history, remember] = useState<
    { appearance: Look; theme?: Pack["mode"]; layout?: "vertical" | "horizontal" }[]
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
  const dark =
    scheme === "dark" ||
    (scheme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  function record(part: Look, mode?: Pack["mode"]) {
    // The live preview receives every value, but one slider drag is one Undo.
    if (sliderDrag.current?.recorded) return;
    if (sliderDrag.current) sliderDrag.current.recorded = true;
    // Undo only fields changed here, even if another window edited settings meanwhile.
    const before = Object.fromEntries(Object.keys(part).map((k) => [k, a[k as keyof Look]]));
    const tabs = "layout" in part;
    remember((h) => [
      ...h.slice(-15),
      {
        appearance: before,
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
  const update = (delta: WorkspaceLook) =>
    change({ workspaces: { ...a.workspaces, [id]: { ...w, ...delta } } });
  const apply = (theme: Theme) => {
    const midnight = theme.preset === "Midnight" && t.preset !== "Midnight";
    if (local) update({ theme, ...(midnight && { mode: "dark" }) });
    else change({ theme, schedule: undefined }, midnight ? "dark" : undefined);
  };
  const { adjusted, accent } = palette(t, dark, a);
  const schedule = a.schedule;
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
          onClick={() => {
            const last = history.at(-1);
            if (last) {
              send("display", last);
              remember(history.slice(0, -1));
            }
          }}
        >
          <Undo2 size={14} />
          Undo
        </button>
        <button type="button" onClick={reset}>
          <RotateCcw size={14} />
          Reset {local ? "workspace" : "defaults"}
        </button>
      </div>
      <div className="look-scope">
        <button type="button" aria-pressed={!local} onClick={() => scope(false)}>
          Browser defaults
        </button>
        <button type="button" className="truncate" aria-pressed={local} onClick={() => scope(true)}>
          Workspace · {workspace?.name}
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
            <button type="button" className="link" onClick={() => update({ theme: undefined })}>
              Use browser theme
            </button>
          )}
          {w.layout && (
            <button
              type="button"
              className="link ml-3"
              onClick={() => update({ layout: undefined })}
            >
              Use browser layout
            </button>
          )}
        </>
      ) : (
        <Select
          label="Appearance"
          options={modes}
          value={p.theme}
          change={(mode) => change({}, mode)}
        />
      )}
      <div className="look-grid">
        {presets.map((name) => {
          const selected = t.preset === name;
          return (
            <button
              key={name}
              type="button"
              aria-pressed={selected}
              onClick={() => apply(preset(name))}
            >
              <Preview value={selected ? t : preset(name)} dark={dark} />
              <span>
                {name}
                {selected && <Check size={14} />}
              </span>
            </button>
          );
        })}
      </div>
      <small className="block mb-3">
        {s.private
          ? "Private windows always use the dark private palette."
          : !local && w.theme
            ? "This workspace has its own theme."
            : "Changes apply immediately."}{" "}
        {adjusted && chosen ? "Accent adjusted to " + accent + " for readable text." : ""}
      </small>
      <ThemeEditor value={t} change={apply} />
      <LayoutControls
        layout={arrangement}
        change={(patch) => {
          record(local ? { workspaces: a.workspaces } : { layout: a.layout });
          send("adjustLayout", local ? id : null, patch);
        }}
      />
      {!local && (
        <>
          <details>
            <summary>Day and night</summary>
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
            <summary>Accessibility and text</summary>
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
          <ThemeLibrary state={s} current={t} look={a} change={change} apply={apply} />
          <details onToggle={(e) => openGenerator(e.currentTarget.open)}>
            <summary>Generate with Codex</summary>
            {generator && <Generate choose={apply} />}
          </details>
          <details hidden={local}>
            <summary>Websites and Reader</summary>
            <SiteControls state={s} />
          </details>
          {!local && (
            <details>
              <summary>Agent display and alerts</summary>
              <AgentControls state={s} />
            </details>
          )}
        </>
      )}
    </div>
  );
}
