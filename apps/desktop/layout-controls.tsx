import { ArrowDown, ArrowUp, ChevronRight, GripVertical, PanelsTopLeft } from "lucide-react";
import { useState } from "react";
import { type Layout, sections, sidebarGroups, toolbar } from "./appearance";

export function Select<T extends string>({
  label,
  caption,
  value,
  options,
  change,
}: {
  label: string;
  caption?: string;
  value: T;
  options: readonly T[];
  change: (v: T) => void;
}) {
  return (
    <label className="row">
      {caption ?? label}
      <select
        aria-label={caption ? label : undefined}
        value={value}
        onChange={(e) => change(e.target.value as T)}
      >
        {options.map((v) => (
          <option key={v} value={v}>
            {v.charAt(0).toUpperCase() + v.slice(1)}
          </option>
        ))}
      </select>
    </label>
  );
}
export function Toggle({
  label,
  value,
  change,
}: {
  label: string;
  value: boolean | undefined;
  change: (v: boolean) => void;
}) {
  return (
    <label className="row">
      {label}
      <input type="checkbox" checked={!!value} onChange={(e) => change(e.target.checked)} />
    </label>
  );
}
export function Range({
  label,
  value,
  min = 0,
  max,
  unit = "",
  change,
}: {
  label: string;
  value: number;
  min?: number;
  max: number;
  unit?: string;
  change: (v: number) => void;
}) {
  return (
    <label className="row look-range">
      {label}
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        value={value}
        aria-valuetext={value + unit}
        onChange={(e) => change(e.target.valueAsNumber)}
      />
      <span>
        {value}
        {unit}
      </span>
    </label>
  );
}
function Order<T extends string>({
  label,
  all,
  order,
  change,
}: {
  label: string;
  all: readonly T[];
  order: T[];
  change: (v: T[]) => void;
}) {
  const [drag, setDrag] = useState<T>();
  const move = (v: T, to: number) => {
    const next = order.filter((x) => x !== v);
    next.splice(to, 0, v);
    change(next);
  };
  return (
    <details className="look-order">
      <summary>
        <h3>{label}</h3>
        <small>
          {order.length} of {all.length} shown
        </small>
        <ChevronRight size={16} aria-hidden="true" />
      </summary>
      <small>Drag to reorder or use the arrows. Uncheck an item to hide it.</small>
      {[...order, ...all.filter((x) => !order.includes(x))].map((v) => {
        const i = order.indexOf(v);
        return (
          <fieldset
            key={v}
            className="row"
            draggable={i >= 0}
            onDragStart={(e) => {
              setDrag(v);
              e.dataTransfer.effectAllowed = "move";
            }}
            onDragEnd={() => setDrag(undefined)}
            onDragOver={(e) => {
              if (drag && i >= 0) e.preventDefault();
            }}
            onDrop={(e) => {
              if (drag && i >= 0) {
                e.preventDefault();
                move(drag, i);
              }
            }}
          >
            <GripVertical size={14} aria-hidden="true" />
            <label>
              <input
                type="checkbox"
                checked={i >= 0}
                onChange={(e) =>
                  change(e.target.checked ? [...order, v] : order.filter((x) => x !== v))
                }
              />
              {v}
            </label>
            <button
              type="button"
              aria-label={"Move " + v + " earlier"}
              disabled={i <= 0}
              onClick={() => move(v, i - 1)}
            >
              <ArrowUp size={14} />
            </button>
            <button
              type="button"
              aria-label={"Move " + v + " later"}
              disabled={i < 0 || i === order.length - 1}
              onClick={() => move(v, i + 1)}
            >
              <ArrowDown size={14} />
            </button>
          </fieldset>
        );
      })}
    </details>
  );
}

export function LayoutControls({
  layout: l,
  change,
}: {
  layout: Layout;
  change: (layout: Partial<Layout>) => void;
}) {
  const set = change;
  return (
    <details>
      <summary>
        <PanelsTopLeft size={17} aria-hidden="true" />
        Layout and controls
        <ChevronRight size={16} aria-hidden="true" />
      </summary>
      <Select
        label="Tab position"
        options={["Left", "Right", "Top"] as const}
        value={l.tabs}
        change={(tabs) => set({ tabs })}
      />
      {l.tabs !== "Top" && (
        <>
          <Range
            label="Sidebar width"
            value={l.width}
            min={192}
            max={380}
            unit="px"
            change={(width) => set({ width })}
          />
          <Select
            label="Address bar"
            options={["Toolbar", "Sidebar"] as const}
            value={l.address}
            change={(address) => set({ address })}
          />
          <Toggle
            label="Auto-hide sidebar"
            value={l.autoHide}
            change={(autoHide) => set({ autoHide })}
          />
        </>
      )}
      <Select
        label="Chat position"
        options={["Left", "Right"] as const}
        value={l.chat}
        change={(chat) => set({ chat })}
      />
      <Select
        label="Interface density"
        options={["Compact", "Comfortable", "Spacious"] as const}
        value={l.density}
        change={(density) => set({ density })}
      />
      <Toggle
        label="Distraction-free mode"
        value={l.hideToolbar && l.hideSidebar}
        change={(v) => set({ hideToolbar: v, hideSidebar: v })}
      />
      <Toggle
        label="Hide toolbar"
        value={l.hideToolbar}
        change={(hideToolbar) => set({ hideToolbar })}
      />
      <Toggle
        label="Hide tab strip or sidebar"
        value={l.hideSidebar}
        change={(hideSidebar) => set({ hideSidebar })}
      />
      <small>
        Press ⌘⇧F to reveal hidden controls. Settings and approval requests stay accessible.
      </small>
      <div className="look-orders">
        <Order
          label="Pinned toolbar buttons"
          all={toolbar}
          order={l.toolbar}
          change={(toolbar) => set({ toolbar })}
        />
        <Order
          label="Sidebar shortcuts"
          all={sections}
          order={l.sections}
          change={(sections) => set({ sections })}
        />
        <Order
          label="Sidebar sections"
          all={sidebarGroups}
          order={l.groups ?? [...sidebarGroups]}
          change={(groups) => set({ groups })}
        />
      </div>
    </details>
  );
}
