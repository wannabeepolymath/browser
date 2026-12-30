import {
  Activity,
  Bot,
  Code,
  Compass,
  Globe,
  Leaf,
  type LucideIcon,
  MessageSquare,
  Star,
} from "lucide-react";
import { createContext, useState } from "react";
import {
  type AgentAppearance,
  agentBadge,
  type Badge,
  colours,
  columns,
  icons,
} from "./agent-appearance";
import type { State } from "./contract";
import { type Mode, modes } from "./notify";
import { send } from "./ui";

export const AgentContext = createContext<AgentAppearance | undefined>(undefined);

export function panelAttributes(settings?: AgentAppearance) {
  return {
    "data-theme": settings?.theme === "browser" ? undefined : settings?.theme,
    "data-agent-density": settings?.density,
  };
}

const graphics = { Bot, Code, Compass, Globe, Leaf, Star };
export function AgentGlyph({
  badge,
  fallback = Activity,
}: {
  badge: Badge;
  fallback?: LucideIcon;
}) {
  const Graphic = badge.icon === "Default" ? fallback : graphics[badge.icon];
  return <Graphic size={16} aria-hidden="true" data-agent-colour={badge.colour} />;
}

const themes = { browser: "Match browser", light: "Light", dark: "Dark" };
const densities = { normal: "Standard", compact: "Compact", roomy: "Roomy" };
const options = {
  border: "Outline the page while an agent is in control",
  previews: "Show page previews in the grid",
  minimal: "Simplify background activity indicators",
};

export function AgentControls({ state }: { state: State }) {
  const settings = state.prefs.agentAppearance ?? {};
  const [selected, select] = useState("chat");
  const choices = state.agentChoices ?? [];
  const id = choices.some((a) => a.id === selected) ? selected : "chat";
  const badge = agentBadge(settings, id);
  function update(change: AgentAppearance) {
    send("display", { agentAppearance: change });
  }
  function changeBadge(value: Partial<Badge>) {
    const badges = { ...settings.badges, [id]: { ...badge, ...value } };
    if (badges[id]?.icon === "Default" && badges[id].colour === "Default") delete badges[id];
    update({ badges });
  }
  return (
    <fieldset className="mt-5">
      <legend className="font-semibold">Agents and chat</legend>
      {!state.private && (
        <>
          <label className="row">
            <span className="flex items-center gap-2">
              <AgentGlyph badge={badge} fallback={id === "chat" ? MessageSquare : Activity} />
              Agent
            </span>
            <select value={id} onChange={(e) => select(e.target.value)}>
              <option value="chat">Codex chat</option>
              {choices.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name || "Agent"} · {id.slice(0, 8)}
                </option>
              ))}
            </select>
          </label>
          <label className="row">
            Agent colour
            <select
              value={badge.colour}
              onChange={(e) => changeBadge({ colour: e.target.value as Badge["colour"] })}
            >
              {colours.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </label>
          <label className="row">
            Agent icon
            <select
              value={badge.icon}
              onChange={(e) => changeBadge({ icon: e.target.value as Badge["icon"] })}
            >
              {icons.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </label>
        </>
      )}
      <label className="row">
        Panel theme
        <select
          value={settings.theme ?? "browser"}
          onChange={(e) => update({ theme: e.target.value as keyof typeof themes })}
        >
          {Object.entries(themes).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label className="row">
        Panel spacing
        <select
          value={settings.density ?? "normal"}
          onChange={(e) => update({ density: e.target.value as keyof typeof densities })}
        >
          {Object.entries(densities).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {!state.private && (
        <>
          <label className="row">
            Maximum grid columns
            <select
              value={settings.columns ?? "Auto"}
              onChange={(e) => update({ columns: e.target.value as (typeof columns)[number] })}
            >
              {columns.map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </label>
          {Object.entries(options).map(([key, label]) => (
            <label className="row" key={key}>
              {label}
              <input
                type="checkbox"
                checked={settings[key as keyof typeof options] ?? key === "previews"}
                onChange={(e) => update({ [key]: e.target.checked })}
              />
            </label>
          ))}
          <label className="row">
            <span>
              Background alerts
              <small className="block">Quiet mode keeps requests in the Agents inbox.</small>
            </span>
            <select
              value={state.notifications}
              onChange={(e) => send("notifications", e.target.value as Mode)}
            >
              {Object.entries(modes).map(([value, label]) => (
                <option key={value} value={value}>
                  {value === "off" ? "Quiet · inbox only" : label}
                </option>
              ))}
            </select>
          </label>
          <label className="row">
            Play a sound with agent alerts
            <input
              type="checkbox"
              checked={settings.sound ?? false}
              disabled={state.notifications === "off"}
              onChange={(e) => update({ sound: e.target.checked })}
            />
          </label>
        </>
      )}
    </fieldset>
  );
}
