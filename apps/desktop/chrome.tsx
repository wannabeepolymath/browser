import {
  Activity,
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Bookmark,
  BookOpen,
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  CircleStop,
  Clock3,
  Command as Cmd,
  Columns2,
  Copy,
  Download,
  Ellipsis,
  FileCode,
  FolderPlus,
  KeyRound,
  LoaderCircle,
  LockKeyhole,
  type LucideIcon,
  MessageSquare,
  Minus,
  Moon,
  MousePointer2,
  PanelLeft,
  PanelRight,
  PanelsTopLeft,
  PanelTop,
  PictureInPicture2,
  Pin,
  Plus,
  Printer,
  RotateCw,
  Search,
  Settings2,
  ShieldCheck,
  ShieldMinus,
  ShieldOff,
  SquareTerminal,
  Star,
  TriangleAlert,
  Undo2,
  Volume2,
  VolumeX,
  Waves,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { type DragEvent, Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import {
  agentMark,
  type SidebarTask,
  taskSummary,
  type WatchFrame,
  watchLabel,
} from "./agent-model";
import { ProjectPicker } from "./agents";
import { ChatDock } from "./chat";
import { type Command, captures, commands, type Prompt, type Signal, type State } from "./contract";
import { Library, passwordErrors, useHistory } from "./library";
import type { LoginChoice, LoginOffer } from "./login";
import {
  blockingStatus,
  canPair,
  colours,
  divider,
  findCount,
  home,
  internal,
  moveDestination,
  olderTabsLabel,
  paletteHint,
  paneMin,
  peekBar,
  peekInset,
  type Space,
  splitLeft,
  type Tab,
  tabList,
  tabTitle,
  web,
} from "./model";
import {
  AddressDisplay,
  AddressSecurity,
  Icon,
  run,
  SiteIcon,
  send,
  useArming,
  WatchContext,
} from "./ui";

const pageIcons = {
  [home]: Waves,
  "browzer://agents/": Activity,
  "browzer://bookmarks/": Bookmark,
  "browzer://history/": Clock3,
  "browzer://downloads/": Download,
  "browzer://settings/": Settings2,
};

function TabIcon({ url }: { url: string }) {
  if (!internal(url)) return <SiteIcon url={url} />;
  const Graphic = pageIcons[url];
  return <Graphic size={16} />;
}

function AgentIcon({ status, site }: { status: string | undefined; site?: string }) {
  const mark = agentMark(status);
  return (
    <span className="agent-icon" aria-hidden="true">
      {site ? <SiteIcon url={`https://${site}`} /> : <Activity size={16} />}
      {mark && (
        <span data-mark={mark} data-status={status}>
          {mark === "cursor" && <MousePointer2 size={10} fill="currentColor" />}
          {mark === "check" && <Check size={10} />}
        </span>
      )}
    </span>
  );
}
function Strip({
  space,
  split,
  collapsed,
  list,
  undo,
  activity,
}: {
  space: Space;
  split: State["split"];
  list: ReturnType<typeof tabList>;
  undo: State["undoClear"];
  collapsed: boolean;
  activity: string | undefined;
}) {
  function drop(e: DragEvent, id: string) {
    e.preventDefault();
    send("move", e.dataTransfer.getData("application/browzer-tab"), id);
  }
  const { ordered, stale } = list;
  const nav = useRef<HTMLElement>(null);
  const order = ordered.map((t) => t.id).join(",");
  useLayoutEffect(() => {
    const strip = nav.current;
    if (!strip || !order) return;
    const selected = strip.querySelector(`[data-tab="${space.active}"]`);
    const reveal = () => selected?.scrollIntoView({ block: "nearest", inline: "nearest" });
    const column = strip.closest(".sidebar-list");
    if (column) {
      const observer = new ResizeObserver(reveal);
      observer.observe(column);
      reveal();
      return () => observer.disconnect();
    }
    const fit = () => {
      // Reserve an integral number of slots, including the divider when present.
      strip.style.setProperty("--slots", String(Math.max(1, Math.floor(strip.clientWidth / 150))));
      reveal();
    };
    const observer = new ResizeObserver(fit);
    fit();
    observer.observe(strip);
    return () => observer.disconnect();
  }, [order, space.active]);
  function rows(items: Tab[], dimmed = false) {
    return items.map((t) => {
      const title = tabTitle(t);
      const label = t.asleep ? `${title} · Asleep` : title;
      return (
        <fieldset
          data-stale={dimmed}
          data-asleep={t.asleep}
          className="tab"
          aria-label={title}
          data-tab={t.id}
          data-pinned={t.pinned}
          key={t.id}
          data-active={t.id === space.active}
          draggable
          onDragStart={(e) => e.dataTransfer.setData("application/browzer-tab", t.id)}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => drop(e, t.id)}
          onContextMenu={(e) => {
            e.preventDefault();
            send("tabsMenu", t.id);
          }}
        >
          <button
            type="button"
            title={label}
            aria-label={label}
            aria-current={t.id === space.active ? "page" : undefined}
            className="tab-select flex items-center gap-2 flex-1 min-w-0"
            onClick={() => send("select", t.id)}
            onKeyDown={(e) => {
              if (e.key === "Delete") send("close", t.id);
              if (e.altKey && ["ArrowUp", "ArrowLeft", "ArrowDown", "ArrowRight"].includes(e.key)) {
                e.preventDefault();
                const other =
                  ordered[ordered.indexOf(t) + (["ArrowUp", "ArrowLeft"].includes(e.key) ? -1 : 1)];
                if (other) send("move", t.id, other.id);
              }
            }}
          >
            {t.crashed || t.error ? (
              <TriangleAlert size={15} />
            ) : t.loading ? (
              <LoaderCircle className="animate-spin" size={15} />
            ) : t.url === "browzer://agents/" && activity ? (
              <AgentIcon status={activity} />
            ) : t.icon ? (
              <img alt="" src={t.icon} width="16" height="16" />
            ) : (
              <TabIcon url={t.url} />
            )}
            {!collapsed && <span className="truncate">{title}</span>}
            {split?.ids.includes(t.id) && <Columns2 size={13} aria-label="Split view" />}
            {t.asleep && <Moon size={12} />}
            {t.pinned && <Pin size={12} aria-label="Pinned" />}
            {(t.audio || t.muted) &&
              (t.muted ? (
                <VolumeX size={13} aria-label="Muted" />
              ) : (
                <Volume2 size={13} aria-label="Playing audio" />
              ))}
          </button>
          {!collapsed && !t.pinned && (
            <button
              type="button"
              className="close"
              title="Close tab"
              aria-label={`Close ${title}`}
              onClick={() => send("close", t.id)}
            >
              <X size={13} />
            </button>
          )}
        </fieldset>
      );
    });
  }
  const ids = stale.map((t) => t.id);
  const count = undo?.count;
  const closed = `Closed ${count} ${count === 1 ? "tab" : "tabs"}`;
  return (
    <nav ref={nav} aria-label="Tabs" className="tabs">
      {rows(ordered.slice(0, ordered.length - stale.length))}
      {(undo || stale.length > 0) && (
        <div className="tidy">
          {undo ? (
            <>
              {!collapsed && <span role="status">{closed} ·</span>}
              <button type="button" title={closed} onClick={() => send("undoClear", undo.id)}>
                {collapsed ? <Undo2 size={15} aria-label="Undo" /> : "Undo"}
              </button>
            </>
          ) : (
            <>
              <span>{collapsed ? "12h+" : "Idle for 12h+"}</span>
              <button
                type="button"
                title={`${olderTabsLabel(ids.length)} not selected in 12 hours`}
                aria-label={olderTabsLabel(ids.length)}
                onClick={() => send("clearStale", space.id, ids)}
              >
                {collapsed ? (
                  <>
                    <X size={12} />
                    {ids.length}
                  </>
                ) : (
                  olderTabsLabel(ids.length)
                )}
              </button>
            </>
          )}
        </div>
      )}
      {rows(stale, true)}
    </nav>
  );
}
function Workspaces({
  s,
  space,
  compact = false,
  manage,
}: {
  s: State;
  space: Space;
  compact?: boolean;
  manage: () => void;
}) {
  return (
    <label className="workspaces flex items-center gap-2" title={space.name}>
      <span className="dot" />
      {!compact && (
        <>
          <span className="truncate">{space.name}</span>
          <ChevronDown className="ml-auto" size={13} />
        </>
      )}
      <select
        aria-label="Workspace"
        value={space.id}
        onChange={(e) => {
          if (e.target.value === "new") run("workspace");
          else if (e.target.value === "manage") manage();
          else send("space", e.target.value);
        }}
      >
        {s.spaces.map((w) => (
          <option key={w.id} value={w.id}>
            {w.name}
          </option>
        ))}
        <option value="new">New workspace…</option>
        <option value="manage">Manage workspaces…</option>
      </select>
    </label>
  );
}
function focusButton(button: HTMLButtonElement | null) {
  button?.focus();
}
function ManageSpaces({ s, close }: { s: State; close: () => void }) {
  const [choice, choose] = useState<{
    id: string;
    action: "Rename" | "Change colour" | "Delete";
  }>();
  const space = s.spaces.find((w) => w.id === choice?.id);
  const destination = space && moveDestination(s, space.id);
  if (space && choice) {
    if (choice.action !== "Delete")
      return (
        <SpaceForm
          privateMode={s.private}
          space={space}
          pickColour={choice.action === "Change colour"}
          close={close}
        />
      );
    if (destination)
      return (
        <div className="tray">
          <div className="min-w-0" id="delete-space">
            <strong className="block truncate" title={space.name}>
              Delete “{space.name}”?
            </strong>
            <p className="truncate" title={destination.name}>
              {space.separateLogins || destination.separateLogins
                ? `Tabs will reload in “${destination.name}” using its logins.`
                : `All tabs will move to “${destination.name}”.`}
            </p>
            {space.separateLogins && <p>This workspace’s cookies and site data will be deleted.</p>}
          </div>
          <button
            type="button"
            ref={focusButton}
            className="secondary ml-auto"
            aria-describedby="delete-space"
            onClick={close}
          >
            Cancel
          </button>
          <button
            type="button"
            className="primary"
            aria-describedby="delete-space"
            onClick={() => {
              send("deleteSpace", space.id);
              close();
            }}
          >
            Delete
          </button>
        </div>
      );
  }
  return (
    <section className="tray" aria-label="Manage workspaces">
      <div className="max-h-44 min-w-0 max-w-xl flex-1 overflow-auto">
        {s.spaces.map((w) => (
          <div className="flex items-center gap-2 py-1" key={w.id}>
            <span className="dot" data-colour={w.colour} />
            <strong className="truncate" title={w.name}>
              {w.name}
            </strong>
            {w.separateLogins && <span className="subtle shrink-0">Separate logins</span>}
            {w.id === s.current && <Check size={14} aria-label="Current workspace" />}
            <div className="ml-auto flex gap-2 whitespace-nowrap">
              {(["Rename", "Change colour", "Delete"] as const).map((action) => {
                const last = action === "Delete" && s.spaces.length === 1;
                return (
                  <button
                    key={action}
                    type="button"
                    ref={w.id === s.current && action === "Rename" ? focusButton : undefined}
                    className="secondary"
                    aria-label={`${action} ${w.name}`}
                    disabled={last}
                    aria-description={last ? "Keep at least one workspace." : undefined}
                    onClick={() => choose({ id: w.id, action })}
                  >
                    {action}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      <Icon label="Cancel" icon={X} click={close} />
    </section>
  );
}
function SpaceForm({
  privateMode,
  close,
  space,
  pickColour,
}: {
  close: () => void;
  space?: Space;
  privateMode: boolean;
  pickColour?: boolean;
}) {
  const [name, setName] = useState(space?.name ?? "");
  const [separate, setSeparate] = useState(space?.separateLogins ?? false);
  const [colour, setColour] = useState<Space["colour"]>(space?.colour ?? "Blue");
  const field = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLSelectElement>(null);
  useLayoutEffect(() => {
    if (pickColour) picker.current?.focus();
    else field.current?.select();
  }, [pickColour]);
  return (
    <form
      className="tray flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim()) {
          if (space) send("editSpace", space.id, name, colour);
          else send("create", name, colour, separate);
          close();
        }
      }}
    >
      <div className="flex w-full items-center gap-2">
        <input
          className="field min-w-0 flex-1"
          ref={field}
          maxLength={40}
          required
          aria-label="Workspace name"
          placeholder="Workspace name"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <span className="dot" data-colour={colour} />
        <select
          ref={picker}
          value={colour}
          aria-label="Workspace colour"
          onChange={(e) => setColour(e.target.value as Space["colour"])}
        >
          {colours.map((c) => (
            <option key={c}>{c}</option>
          ))}
        </select>
        <button className="primary" type="submit" disabled={!name.trim()}>
          {space ? "Save" : "Create"}
        </button>
        <Icon label="Cancel" icon={X} click={close} />
      </div>
      {!privateMode && (
        <div className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-1">
          {space ? (
            <span>{separate ? "Separate logins" : "Shared logins"}</span>
          ) : (
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={separate}
                onChange={(e) => setSeparate(e.target.checked)}
              />
              Separate logins
            </label>
          )}
          {separate && <span className="subtle">Browzer won’t save or fill passwords here.</span>}
        </div>
      )}
    </form>
  );
}
function LoginTray({ offer }: { offer: LoginOffer }) {
  const { armed, guard } = useArming();
  const [error, report] = useState("");
  const [busy, wait] = useState(false);
  const disabled = !armed || busy;
  const save = offer.op === "save";
  async function answer(choice: LoginChoice) {
    wait(true);
    const result = await window.browzer.answerLogin(offer.id, choice);
    if ("error" in result) {
      if (result.error === "auth_required" || result.error === "auth_unavailable")
        report(passwordErrors[result.error]);
      else if (result.error === "conflict")
        report(
          save
            ? "This account was just saved with a different password. Nothing was changed."
            : "This login changed. Sign in again to update it.",
        );
      else report("Browzer couldn’t save this change.");
      wait(false);
    }
  }
  return (
    <div className="tray login-row" role="alert" {...guard}>
      <span className="flex-1">
        {error || (
          <>
            {save ? "Save password for " : "Update the saved password for "}
            <bdi>{offer.username}</bdi> on <strong>{new URL(offer.origin).host}?</strong>
          </>
        )}
      </span>
      {!error && (
        <>
          <button disabled={disabled} type="button" onClick={() => answer("never")}>
            Never for this site
          </button>
          <button
            disabled={disabled}
            className="primary"
            type="button"
            onClick={() => answer(offer.op)}
          >
            {save ? "Save" : "Update"}
          </button>
        </>
      )}
      <Icon disabled={disabled} label="Dismiss" icon={X} click={() => answer("dismiss")} />
    </div>
  );
}
function StrongPassword({ token }: { token: string }) {
  const [value, show] = useState<string>();
  return (
    <>
      <span className="flex-1 font-mono">{value ?? "••••••••••••"}</span>
      <button
        type="button"
        onClick={async () => show(value ? undefined : await window.browzer.revealStrong(token))}
      >
        {value ? "Hide" : "Reveal"}
      </button>
      <button type="button" className="primary" onClick={() => send("fill", token)}>
        Use a strong password
      </button>
    </>
  );
}
function FillTray({ row }: { row: NonNullable<State["fill"]> }) {
  useEffect(() => {
    function outside(event: PointerEvent) {
      if (
        event.target instanceof Element &&
        !event.target.closest(
          '.fill-row, [aria-label="Fill password"], .tab:not([data-active="true"])',
        )
      )
        send("fill", "dismiss");
    }
    window.addEventListener("pointerdown", outside, true);
    return () => window.removeEventListener("pointerdown", outside, true);
  }, []);
  return (
    <section className="tray login-row fill-row" aria-label="Saved logins">
      {Array.isArray(row) ? (
        <>
          <span className="subtle shrink-0">
            {row[0]?.otp ? "Fill one-time code for" : "Fill password for"}
          </span>
          <div className="flex flex-1 gap-1 overflow-x-auto">
            {row.map(({ id, username }) => (
              <button type="button" className="secondary" key={id} onClick={() => send("fill", id)}>
                <bdi>{username || "Saved login"}</bdi>
              </button>
            ))}
          </div>
        </>
      ) : typeof row === "object" ? (
        <StrongPassword key={row.generate} token={row.generate} />
      ) : (
        <span className="flex-1" role="status">
          {row === "none"
            ? "Browzer can't fill this sign-in form."
            : row === "stale"
              ? "This page changed. Try again."
              : "Browzer can’t access saved passwords right now."}
        </span>
      )}
      <Icon label="Dismiss" icon={X} click={() => send("fill", "dismiss")} />
    </section>
  );
}
function PromptTray({ prompt }: { prompt: Prompt }) {
  const { armed, guard } = useArming();
  return (
    <div className="tray permission" role="alert" {...guard}>
      <span className="flex-1 break-all">
        {prompt.external
          ? `Open ${prompt.external} in another app?`
          : `Allow ${prompt.origin} to use ${prompt.rights.join(" and ")}? This choice will be saved.`}
      </span>
      <button disabled={!armed} type="button" onClick={() => send("answer", prompt.id, "block")}>
        {prompt.external ? "Cancel" : "Block"}
      </button>
      <button
        disabled={!armed}
        type="button"
        className="primary"
        onClick={() => send("answer", prompt.id, "allow")}
      >
        {prompt.external ? "Open" : "Allow"}
      </button>
      <Icon
        disabled={!armed}
        label="Dismiss"
        icon={X}
        click={() => send("answer", prompt.id, "dismiss")}
      />
    </div>
  );
}
type Suggestion = { key?: string; label: string; detail: string; go: () => void } & (
  | {
      group: "Tabs" | "Bookmarks" | "History" | "Recently Closed";
      url: string;
      icon?: string | undefined;
    }
  | { group: "Commands"; command: Command | "pair" }
);
const hints: Partial<Record<Command | "pair", [LucideIcon, string?]>> = {
  pair: [Columns2],
  split: [Columns2, "⌥⌘S"],
  otherPane: [Columns2, "⌥⌘P"],
  new: [Plus, "⌘T"],
  window: [PanelTop, "⌘N"],
  private: [LockKeyhole, "⇧⌘N"],
  reopen: [Undo2, "⇧⌘T"],
  close: [X, "⌘W"],
  back: [ArrowLeft, "⌘["],
  forward: [ArrowRight, "⌘]"],
  reader: [BookOpen, "⇧⌘R"],
  pictureInPicture: [PictureInPicture2, "⇧⌘P"],
  reload: [RotateCw, "⌘R"],
  stop: [CircleStop],
  address: [Search, "⌘L"],
  find: [Search, "⌘F"],
  findNext: [ChevronDown, "⌘G"],
  findPrevious: [ChevronUp, "⇧⌘G"],
  zoomIn: [ZoomIn, "⌘+"],
  zoomOut: [ZoomOut, "⌘−"],
  zoomReset: [Minus, "⌘0"],
  print: [Printer, "⌘P"],
  screenshot: [Camera, "⇧⌘E"],
  fullScreenshot: [Camera, "⌥⇧⌘E"],
  copyScreenshot: [Copy],
  savePDF: [FileCode, "⌥⇧⌘P"],
  tools: [SquareTerminal, "⌥⌘I"],
  source: [FileCode, "⌥⌘U"],
  bookmark: [Star, "⌘D"],
  bookmarks: [Bookmark, "⌥⌘B"],
  history: [Clock3, "⌘Y"],
  downloads: [Download, "⇧⌘J"],
  settings: [Settings2, "⌘,"],
  checkUpdates: [Download],
  agents: [Activity],
  stopAgents: [CircleStop, "⌥⇧⌘."],
  chat: [MessageSquare],
  sidebar: [PanelLeft, "⌘S"],
  next: [ArrowRight, "⌥⌘→"],
  previous: [ArrowLeft, "⌥⌘←"],
  bar: [Bookmark, "⇧⌘B"],
  workspace: [PanelsTopLeft],
  duplicate: [Copy],
  pin: [Pin],
  mute: [VolumeX],
};

function SuggestionRow({ item, palette }: { item: Suggestion; palette: boolean }) {
  if (item.group === "Commands") {
    const [Graphic, shortcut] = hints[item.command] ?? [Cmd];
    return (
      <>
        <Graphic size={16} />
        <span className="truncate">{item.label}</span>
        {shortcut && <kbd>{shortcut}</kbd>}
      </>
    );
  }
  const host = URL.parse(item.url)?.host;
  return (
    <>
      {item.icon ? (
        <img alt="" src={item.icon} width="16" height="16" />
      ) : (
        <TabIcon url={item.url} />
      )}
      <span className="truncate">{item.label}</span>
      {!internal(item.url) && host && <small className="subtle truncate">{host}</small>}
      {(item.group === "Tabs" || !palette) && (
        <small className="subtle truncate ml-auto">{item.detail}</small>
      )}
    </>
  );
}

const titles: Partial<Record<Command, string>> = {
  pictureInPicture: "Picture in Picture",
  screenshot: "Screenshot visible page",
  fullScreenshot: "Screenshot full page",
  copyScreenshot: "Copy visible screenshot",
  savePDF: "Save page as PDF…",
  split: "Close split view",
  otherPane: "Focus other pane",
  new: "New tab",
  checkUpdates: "Check for updates…",
  stopAgents: "Stop all agents",
  private: "New private window",
  window: "New window",
  workspace: "New workspace",
  reopen: "Reopen closed tab",
  bar: "Toggle bookmarks bar",
  sidebar: "Toggle sidebar",
  chat: "Toggle agent chat",
  tools: "Developer tools",
  source: "View page source",
  bookmark: "Bookmark this page",
  pin: "Pin or unpin tab",
  mute: "Mute or unmute tab",
  close: "Close tab",
  duplicate: "Duplicate tab",
};
function AgentGroups({
  groups,
  selected,
  watch,
}: {
  groups: SidebarTask[];
  selected: string;
  watch: (tabId: string) => void;
}) {
  const nav = useRef<HTMLElement>(null);
  const order = groups.flatMap((g) => g.tabs.map((tab) => tab.id)).join(",");
  useLayoutEffect(() => {
    const list = nav.current;
    if (!list || !selected || !order) return;
    const row = list.querySelector('[aria-current="page"]');
    const reveal = () => row?.scrollIntoView({ block: "nearest" });
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    reveal();
    return () => observer.disconnect();
  }, [selected, order]);
  return (
    <nav ref={nav} aria-label="Agent tasks" className="agent-groups">
      {groups.map(({ id, name, status, tabs, sharedLabel }) => (
        <section key={id} data-agent-task={id} aria-label={name}>
          <div className="group-title">
            <AgentIcon status={tabs.length ? undefined : status} />
            <bdi title={name} className="truncate">
              {name}
            </bdi>
            {!tabs.length && (
              <span className="task-status" data-status={status}>
                {status}
              </span>
            )}
          </div>
          {sharedLabel && <bdi className="block px-2 text-xs">{sharedLabel}</bdi>}
          {tabs.map((tab) => {
            const state = tab.driving
              ? "You’re driving"
              : status === "You’re driving"
                ? undefined
                : status;
            return (
              <button
                key={tab.id}
                type="button"
                data-watch={tab.id}
                aria-label={`Watch ${tab.label} · ${name}`}
                aria-description={state}
                aria-current={selected === tab.id ? "page" : undefined}
                title={`${name} · ${tab.label}${state ? ` · ${state}` : ""}`}
                onClick={() => watch(tab.id)}
              >
                <AgentIcon status={state} site={tab.label} />
                <bdi className="truncate">{tab.label}</bdi>
                {state && (
                  <span className="task-status" data-status={state}>
                    {state}
                  </span>
                )}
              </button>
            );
          })}
        </section>
      ))}
    </nav>
  );
}

function Divider({ width, left }: { width: number; left: number }) {
  const drag = useRef(0);
  const available = width - divider;
  const resize = (x: number) => send("divider", splitLeft(width, x / available) / available);
  return (
    <div className="divider" style={{ width: divider }}>
      <hr
        aria-label="Resize split view"
        aria-orientation="vertical"
        aria-valuemin={paneMin}
        aria-valuemax={available - paneMin}
        aria-valuenow={left}
        tabIndex={0}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          drag.current = e.clientX - left;
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) resize(e.clientX - drag.current);
        }}
        onDoubleClick={() => send("divider", 0.5)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            resize(left + (e.key === "ArrowLeft" ? -16 : 16));
          }
        }}
      />
      <Icon label="Close split view" icon={X} click={() => run("split")} />
    </div>
  );
}

function Peek({ state, page, width }: { state: State; page: Tab; width: number }) {
  const finish = (how: "tab" | "split" | "close") => () => send("peek", page.id, how);
  return (
    <div className="absolute inset-0" role="dialog" aria-label="Link preview">
      <button
        type="button"
        className="absolute inset-0 bg-black/35!"
        aria-label="Dismiss preview"
        onClick={finish("close")}
      />
      <section
        className="absolute flex flex-col overflow-hidden rounded-xl bg-(--paper) shadow-xl"
        style={{ inset: peekInset(width) }}
      >
        <div className="tray border-b border-(--edge)" style={{ height: peekBar }}>
          <AddressSecurity tab={page} />
          <bdi className="min-w-0 flex-1 truncate" title={page.url}>
            {new URL(page.url).host}
          </bdi>
          {width < 440 ? (
            <Icon label="Open in New Tab" icon={ArrowUpRight} click={finish("tab")} />
          ) : (
            <button type="button" className="secondary text-nowrap" onClick={finish("tab")}>
              Open in New Tab
            </button>
          )}
          {!!splitLeft(width, 0.5) && (
            <button type="button" className="secondary" onClick={finish("split")}>
              Open in Split View
            </button>
          )}
          <Icon label="Close preview" icon={X} click={finish("close")} />
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          <Library state={state} tab={page} />
        </div>
      </section>
    </div>
  );
}

function Browser() {
  const [selected, setSelected] = useState("");
  const [frame, setFrame] = useState<WatchFrame | null>(null);
  const [expanded, expand] = useState(false);
  // ponytail: dock visibility and width live only for this window's renderer session.
  const [chat, setChat] = useState(false);
  const [dockWidth, resizeDock] = useState(384);
  const [watchPanel, showPanel] = useState(true);
  const panel = watchPanel && !chat;
  function setPanel(open: boolean) {
    if (open) setChat(false);
    showPanel(open);
  }
  const [narrow, setNarrow] = useState(() => matchMedia("(max-width: 1050px)").matches);
  useEffect(() => {
    const query = matchMedia("(max-width: 1050px)");
    const resize = () => setNarrow(query.matches);
    query.addEventListener("change", resize);
    return () => query.removeEventListener("change", resize);
  }, []);
  function select(id: string, full = false) {
    setSelected(id);
    expand(full);
    if (full) setPanel(true);
  }
  const [, expire] = useState(0);
  const [s, set] = useState<State>();
  const [backdrop, setBackdrop] = useState("");
  const [mode, modeSet] = useState<Signal | "manage" | "project">();
  const [still, setStill] = useState<{ id: string; url: string; src: string } | null>(null);
  const palette = mode === "palette";
  const shield = useRef<HTMLElement>(null);
  const shieldCapture = useRef(false);
  const overlay = palette || !!still;
  const [value, write] = useState("");
  const [needle, find] = useState("");
  const [index, highlight] = useState(-1);
  const address = useRef<HTMLInputElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const content = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(0);
  const [message, setMessage] = useState<{ id: string; text: string }>();
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(undefined), 3500);
    return () => clearTimeout(timer);
  }, [message]);
  const space = s?.spaces.find((w) => w.id === s.current);
  const tab = space?.tabs.find((t) => t.id === space.active);
  const front = s?.peek ?? tab;
  const target = mode === "find" && !front?.loading ? front?.id : undefined;
  useEffect(() => {
    if (target) send("find", needle, "start");
  }, [target, needle]);
  const q = value.trim().toLowerCase();
  const editing = mode === "address" || mode === "palette";
  const history = useHistory(q, editing && !!q, s?.historyRevision);
  useEffect(
    () =>
      window.browzer.subscribe((next, signal) => {
        const w = next.spaces.find((w) => w.id === next.current);
        const active = w?.tabs.find((t) => t.id === w.active);
        const frame = next.paletteStill;
        if (frame && active) {
          setStill((current) => current && { ...current, src: frame });
          return;
        }
        if (next.backdrop || !next.peek) setBackdrop(next.backdrop ?? "");
        set(next);
        if (next.message && active) setMessage({ id: active.id, text: next.message });
        if (signal === "chat") {
          setChat((open) => !open);
          return;
        }
        if (signal) {
          // The shield borrows the palette's native page capture without opening its editor.
          const forShield = signal === "palette" && shieldCapture.current;
          shieldCapture.current = false;
          if (forShield && !shield.current?.matches(":popover-open")) return;
          if (!forShield) shield.current?.hidePopover();
          const url = active?.url;
          setStill(
            signal === "palette" && active ? { id: active.id, url: active.url, src: "" } : null,
          );
          if (forShield) return;
          modeSet(signal);
          write(signal === "address" && url !== home ? (url ?? "") : "");
          highlight(signal === "palette" ? 0 : -1);
          if (signal === "palette") return;
          requestAnimationFrame(() => {
            const input =
              signal === "find" ? field.current : signal === "workspace" ? null : address.current;
            input?.focus();
            input?.select();
          });
        }
      }),
    [],
  );
  const now = Date.now();
  const groups = s?.agents.groups?.filter((g) => !g.expires || g.expires > now) ?? [];
  const list = space && tabList(space, now);
  const undo = s?.undoClear && s.undoClear.expires > now ? s.undoClear : null;
  const nextExpiry = Math.min(
    list?.expires ?? Infinity,
    undo?.expires ?? Infinity,
    ...groups.map((g) => g.expires ?? Infinity),
  );
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = setTimeout(
      () => expire((n) => n + 1),
      Math.min(2_147_483_647, Math.max(1, nextExpiry - Date.now())),
    );
    return () => clearTimeout(timer);
  }, [nextExpiry]);
  useEffect(() => {
    if (tab?.url !== "browzer://agents/") {
      setSelected("");
      expand(false);
    }
  }, [tab?.url]);
  const watched =
    tab?.url === "browzer://agents/" && selected && s?.agents.centre
      ? groups.flatMap((g) => g.tabs).find((t) => t.id === selected)
      : null;
  const label = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const node = label.current;
    if (!frame || !node || mode === "address") {
      setClipped(!!frame);
      return;
    }
    const measure = () => setClipped(node.scrollWidth > node.clientWidth);
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, [frame, mode]);
  const stage =
    expanded &&
    s?.agents.status === "connected" &&
    !!s.agents.centre?.cards.some((c) => c.tabs.includes(selected));
  function agents() {
    if (stage) select("");
    run("agents");
  }
  const ready = Boolean(s);
  useLayoutEffect(() => {
    // Removing an open popover (tab switch or navigation) doesn't fire beforetoggle.
    if (still && !palette && !shield.current?.matches(":popover-open")) setStill(null);
  });
  useLayoutEffect(() => {
    if (!ready) return;
    // The palette mounts its own editor. Focusing before this commit can reopen the address bar.
    if (palette) address.current?.focus();
    const node = content.current;
    if (!node) return;
    const measure = () => {
      const { x, y, right } = node.getBoundingClientRect();
      setWidth(Math.round(right) - Math.round(x));
      // The native web view sits above the shell. A zero top inset hides it.
      send("bounds", Math.round(x), overlay ? 0 : Math.round(y), Math.round(innerWidth - right));
    };
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(node);
    return () => observer.disconnect();
  }, [ready, palette, overlay]);
  function dismiss() {
    if (mode === "find") send("find", "", "stop");
    if (mode === "workspace" || mode === "manage")
      document.querySelector<HTMLSelectElement>(".workspaces select")?.focus();
    setStill(null);
    modeSet(undefined);
    write("");
    highlight(-1);
    address.current?.blur();
  }
  useEffect(() => {
    function onEscape(e: KeyboardEvent) {
      if (e.key === "Escape") {
        if (shield.current?.matches(":popover-open")) return;
        if (mode === "workspace" || mode === "manage") return dismiss();
        if (s?.fill) {
          send("fill", "dismiss");
          return;
        }
        if (!mode && stage && panel) {
          e.stopPropagation();
          setPanel(false);
          return;
        }
        if (s?.peek && !palette) {
          dismiss();
          return send("peek", s.peek.id, "close");
        }
        if (!mode) run("stop");
        dismiss();
        if (palette) requestAnimationFrame(() => send("focusPage"));
        else send("focusPage");
      }
    }
    const intercept = !mode && stage && panel;
    window.addEventListener("keydown", onEscape, intercept);
    return () => window.removeEventListener("keydown", onEscape, intercept);
  });
  if (!s || !space || !tab || !front || !list) return null;
  const { visible, status, unread = 0 } = s.agents;
  const {
    waiting,
    activity,
    summary: counts,
  } = taskSummary(groups, s.agents.waiting, s.agents.running);
  const summary =
    status === "external"
      ? "Outside your control"
      : status === "disconnected"
        ? "Disconnected"
        : status === "starting"
          ? "Connecting…"
          : counts;
  const agentLabel = `Agents, ${summary}${unread ? `, ${unread} unread` : ""}`;
  const horizontal = s.prefs.layout === "horizontal";
  // Watching temporarily borrows the sidebar space without changing the saved layout.
  const compactPanel = ((stage && panel) || chat) && narrow;
  const compact = !horizontal && (s.collapsed || compactPanel);
  const secure = front.url.startsWith("https:") && !front.error && !front.crashed;
  const host =
    web(front.url) && !front.error && !front.crashed && s.blocking.available
      ? new URL(front.url).hostname
      : "";
  const enabled = s.prefs.blocking;
  const { exempt } = s.blocking;
  const Shield = !enabled ? ShieldOff : exempt ? ShieldMinus : ShieldCheck;
  const statusText = blockingStatus(enabled, s.blocking);
  const saved = s.bookmarks.some((b) => b.url === front.url);
  const bar = s.prefs.bar ? s.bookmarks.filter((b) => !b.folder) : [];
  const prompt = s.prompt;
  const pair = s.split?.ids.includes(tab.id) ? s.split : undefined;
  const left = pair ? splitLeft(width, pair.ratio) : 0;
  const suggestions: Suggestion[] = [];
  if (editing && (q || mode === "palette")) {
    const matches = (text: string) => text.toLowerCase().includes(q);
    const seen = new Set<string>();
    for (const w of s.spaces)
      for (const t of w.tabs)
        if (t.id !== tab.id && matches(`${tabTitle(t)} ${t.url}`)) {
          suggestions.push({
            group: "Tabs",
            url: t.url,
            icon: t.icon,
            key: t.id,
            label: tabTitle(t),
            detail: palette ? w.name : `Tab · ${w.name}`,
            go: () => send("select", t.id),
          });
          seen.add(t.url);
        }
    if (mode === "palette")
      for (const row of s.recent)
        if (matches(`Recently Closed ${row.title} ${row.url}`))
          suggestions.push({
            group: "Recently Closed",
            key: row.id,
            label: row.title || row.url,
            url: row.url,
            detail: "",
            go: () => send("reopen", row.id),
          });
    for (const b of s.bookmarks)
      if (!seen.has(b.url) && matches(`${b.title} ${b.url}`)) {
        seen.add(b.url);
        suggestions.push({
          group: "Bookmarks",
          url: b.url,
          key: b.url,
          label: b.title,
          detail: "Bookmark",
          go: () => send("navigate", b.url),
        });
      }
    if (q)
      for (const row of history)
        if (!seen.has(row.url)) {
          seen.add(row.url);
          suggestions.push({
            group: "History",
            url: row.url,
            label: row.title,
            detail: row.url,
            go: () => send("navigate", row.url),
          });
        }
    if (mode === "palette") {
      if (!pair && canPair(tab))
        for (const t of space.tabs) {
          const label = `Open in split view · ${tabTitle(t)}`;
          if (t !== tab && canPair(t) && matches(label))
            suggestions.push({
              group: "Commands",
              command: "pair",
              key: `pair-${t.id}`,
              label,
              detail: "",
              go: () => send("pair", t.id),
            });
        }
      const options = commands
        .filter((c) => c !== "reader" || s.reader)
        .filter(
          (c) => c !== "pictureInPicture" || (web(tab.url) && !s.peek && s.reader !== "active"),
        )
        .filter((c) => !!pair || (c !== "split" && c !== "otherPane"))
        .filter((c) => !["clear", "menu", "palette", "directory"].includes(c))
        .filter((c) => visible || (c !== "agents" && c !== "stopAgents"))
        .map((c) => ({
          label: titles[c] ?? c.replace(/([A-Z])/g, " $1").replace(/^./, (c) => c.toUpperCase()),
          group: "Commands" as const,
          command: c,
          detail: "",
          go: () => run(c),
        }))
        .filter((item) => matches(item.label));
      suggestions.push(...options);
    }
  }
  const limit = mode === "palette" ? suggestions.length : Math.min(7, suggestions.length);
  function choose(i: number) {
    const item = suggestions[i];
    if (item?.group === "Commands" && captures.some((c) => c === item.command)) {
      // The layout effect sends the restored native pane bounds before the command.
      flushSync(dismiss);
      send("focusPage");
      return item.go();
    }
    if (item) item.go();
    else if (value.trim()) send("navigate", value);
    dismiss();
  }
  const editor = (
    <input
      ref={address}
      type="text"
      aria-label="Address or search"
      aria-describedby={watched && !editing ? "watch-label" : undefined}
      autoComplete="off"
      spellCheck={false}
      maxLength={8192}
      placeholder={
        mode === "palette"
          ? "Search tabs, bookmarks, history and commands"
          : "Search or enter address"
      }
      value={editing ? value : tab.url === home ? "" : tab.url}
      onFocus={(e) => {
        if (!editing) {
          modeSet("address");
          write(e.target.value);
          e.target.select();
        }
      }}
      onBlur={() => {
        if (editing) dismiss();
      }}
      onChange={(e) => {
        write(e.target.value);
        if (palette) document.querySelector(".palette .results")?.scrollTo(0, 0);
        highlight(mode === "palette" ? 0 : -1);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") choose(index);
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const i = Math.max(-1, Math.min(limit - 1, index + (e.key === "ArrowDown" ? 1 : -1)));
          highlight(i);
          document.getElementById(`suggestion-${i}`)?.scrollIntoView({ block: "nearest" });
        }
      }}
    />
  );
  const results = (
    <div className="results">
      {suggestions.slice(0, limit).map((item, i) => (
        <Fragment key={item.key ?? `${item.group}-${item.label}-${item.detail}`}>
          {palette && suggestions[i - 1]?.group !== item.group && <h2>{item.group}</h2>}
          <button
            type="button"
            id={`suggestion-${i}`}
            data-active={i === index}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => choose(i)}
          >
            <SuggestionRow item={item} palette={palette} />
            {palette && i === index && (
              <small className="action-hint">{paletteHint(item.group)}</small>
            )}
          </button>
        </Fragment>
      ))}
      {palette && !limit && <p className="subtle p-3">Press Enter to search or open an address.</p>}
    </div>
  );
  const plus = <Icon label="New tab" icon={Plus} click={() => run("new")} />;
  const manage = () => modeSet("manage");
  const strip = (
    <Strip
      split={s.split}
      list={list}
      undo={undo}
      space={space}
      collapsed={compact}
      activity={horizontal || compact ? activity : undefined}
    />
  );
  return (
    <div
      className="shell"
      data-colour={space.colour}
      data-theme={s.prefs.theme}
      data-layout={s.prefs.layout}
      data-private={s.private}
      data-compact={compact}
    >
      {horizontal ? (
        <div className="horizontal drag">
          <Workspaces s={s} space={space} manage={manage} />
          {strip}
          {plus}
        </div>
      ) : (
        <aside>
          <div className="traffic drag" />
          <nav className="sections" aria-label="Browser sections">
            <Icon
              label="Toggle sidebar"
              icon={PanelLeft}
              click={() => {
                if (compactPanel) setPanel(false);
                if (!compactPanel || s.collapsed) run("sidebar");
              }}
            />
            {visible && (
              <button
                type="button"
                title={agentLabel}
                aria-label={agentLabel}
                className="icon agent-section relative"
                data-active={tab.url === "browzer://agents/"}
                onClick={agents}
              >
                <AgentIcon status={activity} />
                {unread > 0 && (
                  <span className="absolute -right-1 -top-1 rounded-full bg-(--accent) px-1 text-[10px] font-semibold text-(--paper)">
                    {unread}
                  </span>
                )}
              </button>
            )}
            {!compact && (
              <>
                <Icon
                  label="History"
                  icon={Clock3}
                  active={tab.url === "browzer://history/"}
                  click={() => run("history")}
                />
                <Icon
                  label="Bookmarks"
                  icon={Bookmark}
                  active={tab.url === "browzer://bookmarks/"}
                  click={() => run("bookmarks")}
                />
                <Icon
                  label="Downloads"
                  icon={Download}
                  active={tab.url === "browzer://downloads/"}
                  click={() => run("downloads")}
                />
              </>
            )}
          </nav>
          <Workspaces s={s} space={space} manage={manage} compact={compact} />
          <div className="sidebar-lists">
            <div className="sidebar-list">{strip}</div>
            {!!groups.length && (
              <AgentGroups
                groups={groups}
                selected={selected}
                watch={(id) => {
                  select(id, true);
                  if (tab.url !== "browzer://agents/") run("agents");
                }}
              />
            )}
          </div>
          {visible && !compact && (
            <button type="button" className="agent-link" onClick={agents}>
              <strong>Agents</strong>
              {unread > 0 && <small> · {unread} unread</small>}
              <small className="block">
                {summary.split(" · ").map((count, i, parts) => (
                  <Fragment key={count}>
                    {i > 0 && " "}
                    <span className="whitespace-nowrap">
                      {count}
                      {i < parts.length - 1 && " ·"}
                    </span>
                  </Fragment>
                ))}
              </small>
            </button>
          )}
          <footer>
            <button
              className="new flex items-center gap-2"
              type="button"
              title="New tab"
              aria-label="New tab"
              onClick={() => run("new")}
            >
              <Plus size={16} />
              {!compact && (
                <>
                  New tab<kbd className="ml-auto">⌘T</kbd>
                </>
              )}
            </button>
            <Icon
              label="Settings"
              icon={Settings2}
              active={tab.url === "browzer://settings/"}
              click={() => run("settings")}
            />
          </footer>
        </aside>
      )}
      <div className="body">
        <header className="drag">
          <Icon label="Back" icon={ArrowLeft} disabled={!s.back} click={() => run("back")} />
          <Icon
            label="Forward"
            icon={ArrowRight}
            disabled={!s.forward}
            click={() => run("forward")}
          />
          <Icon
            label={front.loading ? "Stop" : "Reload"}
            icon={front.loading ? X : RotateCw}
            click={() => run(front.loading ? "stop" : "reload")}
          />
          {s.private && <span className="private">Private</span>}
          <div className="address">
            <AddressSecurity tab={tab} />
            <div className="address-text">
              {mode !== "address" && watched && (
                <span ref={label} id="watch-label" className="address-display truncate">
                  <span className="watch-marker">Agent tab</span>
                  <bdi>{watchLabel(watched.id, watched.label, frame)}</bdi>
                </span>
              )}
              {mode !== "address" && web(tab.url) && !tab.error && !tab.crashed && (
                <AddressDisplay url={tab.url} />
              )}
              {palette
                ? !watched &&
                  !web(tab.url) && (
                    <span className="truncate">
                      {tab.url === home ? "Search or enter address" : tab.url}
                    </span>
                  )
                : editor}
            </div>
            {s.reader && (
              <Icon
                label={s.reader === "active" ? "Exit Reader" : "Reader"}
                active={s.reader === "active"}
                icon={BookOpen}
                click={() => run("reader")}
              />
            )}
            {s.zoom !== 1 && (
              <button type="button" onClick={() => run("zoomReset")}>
                {Math.round(s.zoom * 100)}%
              </button>
            )}
            {secure && !s.private && s.canFill && (
              <Icon
                label="Fill password"
                icon={KeyRound}
                active={!!s.fill}
                click={() => send("fill", s.fill ? "dismiss" : "open")}
              />
            )}
            {host && !prompt && (
              <Fragment key={tab.id + tab.url}>
                <button
                  type="button"
                  className="icon relative"
                  data-active={enabled && !exempt}
                  title={statusText.label}
                  aria-label={statusText.label}
                  popoverTarget="blocking"
                >
                  <Shield size={16} />
                  {statusText.badge && (
                    <span className="absolute -right-1 bottom-0 rounded-full bg-(--accent) px-1 text-[10px] font-semibold tabular-nums text-(--paper)">
                      {statusText.badge}
                    </span>
                  )}
                </button>
                <section
                  ref={shield}
                  id="blocking"
                  popover="auto"
                  aria-label="Ad and tracker blocking"
                  onBeforeToggle={(e) => {
                    if (e.newState === "open") {
                      shieldCapture.current = true;
                      run("palette");
                    } else setStill(null);
                  }}
                  onToggle={(e) => {
                    if (e.newState === "open")
                      e.currentTarget.querySelector<HTMLElement>("input,button")?.focus();
                  }}
                >
                  <strong className="block break-all">{host}</strong>
                  <p className="subtle">{statusText.summary}</p>
                  {enabled ? (
                    <>
                      <label className="row">
                        Block ads and trackers on this site
                        <input
                          type="checkbox"
                          checked={!exempt}
                          aria-describedby="reload-note"
                          onChange={() => {
                            shield.current?.hidePopover();
                            send("exemptSite", front.id, host, !exempt);
                          }}
                        />
                      </label>
                      <small id="reload-note">The page reloads when you change this</small>
                    </>
                  ) : (
                    <p>
                      Blocking is turned off in{" "}
                      <button type="button" className="underline" onClick={() => run("settings")}>
                        Settings
                      </button>
                    </p>
                  )}
                </section>
              </Fragment>
            )}
            {s.projects && web(front.url) && (
              <Icon
                label="Add page to project"
                icon={FolderPlus}
                active={mode === "project"}
                click={() => (mode === "project" ? dismiss() : modeSet("project"))}
              />
            )}
            {web(tab.url) && (
              <Icon
                label={saved ? "Remove bookmark" : "Bookmark page"}
                active={saved}
                icon={Star}
                click={() => run("bookmark")}
              />
            )}
          </div>
          {visible && (horizontal || waiting > 0) && (
            <button
              type="button"
              className="agent-badge flex items-center gap-1"
              title={agentLabel}
              aria-label={agentLabel}
              onClick={agents}
            >
              <AgentIcon status={activity} />
              {waiting > 0 && <strong>{waiting}</strong>}
              {horizontal && unread > 0 && <small>{unread} unread</small>}
            </button>
          )}
          {stage && (
            <Icon
              label="Toggle agent panel"
              icon={PanelRight}
              active={panel}
              click={() => setPanel(!panel)}
            />
          )}
          <Icon
            label="Chat with agents"
            icon={MessageSquare}
            active={chat}
            click={() => run("chat")}
          />
          <Icon label="Command palette" icon={Search} click={() => run("palette")} />
          <Icon label="Browser menu" icon={Ellipsis} click={() => run("menu")} />
          {message?.id === tab.id && !prompt && (
            <div
              role="status"
              className="pointer-events-none absolute left-1/2 w-max max-w-[95%] -translate-x-1/2 rounded-lg bg-[var(--paper)] px-3 py-2 shadow"
            >
              {message.text}
            </div>
          )}
          {prompt && !editing && <PromptTray key={prompt.id} prompt={prompt} />}
        </header>
        {!prompt &&
          (s.fill ? (
            <FillTray row={s.fill} />
          ) : (
            s.login && <LoginTray key={s.login.id} offer={s.login} />
          ))}
        {palette ? (
          <div className="palette-shade" data-native={web(tab.url) && !tab.crashed && !tab.error}>
            <section className="palette" aria-label="Command palette">
              <div className="palette-search">
                <Search size={18} />
                {editor}
              </div>
              {results}
            </section>
          </div>
        ) : (
          limit > 0 && results
        )}
        {bar.length > 0 && (
          <nav aria-label="Bookmarks bar" className="bar">
            {bar.map((b) => (
              <button
                type="button"
                key={b.url}
                className="truncate"
                title={b.url}
                onClick={() => send("navigate", b.url)}
              >
                <TabIcon url={b.url} />
                <span>{b.title}</span>
              </button>
            ))}
          </nav>
        )}
        {mode === "project" && s.projects && web(front.url) && (
          <div className="tray justify-end">
            <ProjectPicker
              key={front.url}
              source={front.url}
              projects={s.projects}
              close={dismiss}
            />
            <Icon label="Close" icon={X} click={dismiss} />
          </div>
        )}
        {mode === "workspace" && <SpaceForm privateMode={s.private} close={dismiss} />}
        {mode === "manage" && <ManageSpaces key={space.id} s={s} close={dismiss} />}
        {s.reader === "active" && (
          <div className="tray justify-center">
            <strong>Reader</strong>
            <select
              aria-label="Text size"
              value={s.prefs.reader.size}
              onChange={(e) =>
                send("reading", {
                  ...s.prefs.reader,
                  size: e.target.value as typeof s.prefs.reader.size,
                })
              }
            >
              {["Small", "Medium", "Large"].map((size) => (
                <option key={size}>{size}</option>
              ))}
            </select>
            <button
              type="button"
              aria-label="Serif type"
              aria-pressed={s.prefs.reader.serif}
              onClick={() => send("reading", { ...s.prefs.reader, serif: !s.prefs.reader.serif })}
            >
              {s.prefs.reader.serif ? "Serif" : "Sans"}
            </button>
          </div>
        )}
        {mode === "find" && (
          <div className="tray justify-end">
            <input
              className="field"
              ref={field}
              aria-label="Find in page"
              placeholder="Find in page"
              value={needle}
              maxLength={1024}
              onChange={(e) => find(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") send("find", needle, e.shiftKey ? "previous" : "next");
              }}
            />
            <small role="status" className="tabular-nums">
              {findCount(needle, s.findResult)}
            </small>
            <Icon label="Previous match" icon={ChevronUp} click={() => run("findPrevious")} />
            <Icon label="Next match" icon={ChevronDown} click={() => run("findNext")} />
            <Icon label="Close find" icon={X} click={dismiss} />
          </div>
        )}
        <div
          className="page-split"
          style={
            { "--chat-width": chat ? `min(${dockWidth}px, 50vw)` : "0px" } as React.CSSProperties
          }
        >
          <main ref={content} className={s.peek ? "relative" : undefined}>
            {still?.src && still.id === tab.id && still.url === tab.url && (
              <img className="palette-still" alt="" src={still.src} />
            )}
            <WatchContext.Provider
              value={
                s.private
                  ? null
                  : { selected, select, stage, panel, setPanel, frame, setFrame, narrow, clipped }
              }
            >
              {s.peek ? (
                <>
                  {backdrop && <img className="palette-still object-cover" src={backdrop} alt="" />}
                  <Peek state={s} page={s.peek} width={width} />
                </>
              ) : left && pair && !overlay ? (
                <div className="panes">
                  {pair.ids.map((id, i) => {
                    const pane = space.tabs.find((t) => t.id === id);
                    if (!pane) return null;
                    const activate = () => pane !== tab && send("select", id);
                    return (
                      <Fragment key={id}>
                        {i === 1 && <Divider width={width} left={left} />}
                        <section
                          className="pane"
                          aria-label={tabTitle(pane)}
                          data-active={pane === tab}
                          style={{ width: i ? width - left - divider : left }}
                          onPointerDownCapture={activate}
                          onFocusCapture={activate}
                        >
                          {pane !== tab && pane.url === "browzer://settings/" ? (
                            <button className="center w-full" type="button" onClick={activate}>
                              Settings
                            </button>
                          ) : (
                            <Library key={pane.url} state={s} tab={pane} />
                          )}
                        </section>
                      </Fragment>
                    );
                  })}
                </div>
              ) : (
                <Library key={tab.id + tab.url} state={s} tab={tab} />
              )}
            </WatchContext.Provider>
          </main>
          {chat && (
            <ChatDock
              review={agents}
              waiting={waiting}
              prefs={s.prefs}
              width={dockWidth}
              resize={resizeDock}
              close={() => setChat(false)}
            />
          )}
        </div>
      </div>
    </div>
  );
}
const root = document.getElementById("root");
if (root) createRoot(root).render(<Browser />);
