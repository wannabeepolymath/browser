import { useState } from "react";
import type { State } from "./contract";
import { type SiteStyle, type Sites, siteOrigin, siteStyle } from "./site-appearance";
import { send } from "./ui";

const modes = { original: "Site default", light: "Light", dark: "Dark" };

function Choice<T extends string>({
  label,
  value,
  choices,
  change,
}: {
  label: string;
  value: T;
  choices: Record<T, string>;
  change: (value: T) => void;
}) {
  return (
    <label className="row">
      {label}
      <select value={value} onChange={(e) => change(e.target.value as T)}>
        {(Object.keys(choices) as T[]).map((key) => (
          <option key={key} value={key}>
            {choices[key]}
          </option>
        ))}
      </select>
    </label>
  );
}

type SiteEdits = {
  draft?: SiteStyle | undefined;
  undo?: { style: SiteStyle | undefined; draft: SiteStyle | undefined } | undefined;
};

function Editor({
  origin,
  saved,
  edits: { draft, undo },
  setEdits,
  save,
}: {
  edits: SiteEdits;
  setEdits: (edits: SiteEdits) => void;
  origin: string;
  saved: SiteStyle | undefined;
  save: (style: SiteStyle | undefined) => void;
}) {
  const style = draft ?? saved ?? {};
  const change = (patch: SiteStyle) => setEdits({ draft: { ...style, ...patch }, undo });
  function commit(next: SiteStyle | undefined, action: "apply" | "pause" | "reset") {
    setEdits({
      draft: action === "pause" ? draft : undefined,
      undo: { style: saved, draft: action === "apply" ? undefined : draft },
    });
    save(next);
  }
  const result = siteStyle.safeParse(style);
  const invalid = (key: string) => result.error?.issues.some((issue) => issue.path[0] === key);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (draft && result.success && !saved?.paused) commit(result.data, "apply");
      }}
    >
      <div className="row flex-wrap">
        <strong className="min-w-0 flex-1 wrap-anywhere">{origin}</strong>
        <button
          type="button"
          disabled={!undo}
          onClick={() => {
            if (!undo) return;
            save(undo.style);
            setEdits({ draft: undo.draft });
          }}
        >
          Undo
        </button>
        <button type="button" onClick={() => commit({ ...saved, paused: !saved?.paused }, "pause")}>
          {saved?.paused ? "Resume" : "Pause"}
        </button>
        <button
          type="button"
          disabled={!saved && !draft}
          onClick={() => commit(undefined, "reset")}
        >
          Reset
        </button>
      </div>
      {saved?.paused && <small role="status">Paused. This site is using its own styles.</small>}
      <fieldset disabled={saved?.paused}>
        <Choice
          label="Color mode"
          value={style.mode ?? "default"}
          choices={{ default: "Use global setting", ...modes }}
          change={(mode) => change({ mode: mode === "default" ? undefined : mode })}
        />
        <Choice
          label="Font"
          value={style.font ?? "default"}
          choices={{
            default: "Site default",
            "sans-serif": "Sans serif",
            serif: "Serif",
            monospace: "Monospace",
          }}
          change={(font) => change({ font: font === "default" ? undefined : font })}
        />
        {(["text", "background"] as const).map((key) => (
          <div className="row" key={key}>
            <label className="flex flex-1 items-center justify-between gap-2">
              {key === "text" ? "Text color" : "Background color"}
              <input
                type="color"
                className="h-8 w-12"
                value={style[key] ?? (key === "text" ? "#202020" : "#ffffff")}
                onChange={(e) => change({ [key]: e.target.value })}
              />
            </label>
            <button
              type="button"
              disabled={!style[key]}
              aria-label={`Reset ${key} color`}
              onClick={() => change({ [key]: undefined })}
            >
              Default
            </button>
          </div>
        ))}
        {(["brightness", "contrast"] as const).map((key) => (
          <label className="row" key={key}>
            {key === "brightness" ? "Brightness" : "Contrast"}
            <input
              type="range"
              min="50"
              max="150"
              className="ml-auto w-2/5"
              value={style[key] ?? 100}
              aria-valuetext={`${style[key] ?? 100}%`}
              onChange={(e) => change({ [key]: e.target.valueAsNumber })}
            />
            <span className="w-12 text-right tabular-nums">{style[key] ?? 100}%</span>
          </label>
        ))}
        <label className="block py-2">
          Hide elements
          <input
            className="field mt-1 block w-full font-mono text-sm"
            spellCheck={false}
            maxLength={512}
            placeholder=".newsletter, #promo"
            value={style.hide ?? ""}
            aria-describedby="site-hide-help"
            aria-invalid={invalid("hide")}
            onChange={(e) => change({ hide: e.target.value })}
          />
        </label>
        <small className="block" id="site-hide-help">
          Use tags, classes or IDs. Separate selectors with commas.
        </small>
        <label className="block pt-3">
          Custom CSS
          <textarea
            className="field mt-1 block w-full resize-y font-mono text-sm"
            spellCheck={false}
            rows={3}
            maxLength={4096}
            placeholder="article { max-width: 42em; line-height: 1.6; }"
            value={style.css ?? ""}
            aria-describedby="site-css-help"
            aria-invalid={invalid("css")}
            onChange={(e) => change({ css: e.target.value })}
          />
        </label>
        <small className="block" id="site-css-help">
          Use the same simple selectors with colors, text styles, spacing or display. Links,
          functions and imports are disabled.
        </small>
        <div className="row">
          <small role="status">
            {invalid("hide")
              ? "Check the selectors to hide."
              : invalid("css")
                ? "Unsupported CSS. Check the selectors, properties and values."
                : draft
                  ? "Changes haven’t been applied."
                  : saved && !saved.paused
                    ? "Applied to this site."
                    : ""}
          </small>
          <button type="submit" className="primary" disabled={!draft || !result.success}>
            Apply
          </button>
        </div>
      </fieldset>
    </form>
  );
}

export function SiteControls({ state }: { state: State }) {
  // Keep unapplied edits local to this Settings tab, separate for each site.
  const [edits, setEdits] = useState<Record<string, SiteEdits>>({});
  const [selected, select] = useState("");
  const [address, type] = useState("");
  if (state.private) return null;
  const sites = state.prefs.sites ?? {};
  const update = (patch: Sites) => send("display", { sites: patch });
  const origins = new Set(Object.keys(sites.origins ?? {}));
  for (const space of state.spaces) {
    for (const tab of space.tabs) {
      const origin = siteOrigin(tab.url);
      if (origin && origin.length <= 512) origins.add(origin);
    }
  }
  for (const key of Object.keys(edits)) origins.add(key);
  if (selected) origins.add(selected);
  const origin = selected || origins.values().next().value;
  const url = address.trim();
  const target = url && siteOrigin(url.includes("://") ? url : `https://${url}`);
  return (
    <section aria-label="Websites and Reader">
      <Choice
        label="Website colors"
        value={sites.mode ?? "original"}
        choices={modes}
        change={(mode) => update({ mode })}
      />
      <small className="block">
        Applies to your regular tabs. Private windows and agent pages keep their own colors.
      </small>
      <details className="py-2">
        <summary>Customize a website</summary>
        {origin && (
          <label className="row">
            Website
            <select value={origin} onChange={(e) => select(e.target.value)}>
              {Array.from(origins, (key) => (
                <option key={key} value={key}>
                  {key}
                </option>
              ))}
            </select>
          </label>
        )}
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            if (target && target.length <= 512) {
              select(target);
              type("");
            }
          }}
        >
          <input
            aria-label="Website address"
            placeholder="example.com"
            spellCheck={false}
            className="field min-w-0 flex-1"
            value={address}
            onChange={(e) => type(e.target.value)}
          />
          <button type="submit" disabled={!target || target.length > 512}>
            Choose site
          </button>
        </form>
        {origin && (
          <Editor
            key={origin}
            origin={origin}
            saved={sites.origins?.[origin]}
            edits={edits[origin] ?? {}}
            setEdits={(next) => setEdits((previous) => ({ ...previous, [origin]: next }))}
            save={(style) => {
              const next = { ...sites.origins };
              if (style) next[origin] = style;
              else delete next[origin];
              select(origin);
              update({ origins: next });
            }}
          />
        )}
      </details>
      <Choice
        label="Reader typefaces"
        value={sites.readerType ?? "classic"}
        choices={{
          classic: "Georgia / System",
          modern: "Charter / Avenir",
          book: "Palatino / Optima",
        }}
        change={(readerType) => update({ readerType })}
      />
      <Choice
        label="Reader line spacing"
        value={sites.readerSpacing ?? "normal"}
        choices={{ compact: "Compact", normal: "Standard", relaxed: "Relaxed" }}
        change={(readerSpacing) => update({ readerSpacing })}
      />
    </section>
  );
}
