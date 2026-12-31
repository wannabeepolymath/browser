import {
  Activity,
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Ban,
  Bookmark,
  BookOpen,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleStop,
  Clock3,
  Command as Cmd,
  Columns2,
  Copy,
  Download,
  Ellipsis,
  ExternalLink,
  FileCode,
  FolderPlus,
  Globe2,
  Info,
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
  ShieldQuestionMark,
  SquareTerminal,
  Star,
  Trash2,
  TriangleAlert,
  Undo2,
  Volume2,
  VolumeX,
  Waves,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  type DragEvent,
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { AgentContext } from "./agent-controls";
import {
  agentMark,
  type SidebarTask,
  taskSummary,
  type WatchFrame,
  watchLabel,
} from "./agent-model";
import { ProjectPicker } from "./agents";
import { resolveLook, sidebarGroups } from "./appearance";
import { ChatDock, type ChatReply, defaultChatWidth } from "./chat";
import { type Command, captures, commands, type Prompt, type Signal, type State } from "./contract";
import { Library, passwordErrors, useHistory } from "./library";
import type { LoginChoice, LoginOffer } from "./login";
import {
  blockingStatus,
  canPair,
  chatWidth,
  colours,
  compactAgentNumbers,
  compactTabNames,
  engines,
  findCount,
  home,
  internal,
  moveDestination,
  olderTabsLabel,
  paletteHint,
  peekBar,
  peekInset,
  resolve,
  type Space,
  type Tab,
  tabList,
  tabTitle,
  web,
} from "./model";
import { addPane, type Handle, paneLayout, paneLimit } from "./panes";
import { SidebarResize, surface, WorkspaceMark } from "./shell-look";
import {
  AddressDisplay,
  AddressSecurity,
  Icon,
  openSettings,
  pageLink,
  run,
  SiteIcon,
  send,
  showUpdateStatus,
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

function AgentIcon({
  status,
  site,
  number,
}: {
  status: string | undefined;
  site?: string;
  number?: number | undefined;
}) {
  const mark = agentMark(status);
  return (
    <span className="agent-icon" aria-hidden="true">
      {number ? (
        <span className="agent-ordinal">{number}</span>
      ) : site ? (
        <SiteIcon url={`https://${site}`} />
      ) : (
        <Activity size={16} />
      )}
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
  horizontal,
  compactNames,
  list,
  undo,
  activity,
}: {
  space: Space;
  split: State["split"];
  list: ReturnType<typeof tabList>;
  undo: State["undoClear"];
  collapsed: boolean;
  horizontal: boolean;
  compactNames: ReturnType<typeof compactTabNames>;
  activity: string | undefined;
}) {
  function drop(e: DragEvent, id: string) {
    e.preventDefault();
    send("move", e.dataTransfer.getData("application/browzer-tab"), id);
  }
  const { ordered, stale } = list;
  const pinRows = !horizontal && !collapsed && ordered.filter((t) => t.pinned).length <= 2;
  const nav = useRef<HTMLElement>(null);
  const closing = useRef<{ space: string; id: string; neighbour: string | undefined } | null>(null);
  const order = ordered.map((t) => t.id).join(",");
  useLayoutEffect(() => {
    const strip = nav.current;
    if (!strip || !order) return;
    const button = (id: string) =>
      strip.querySelector<HTMLButtonElement>(`[data-tab="${id}"] .tab-select`);
    let target = button(space.active);
    // A page can cancel the close. Only recover focus after the requested row disappears.
    const pending = closing.current;
    if (pending && (pending.space !== space.id || !button(pending.id))) {
      closing.current = null;
      if (pending.space === space.id && document.activeElement === document.body) {
        if (pending.neighbour) target = button(pending.neighbour) ?? target;
        target?.focus({ preventScroll: true });
      }
    }
    const reveal = () =>
      target?.closest(".tab")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    const column = strip.closest(".sidebar-list");
    if (column) {
      const observer = new ResizeObserver(reveal);
      observer.observe(column);
      reveal();
      return () => observer.disconnect();
    }
    const fit = () => {
      // Reserve an integral number of slots, including the divider when present.
      const capacity = Math.floor(strip.clientWidth / 150);
      strip.toggleAttribute("data-fits", strip.children.length <= capacity);
      strip.style.setProperty(
        "--slots",
        String(Math.max(1, Math.min(strip.children.length, capacity))),
      );
      reveal();
    };
    const observer = new ResizeObserver(fit);
    fit();
    observer.observe(strip);
    return () => observer.disconnect();
  }, [order, space.active, space.id]);
  function rows(items: Tab[], dimmed = false) {
    return items.map((t) => {
      const compactName = compactNames.get(t.id);
      const subtitle = compactName?.subtitle;
      const pinRow = t.pinned && pinRows;
      const iconOnly = collapsed || (t.pinned && !horizontal && !pinRow);
      const title = (iconOnly || subtitle ? compactName?.label : undefined) ?? tabTitle(t);
      const label = t.asleep ? `${title} · Asleep` : title;
      const status = [
        t.crashed || t.error ? "Page unavailable" : t.loading && "Loading",
        t.pinned && "Pinned",
        split?.ids.includes(t.id) && "Split view",
        t.muted ? "Muted" : t.audio && "Playing audio",
      ]
        .filter(Boolean)
        .join(", ");
      return (
        <fieldset
          data-stale={dimmed}
          data-asleep={t.asleep}
          className="tab"
          aria-label={title}
          data-tab={t.id}
          data-pinned={t.pinned}
          data-pin-row={pinRow || undefined}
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
            aria-description={status || undefined}
            aria-keyshortcuts="Delete Alt+ArrowUp Alt+ArrowDown Alt+ArrowLeft Alt+ArrowRight"
            aria-current={t.id === space.active ? "page" : undefined}
            className="tab-select flex items-center gap-2 flex-1 min-w-0"
            onClick={() => send("select", t.id)}
            onBlur={(e) => {
              if (e.relatedTarget) closing.current = null;
            }}
            onKeyDown={(e) => {
              if (e.key === "Delete" && !e.repeat) {
                const i = ordered.indexOf(t);
                const neighbour = ordered[i + 1] ?? ordered[i - 1];
                closing.current = {
                  space: space.id,
                  id: t.id,
                  neighbour: t.id !== space.active ? neighbour?.id : undefined,
                };
                send("close", t.id);
              }
              if (e.altKey && ["ArrowUp", "ArrowLeft", "ArrowDown", "ArrowRight"].includes(e.key)) {
                e.preventDefault();
                const other =
                  ordered[ordered.indexOf(t) + (["ArrowUp", "ArrowLeft"].includes(e.key) ? -1 : 1)];
                if (other) send("move", t.id, other.id);
              }
            }}
          >
            {iconOnly && (t.crashed || t.error || t.loading) && (
              <SiteIcon url={t.url} position={compactName?.position} />
            )}
            {t.crashed || t.error ? (
              <TriangleAlert size={iconOnly ? 12 : 15} />
            ) : t.loading ? (
              <LoaderCircle className="motion-safe:animate-spin" size={iconOnly ? 12 : 15} />
            ) : t.url === "browzer://agents/" && activity ? (
              <AgentIcon status={activity} />
            ) : t.icon && !(iconOnly && compactName?.position) ? (
              <img alt="" src={t.icon} width="16" height="16" />
            ) : (iconOnly || subtitle) && compactName?.position ? (
              <SiteIcon url={t.url} position={compactName.position} />
            ) : (
              <TabIcon url={t.url} />
            )}
            {!collapsed &&
              (subtitle && (!t.pinned || pinRow) ? (
                <span className="tab-identity min-w-0">
                  <bdi>{compactName.heading}</bdi>
                  <bdi className="subtle">{subtitle}</bdi>
                </span>
              ) : (
                <span className="truncate">{title}</span>
              ))}
            {split?.ids.includes(t.id) && <Columns2 size={13} aria-label="Split view" />}
            {t.asleep && <Moon size={12} />}
            {t.pinned && <Pin size={12} aria-label="Pinned" />}
          </button>
          {(t.audio || t.muted) && (
            <button
              type="button"
              className="tab-audio"
              title={t.muted ? "Unmute tab" : "Mute tab"}
              aria-label={`${t.muted ? "Unmute" : "Mute"} ${title}`}
              onClick={() => send("muteTab", t.id)}
            >
              {t.muted ? (
                <VolumeX size={13} aria-label="Muted" />
              ) : (
                <Volume2 size={13} aria-label="Playing audio" />
              )}
            </button>
          )}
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
      <WorkspaceMark state={s} />
      {!compact && (
        <>
          <span className="truncate">{space.name}</span>
          <ChevronDown className="ml-auto" size={13} />
        </>
      )}
      <select
        aria-label="Workspace"
        title={`Switch or manage workspaces · ${space.name}${space.separateLogins ? " · Separate logins" : ""}`}
        aria-description={space.separateLogins ? "Separate logins" : undefined}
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
function WorkspaceDialog({ children, close }: { children: React.ReactNode; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    const el = dialog.current;
    el?.showModal();
    // Mount the form after showModal so its focus and text selection take precedence.
    setReady(true);
    return () => el?.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="workspace-dialog"
      closedby="any"
      aria-label="Workspaces"
      onClose={close}
    >
      {ready && children}
    </dialog>
  );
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
          <TriangleAlert size={17} className="text-(--attention)" aria-hidden="true" />
          <div className="min-w-0" id="delete-space">
            <strong className="block truncate" title={space.name}>
              Delete “{space.name}”?
            </strong>
            <p className="wrap-anywhere">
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
            className="secondary warning inline-flex items-center gap-1.5"
            aria-describedby="delete-space"
            onClick={() => {
              send("deleteSpace", space.id);
              close();
            }}
          >
            <Trash2 size={14} aria-hidden="true" />
            Delete
          </button>
        </div>
      );
  }
  return (
    <section className="tray workspace-tray" aria-label="Manage workspaces">
      <div className="flex items-center w-full">
        <strong className="workspace-heading flex-1">Workspaces</strong>
        <Icon label="Cancel" icon={X} click={close} />
      </div>
      <div className="workspace-list min-w-0 w-full">
        {s.spaces.map((w) => (
          <div className="workspace-item" key={w.id}>
            <span className="dot" data-colour={w.colour} />
            <div className="min-w-0">
              <strong className="block truncate" title={w.name}>
                {w.name}
              </strong>
              <small className="subtle block">
                {w.tabs.length} {w.tabs.length === 1 ? "tab" : "tabs"}
                {w.separateLogins && " · Separate logins"}
              </small>
            </div>
            {w.id === s.current && (
              <Check className="text-(--accent)" size={16} aria-label="Current workspace" />
            )}
            <div className="workspace-actions ml-auto flex gap-1 whitespace-nowrap">
              {(["Rename", "Change colour", "Delete"] as const).map((action) => {
                const last = action === "Delete" && s.spaces.length === 1;
                return (
                  <button
                    key={action}
                    type="button"
                    ref={w.id === s.current && action === "Rename" ? focusButton : undefined}
                    className={action === "Delete" ? "warning" : "link"}
                    aria-label={`${action} ${w.name}`}
                    title={last ? "Keep at least one workspace." : `${action} ${w.name}`}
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
      className="tray flex-col workspace-tray"
      aria-label={space ? "Edit workspace" : "New workspace"}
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
        <strong className="workspace-heading flex-1">
          {space ? "Edit workspace" : "New workspace"}
        </strong>
        {space && !privateMode && (
          <span className="subtle flex items-center gap-2">
            <KeyRound size={14} aria-hidden="true" />
            <span>{separate ? "Separate logins" : "Shared logins"}</span>
          </span>
        )}
      </div>
      <div className="workspace-fields">
        <label>
          Name
          <input
            className="field w-full"
            ref={field}
            maxLength={40}
            required
            aria-label="Workspace name"
            placeholder="Workspace name"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          Colour
          <span className="relative flex items-center">
            <span
              className="dot absolute left-2 pointer-events-none"
              data-colour={colour}
              aria-hidden="true"
            />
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
          </span>
        </label>
      </div>
      {!privateMode && !space && (
        <label className="flex w-full items-center gap-2">
          <input
            type="checkbox"
            checked={separate}
            onChange={(e) => setSeparate(e.target.checked)}
          />
          Separate logins
        </label>
      )}
      {!privateMode && separate && (
        <p className="subtle w-full">Browzer won’t save or fill passwords here.</p>
      )}
      <div className="flex w-full justify-end gap-2">
        <button className="secondary" type="button" onClick={close}>
          Cancel
        </button>
        <button className="primary" type="submit" disabled={!name.trim()}>
          {space ? "Save" : "Create"}
        </button>
      </div>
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
    <div className="tray login-row" role="alert" aria-busy={busy} {...guard}>
      {busy ? (
        <LoaderCircle size={15} className="motion-safe:animate-spin" aria-label="Working" />
      ) : error ? (
        <TriangleAlert size={15} className="warning" aria-hidden="true" />
      ) : (
        <KeyRound size={15} className="subtle" aria-hidden="true" />
      )}
      <span className="min-w-0 flex-1" id="login-question">
        {error || (
          <>
            {save ? "Save password for " : "Update the saved password for "}
            <bdi>{offer.username}</bdi> on <strong>{new URL(offer.origin).host}?</strong>
          </>
        )}
      </span>
      {!error && (
        <>
          <button
            disabled={disabled}
            type="button"
            aria-describedby="login-question"
            title="Don’t offer to save passwords for this site"
            onClick={() => answer("never")}
          >
            Never for this site
          </button>
          <button
            disabled={disabled}
            className="primary"
            aria-describedby="login-question"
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
      <span className="min-w-0 flex-1 break-all font-mono">{value ?? "••••••••••••"}</span>
      <button
        type="button"
        title={value ? "Hide generated password" : "Reveal generated password"}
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
      <KeyRound className="subtle" size={15} aria-hidden="true" />
      {Array.isArray(row) ? (
        <>
          <span className="subtle shrink-0">
            {row[0]?.otp ? "Fill one-time code for" : "Fill password for"}
          </span>
          <div className="flex min-w-0 flex-1 gap-1 overflow-x-auto">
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
function PromptTray({
  prompt,
  fullWidth,
  privateMode,
}: {
  prompt: Prompt;
  fullWidth: boolean;
  privateMode: boolean;
}) {
  const { armed, guard } = useArming();
  const dismiss = prompt.external
    ? "Keep this link closed"
    : "Decline once without saving a choice";
  const tray = useRef<HTMLDivElement>(null);
  // A single-row header can be narrower than the question and its controls.
  // Use the existing title bar across both columns, keeping the page in place.
  useLayoutEffect(() => {
    if (fullWidth) tray.current?.showPopover();
  }, [fullWidth]);
  return (
    <div
      ref={tray}
      popover={fullWidth ? "manual" : undefined}
      className="tray permission"
      role="alert"
      {...guard}
    >
      {prompt.external ? (
        <ExternalLink size={16} aria-hidden="true" />
      ) : (
        <ShieldQuestionMark size={16} aria-hidden="true" />
      )}
      <span className="min-w-0 flex-1 wrap-anywhere" id="permission-question">
        {prompt.external ? (
          <>
            Open <bdi>{prompt.external}</bdi> in another app?
          </>
        ) : (
          <>
            Allow{" "}
            <strong>
              <bdi>{prompt.origin}</bdi>
            </strong>{" "}
            to use <strong>{prompt.rights.join(" and ")}</strong>?{" "}
            <span className="subtle">
              {privateMode
                ? "Private session only."
                : fullWidth
                  ? "Choice will be saved."
                  : "Block or Allow saves your choice."}
              <span className="dismiss-hint"> Dismiss declines once.</span>
            </span>
          </>
        )}
      </span>
      <button
        disabled={!armed}
        type="button"
        aria-describedby="permission-question"
        className="secondary"
        onClick={() => send("answer", prompt.id, "block")}
      >
        {!prompt.external && <Ban size={15} aria-hidden="true" />}
        {prompt.external ? "Cancel" : "Block"}
      </button>
      <button
        disabled={!armed}
        type="button"
        className="primary"
        aria-describedby="permission-question"
        onClick={() => send("answer", prompt.id, "allow")}
      >
        {!prompt.external && <Check size={16} aria-hidden="true" />}
        {prompt.external ? "Open" : "Allow"}
      </button>
      <button
        type="button"
        className="icon"
        disabled={!armed}
        aria-label="Dismiss"
        aria-description={dismiss}
        title={dismiss}
        onClick={() => send("answer", prompt.id, "dismiss")}
      >
        <X size={16} aria-hidden="true" />
        {!prompt.external && <span className="dismiss-hint">Dismiss</span>}
      </button>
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
  const url = URL.parse(item.url);
  return (
    <>
      {item.icon ? (
        <img alt="" src={item.icon} width="16" height="16" />
      ) : (
        <TabIcon url={item.url} />
      )}
      <span className="truncate" title={item.label}>
        {item.label}
      </span>
      {!internal(item.url) && url?.host && (!palette || url.host !== item.label) && (
        <small className="subtle truncate result-url">
          {!palette && url.protocol === "http:" && "http://"}
          <bdi className="font-medium">{url.host}</bdi>
          {!palette && (url.pathname !== "/" || url.search || url.hash) && (
            <bdi>{url.pathname + url.search + url.hash}</bdi>
          )}
        </small>
      )}
      {(item.group === "Tabs" || !palette) && (
        <small className="subtle truncate result-source">
          {item.group === "History" ? "History" : item.detail}
        </small>
      )}
    </>
  );
}

const titles: Partial<Record<Command, string>> = {
  address: "Focus address bar",
  find: "Find in page",
  findNext: "Find next match",
  findPrevious: "Find previous match",
  next: "Next tab",
  previous: "Previous tab",
  zoomReset: "Zoom reset",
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
function sidebarWatchLabel(task: string, tab: string, position?: number) {
  return position ? `Watch #${position} · ${task} · ${tab}` : `Watch ${tab} · ${task}`;
}
function AgentGroups({
  groups,
  positions,
  selected,
  watch,
}: {
  groups: SidebarTask[];
  positions: Map<string, number> | undefined;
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
      {groups.map(({ id, name, status, tabs, sharedLabel }) => {
        const firstAgentTab = tabs.find((tab) => !tab.driving);
        return (
          <section key={id} data-agent-task={id} aria-label={name}>
            <div className="group-title">
              {!tabs.length && <AgentIcon status={status} />}
              <bdi title={name} className="line-clamp-2 break-words">
                {name}
              </bdi>
              {!tabs.length && (
                <span className="task-status" data-status={status}>
                  {status}
                </span>
              )}
            </div>
            {sharedLabel && <bdi className="block px-2 text-xs">{sharedLabel}</bdi>}
            {tabs.map((tab, index) => {
              const label = sidebarWatchLabel(name, tab.label, positions?.get(tab.id));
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
                  aria-label={label}
                  aria-description={state}
                  aria-current={selected === tab.id ? "page" : undefined}
                  title={`${label}${state ? ` · ${state}` : ""}`}
                  onClick={() => watch(tab.id)}
                >
                  <AgentIcon
                    status={state}
                    site={tab.label}
                    number={
                      positions
                        ? positions.get(tab.id)
                        : tab.label === `Tab ${index + 1}`
                          ? index + 1
                          : undefined
                    }
                  />
                  <bdi className="truncate">{tab.label}</bdi>
                  {state && (tab.driving || tab === firstAgentTab) && (
                    <span className="task-status" data-status={state}>
                      {state}
                    </span>
                  )}
                </button>
              );
            })}
          </section>
        );
      })}
    </nav>
  );
}

function Divider({ handle, root }: { handle: Handle; root: boolean }) {
  const drag = useRef(0);
  const { id, down, min, max, position, available, rect } = handle;
  const back = down ? "ArrowUp" : "ArrowLeft";
  const forward = down ? "ArrowDown" : "ArrowRight";
  const resize = (pos: number) =>
    send("divider", Math.max(min, Math.min(max, pos)) / available, id);
  return (
    <div className="divider" data-down={down} style={rect}>
      <hr
        aria-label="Resize split view"
        title={`Drag or use ${down ? "↑ and ↓" : "← and →"} to resize. Double-click or press Enter to reset.`}
        aria-keyshortcuts={`${back} ${forward} Enter`}
        aria-orientation={down ? "horizontal" : "vertical"}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={position}
        tabIndex={0}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          drag.current = (down ? e.clientY : e.clientX) - position;
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId))
            resize((down ? e.clientY : e.clientX) - drag.current);
        }}
        onDoubleClick={() => send("divider", 0.5, id)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            send("divider", 0.5, id);
          } else if (e.key === back || e.key === forward) {
            e.preventDefault();
            resize(position + (e.key === back ? -16 : 16));
          }
        }}
      />
      {root && <Icon label="Close split view" icon={X} click={() => run("split")} />}
    </div>
  );
}

function Peek({
  state,
  page,
  width,
  canSplit,
}: {
  state: State;
  page: Tab;
  width: number;
  canSplit: boolean;
}) {
  const finish = (how: "tab" | "split" | "close") => () => send("peek", page.id, how);
  return (
    <div
      className="absolute inset-0"
      role="dialog"
      aria-label="Link preview"
      aria-describedby="preview-host"
    >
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
          <bdi id="preview-host" className="min-w-0 flex-1 truncate font-medium" title={page.url}>
            {new URL(page.url).host}
          </bdi>
          {page.loading && (
            <LoaderCircle
              size={14}
              className="motion-safe:animate-spin"
              aria-label="Loading preview"
            />
          )}
          {width < 440 ? (
            <Icon label="Open in New Tab" icon={ArrowUpRight} click={finish("tab")} />
          ) : (
            <button
              type="button"
              className="secondary inline-flex items-center gap-1.5 text-nowrap"
              onClick={finish("tab")}
            >
              <ArrowUpRight size={14} aria-hidden="true" />
              Open in New Tab
            </button>
          )}
          {canSplit && (
            <button
              type="button"
              className="secondary inline-flex items-center gap-1.5 text-nowrap"
              onClick={finish("split")}
            >
              <Columns2 size={14} aria-hidden="true" />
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

function useMedia(condition: string) {
  const [matches, setMatches] = useState(() => matchMedia(condition).matches);
  useEffect(() => {
    const query = matchMedia(condition);
    const resize = () => setMatches(query.matches);
    resize();
    query.addEventListener("change", resize);
    return () => query.removeEventListener("change", resize);
  }, [condition]);
  return matches;
}

function Browser() {
  const [selected, setSelected] = useState("");
  const [frame, setFrame] = useState<WatchFrame | null>(null);
  const [expanded, expand] = useState(false);
  // ponytail: dock visibility and width live only for this window's renderer session.
  const [chat, setChat] = useState(false);
  const reply = useRef<ChatReply | undefined>(undefined);
  const [dockWidth, resizeDock] = useState(defaultChatWidth);
  const [watchPanel, showPanel] = useState(true);
  const [showTasks, setShowTasks] = useState<boolean>();
  const panel = watchPanel && !chat;
  function setPanel(open: boolean) {
    if (open) setChat(false);
    showPanel(open);
  }
  const narrow = useMedia("(max-width: 1050px)");
  const tall = useMedia("(min-height: 700px)");
  function select(id: string, full = false) {
    setSelected(id);
    expand(full);
    if (full) setPanel(true);
  }
  const [lastExpiry, expire] = useState(0);
  const [s, set] = useState<State>();
  const [revealed, reveal] = useState(false);
  const [hoverRail, hover] = useState(false);
  const [railTarget, setRailTarget] = useState("");
  const darkSystem = useMedia("(prefers-color-scheme: dark)");
  const scheduled = !!s?.prefs.appearance?.schedule;
  useEffect(() => {
    if (!scheduled) return;
    const timer = setInterval(() => expire(Date.now()), 15000);
    return () => clearInterval(timer);
  }, [scheduled]);
  const look = s && resolveLook(s.prefs, s.current);
  const rail = look?.arrangement;
  // biome-ignore lint/correctness/useExhaustiveDependencies: Reveal is temporary and belongs to the current workspace and visibility settings.
  useEffect(() => {
    reveal(false);
    hover(false);
  }, [s?.current, rail?.hideToolbar, rail?.hideSidebar, rail?.autoHide]);
  const [backdrop, setBackdrop] = useState("");
  const [mode, modeSet] = useState<Signal | "manage" | "project">();
  const [still, setStill] = useState<{ id: string; url: string; src: string } | null>(null);
  const palette = mode === "palette";
  const shield = useRef<HTMLElement>(null);
  const shieldCapture = useRef(false);
  const managing = useRef(false);
  const workspaceOpen = mode === "workspace" || mode === "manage";
  const overlay = palette || workspaceOpen || !!still;
  const [value, write] = useState("");
  const [needle, find] = useState("");
  const [index, highlight] = useState(-1);
  const address = useRef<HTMLInputElement>(null);
  const editorSlot = useRef<HTMLDivElement>(null);
  const addressResults = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const selectFind = useRef(false);
  const content = useRef<HTMLElement>(null);
  const toolbar = useRef<HTMLElement>(null);
  const [splitWidth, setSplitWidth] = useState(0);
  const [toolbarWidth, setToolbarWidth] = useState(0);
  const [width, setWidth] = useState(0);
  const [height, setHeight] = useState(0);
  const [message, setMessage] = useState<{ id: string; text: string }>();
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(undefined), 3500);
    return () => clearTimeout(timer);
  }, [message]);
  const space = s?.spaces.find((w) => w.id === s.current);
  const tab = space?.tabs.find((t) => t.id === space.active);
  const front = s?.peek ?? tab;
  const localFind = mode === "find" && front && internal(front.url);
  const target = mode === "find" && !localFind && !front?.loading ? front?.id : undefined;
  const noMatches = !!needle && s?.findResult?.query === needle && !s.findResult.total;
  const canAdvance = !!needle && !noMatches;
  // Leaving Find via another command or an internal tab also ends native highlighting.
  const findingPage = mode === "find" && !localFind;
  useEffect(() => {
    if (findingPage) return () => send("find", "", "stop");
  }, [findingPage]);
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
        if (signal === "updates") return showUpdateStatus();
        if (next.message && active) setMessage({ id: active.id, text: next.message });
        if (signal === "revealChrome") {
          reveal((v) => !v);
          return;
        }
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
            (signal === "palette" || signal === "workspace") && active
              ? { id: active.id, url: active.url, src: "" }
              : null,
          );
          if (forShield) return;
          modeSet(signal === "workspace" && managing.current ? "manage" : signal);
          managing.current = false;
          write(signal === "address" && url !== home ? (url ?? "") : "");
          highlight(signal === "palette" ? 0 : -1);
          selectFind.current = signal === "find";
          if (signal === "palette" || signal === "find" || signal === "workspace") return;
          requestAnimationFrame(() => {
            const input = address.current;
            input?.focus();
            input?.select();
          });
        }
      }),
    [],
  );
  const now = Date.now();
  const groups = s?.agents.groups?.filter((g) => !g.expires || g.expires > now) ?? [];
  const list = useMemo(
    () => space && tabList(space, Math.max(lastExpiry, Date.now())),
    [space, lastExpiry],
  );
  const compactNames = useMemo(() => compactTabNames(list?.ordered ?? []), [list]);
  const undo = s?.undoClear && s.undoClear.expires > now ? s.undoClear : null;
  const nextExpiry = Math.min(
    list?.expires ?? Infinity,
    undo?.expires ?? Infinity,
    ...groups.map((g) => g.expires ?? Infinity),
  );
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = setTimeout(
      () => expire(Date.now()),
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
  // Select on the opening commit, including repeated Find commands. Waiting
  // for the next frame can overwrite a selection the user has already made.
  useLayoutEffect(() => {
    if (localFind && front) {
      // Internal navigation entries are title-only documents. Use the visible
      // page's own filter, without applying a previous tab's query to it.
      modeSet(undefined);
      if (!selectFind.current) return;
      selectFind.current = false;
      const main = content.current;
      const pane = main?.querySelector('.pane[data-active="true"]') ?? main;
      const input = pane?.querySelector<HTMLInputElement>('.page-search input[type="search"]');
      if (!input) return setMessage({ id: front.id, text: "Find isn’t available on this page." });
      input.focus();
      input.select();
      input
        .closest(".settings-index[data-searching]")
        ?.querySelector(".settings-links")
        ?.scrollTo(0, 0);
      return;
    }
    if (!selectFind.current) return;
    selectFind.current = false;
    field.current?.focus();
    field.current?.select();
  });
  // Keep results in the layout so native page bounds still start below them.
  // Toolbar buttons and the sidebar can move the field without resizing the window.
  useLayoutEffect(() => {
    const input = address.current;
    const slot = editorSlot.current;
    const list = addressResults.current;
    if (!slot && !list) return;
    const box = (slot ?? input?.closest("header .address"))?.getBoundingClientRect();
    // Keep the same focused input, selection and IME session when editing
    // from the sidebar. The toolbar reserves space above the native page.
    if (slot && input && box) {
      const scale = input.currentCSSZoom;
      input.style.setProperty("--edit-x", `${box.left / scale}px`);
      input.style.setProperty("--edit-y", `${box.top / scale}px`);
      input.style.setProperty("--edit-width", `${box.width / scale}px`);
    }
    const body = list?.parentElement;
    if (!list || !body) return;
    if (!box) {
      list.style.removeProperty("width");
      list.style.removeProperty("margin-inline-start");
      return;
    }
    const scale = list.currentCSSZoom;
    list.style.marginInlineStart = `${(box.left - body.getBoundingClientRect().left) / scale}px`;
    list.style.width = `${box.width / scale}px`;
  });
  useLayoutEffect(() => {
    // Removing an open popover (tab switch or navigation) doesn't fire beforetoggle.
    if (still && !palette && !workspaceOpen && !shield.current?.matches(":popover-open"))
      setStill(null);
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: Switching sides can move a native view without changing its observed dimensions.
  useLayoutEffect(() => {
    if (!ready) return;
    // The palette mounts its own editor. Focusing before this commit can reopen the address bar.
    if (palette) address.current?.focus();
    const node = content.current;
    const bar = toolbar.current;
    if (!node || !bar) return;
    const measure = () => {
      const { x, y, right, bottom } = node.getBoundingClientRect();
      setHeight(Math.round(bottom) - Math.round(y));
      // The toolbar spans both the page and chat. offsetWidth is in unscaled CSS pixels.
      setToolbarWidth(bar.offsetWidth);
      setSplitWidth(node.parentElement?.clientWidth ?? innerWidth);
      setWidth(Math.round(right) - Math.round(x));
      // The native web view sits above the shell. A zero top inset hides it.
      send(
        "bounds",
        Math.round(x),
        overlay ? 0 : Math.round(y),
        Math.round(innerWidth - right),
        Math.round(innerHeight - bottom),
      );
    };
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(node);
    if (node.parentElement) observer.observe(node.parentElement);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [
    ready,
    palette,
    overlay,
    rail?.tabs,
    rail?.chat,
    rail?.hideSidebar,
    rail?.hideToolbar,
    revealed,
    hoverRail,
    s?.prefs.appearance?.scale,
  ]);
  function dismiss() {
    if (workspaceOpen) {
      document.querySelector<HTMLDialogElement>(".workspace-dialog")?.close();
      document.querySelector<HTMLSelectElement>(".workspaces select")?.focus();
    }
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
        if (workspaceOpen) return; // The modal dialog owns Escape.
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
  if (!s || !space || !tab || !front || !list || !rail || !look) return null;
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
  const horizontal = rail.tabs === "Top";
  const options = s.prefs.appearance ?? {};
  const dark = look.scheme === "dark" || (look.scheme === "system" && darkSystem);
  const keepControls = !!(mode || s.fill || s.login || stage || s.peek || revealed);
  const hideToolbar = rail.hideToolbar && !keepControls;
  const hideRail =
    !keepControls && (rail.hideSidebar || (!horizontal && rail.autoHide && !hoverRail));

  // Reserve room for the preview host and actions without changing the saved sidebar.
  // Use the expanded width so compacting the sidebar cannot trigger a resize loop.
  const tightPreview =
    !!s.peek &&
    chat &&
    innerWidth - chatWidth(dockWidth, innerWidth) - rail.width * ((options.scale ?? 100) / 100) <
      260;
  const dockSize = chatWidth(dockWidth, splitWidth);
  const compactPanel = (((stage && panel) || chat) && narrow) || tightPreview;
  const compact = !horizontal && (s.collapsed || compactPanel);
  const sideAddress = rail.address === "Sidebar" && !horizontal && !compact && !hideRail;
  const editingSidebar = sideAddress && mode === "address";
  const narrowToolbar = toolbarWidth < (rail.tabs === "Right" || hideRail ? 690 : 610);
  const fullPrompt = narrowToolbar && (hideToolbar || sideAddress);
  const sectionIcons = { History: Clock3, Bookmarks: Bookmark, Downloads: Download };
  const sectionCommands = {
    History: "history",
    Bookmarks: "bookmarks",
    Downloads: "downloads",
  } as const;
  const tasksOpen = compact || (showTasks ?? stage);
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
  const { panes, handles } = paneLayout(pair, tab.id, width, height);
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
      if (!s.peek && canPair(tab) && (!pair || pair.ids.length < paneLimit))
        for (const t of space.tabs) {
          if (t === tab || !canPair(t) || pair?.ids.includes(t.id)) continue;
          for (const direction of ["right", "down"] as const) {
            const action =
              direction === "right" && !pair ? "Open in split view" : `Split ${direction}`;
            const label = `${action} · ${tabTitle(t)}`;
            if (!matches(label) && !matches(`Split ${direction} · ${tabTitle(t)}`)) continue;
            suggestions.push({
              group: "Commands",
              command: "pair",
              key: `pair-${direction}-${t.id}`,
              label,
              detail: "",
              go: () => send("splitPane", tab.id, t.id, direction),
            });
          }
        }
      const actions: Partial<Record<Command, string>> = {
        pin: tab.pinned ? "Unpin tab" : "Pin tab",
        mute: front.muted ? "Unmute tab" : "Mute tab",
        bookmark: saved ? "Remove bookmark" : "Bookmark this page",
        reader: s.reader === "active" ? "Exit Reader" : "Open Reader",
        zoomReset: "Reset zoom to 100%",
        bar: s.prefs.bar ? "Hide bookmarks bar" : "Show bookmarks bar",
        chat: chat ? "Close agent chat" : "Open agent chat",
      };
      const options = commands
        .filter((c) => c !== "reader" || s.reader)
        .filter(
          (c) => c !== "pictureInPicture" || (web(tab.url) && !s.peek && s.reader !== "active"),
        )
        .filter((c) => !!pair || (c !== "split" && c !== "otherPane"))
        .filter((c) => !["clear", "menu", "palette", "directory"].includes(c))
        .filter((c) => visible || (c !== "agents" && c !== "stopAgents"))
        .map((c) => ({
          label:
            actions[c] ??
            titles[c] ??
            c.replace(/([A-Z])/g, " $1").replace(/^./, (c) => c.toUpperCase()),
          group: "Commands" as const,
          command: c,
          detail: "",
          go: () => run(c),
        }))
        .filter((item) => matches(item.label) || matches(titles[item.command] ?? ""));
      suggestions.push(...options);
    }
  }
  const limit = mode === "palette" ? suggestions.length : Math.min(7, suggestions.length);
  const fallback = palette && !limit && !!q;
  const hasResults = limit > 0 || fallback;
  const raw = palette ? fallback : limit > 0;
  const search =
    raw &&
    !web(value.trim()) &&
    resolve(value.toWellFormed(), s.prefs.engine)?.startsWith(engines[s.prefs.engine]);
  function choose(i: number) {
    const item = suggestions[i];
    if (
      item?.group === "Commands" &&
      (item.command === "pair" || captures.some((c) => c === item.command))
    ) {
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
      className={editingSidebar ? "sidebar-editor" : undefined}
      type="text"
      role="combobox"
      aria-autocomplete="list"
      aria-expanded={hasResults}
      aria-controls={hasResults ? "address-results" : undefined}
      aria-activedescendant={
        index >= 0 && index < limit ? `suggestion-${index}` : raw ? "suggestion-input" : undefined
      }
      aria-keyshortcuts={palette ? "Meta+K" : "Meta+L"}
      aria-description={
        index >= 0 && index < limit
          ? "Enter opens the selected result. Use the arrow keys to change it."
          : "Press Enter to search or open an address. Use the arrow keys to choose a result."
      }
      aria-label="Address or search"
      aria-describedby={watched && !editing ? "watch-label" : undefined}
      autoComplete="off"
      spellCheck={false}
      maxLength={8192}
      placeholder={
        mode === "palette"
          ? "Search tabs, bookmarks, history and commands"
          : tab.url === home && !editing
            ? `Search with ${s.prefs.engine}`
            : "Search or enter address"
      }
      value={editing ? value : tab.url === home ? "" : tab.url}
      onFocus={(e) => {
        if (!editing) {
          // Revealing an auto-hidden sidebar can remount the address input.
          if (hideRail && rail.address === "Sidebar") {
            const focused = e.currentTarget;
            requestAnimationFrame(() => {
              if (!focused.isConnected && document.activeElement === document.body) {
                address.current?.focus();
                address.current?.select();
              }
            });
          }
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
        document.getElementById("address-results")?.scrollTo(0, 0);
        highlight(mode === "palette" ? 0 : -1);
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter" && !e.repeat) choose(index);
        const paging = palette && (e.key === "PageDown" || e.key === "PageUp");
        if (paging || e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const list = document.getElementById("address-results");
          const row = list?.querySelector("button");
          const step =
            paging && list && row?.offsetHeight
              ? Math.max(1, Math.floor(list.clientHeight / row.offsetHeight) - 1)
              : 1;
          const delta = e.key === "ArrowDown" || e.key === "PageDown" ? step : -step;
          const i = Math.max(paging && limit ? 0 : -1, Math.min(limit - 1, index + delta));
          highlight(i);
          document
            .getElementById(i < 0 ? "suggestion-input" : `suggestion-${i}`)
            ?.scrollIntoView({ block: "nearest" });
        }
      }}
    />
  );
  const results = !hasResults ? (
    <div className="results">
      <p role="status" className="subtle p-3">
        Press Enter to search or open an address.
      </p>
    </div>
  ) : (
    <div
      className="results"
      ref={palette ? undefined : addressResults}
      id="address-results"
      role="listbox"
      aria-label={palette ? "Command palette results" : "Address suggestions"}
    >
      {raw && (
        <button
          type="button"
          role="option"
          id="suggestion-input"
          tabIndex={-1}
          aria-selected={fallback || index < 0}
          data-active={fallback || index < 0}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => choose(-1)}
        >
          {search ? <Search size={16} /> : <Globe2 size={16} />}
          <span className="truncate font-medium">{value.trim()}</span>
          <small className="subtle truncate result-url">
            {search ? `Search with ${s.prefs.engine}` : "Open address"}
          </small>
          {(fallback || index < 0) && <kbd>↵</kbd>}
        </button>
      )}
      {suggestions.slice(0, limit).map((item, i) => (
        <Fragment key={item.key ?? `${item.group}-${item.label}-${item.detail}`}>
          {palette && suggestions[i - 1]?.group !== item.group && <h2>{item.group}</h2>}
          <button
            type="button"
            id={`suggestion-${i}`}
            role="option"
            aria-selected={i === index}
            tabIndex={-1}
            title={item.group === "Commands" ? item.label : item.url}
            data-active={i === index}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => choose(i)}
          >
            <SuggestionRow item={item} palette={palette} />
            {!palette && i === index && <kbd>↵</kbd>}
            {palette && i === index && (
              <small className="action-hint">{paletteHint(item.group)}</small>
            )}
            {palette && limit === 1 && i === index && <kbd>↵</kbd>}
          </button>
        </Fragment>
      ))}
    </div>
  );
  const sidebarBar = !hideRail && tall && !compact && !horizontal && bar.length <= 2;
  const inlineBookmarks =
    horizontal && !tall && chat && narrowToolbar && !hideToolbar && bar.length <= 2;
  const showTitle = compact && !hideRail && !hideToolbar && !stage;
  // Keep the picker in the rail when a separate title row would take space from panes.
  const titlePicker =
    showTitle && !pair && !s.peek && !bar.length && tall && list.ordered.length > 1;
  function identify(target: EventTarget | null) {
    const row =
      showTitle && (bar.length || titlePicker) && target instanceof Element
        ? target.closest<HTMLElement>("[data-tab], [data-watch]")
        : null;
    setRailTarget(row?.dataset.tab || row?.dataset.watch || "");
  }
  const agentTarget = railTarget
    ? groups.find((group) => group.tabs.some((item) => item.id === railTarget))
    : undefined;
  const agentPositions = compact ? compactAgentNumbers(groups) : undefined;
  const agentTab = agentTarget?.tabs.find((item) => item.id === railTarget);
  const browserTarget = compactNames.get(railTarget);
  const railTitle =
    agentTarget && agentTab
      ? sidebarWatchLabel(agentTarget.name, agentTab.label, agentPositions?.get(railTarget))
      : (browserTarget ?? compactNames.get(space.active))?.label;
  const links = bar.map((b) => (
    <button type="button" key={b.url} className="truncate" title={b.url} {...pageLink(b.url)}>
      {sidebarBar ? <Bookmark size={16} aria-hidden="true" /> : <TabIcon url={b.url} />}
      <span>{b.title}</span>
    </button>
  ));
  const bookmarkBar = bar.length > 0 && (
    <nav aria-label="Bookmarks bar" className="bar">
      {showTitle && railTitle && (
        <span
          className="compact-title"
          title={railTitle}
          data-preview={!!(browserTarget || agentTarget)}
        >
          {agentTarget ? <Activity size={14} /> : <PanelsTopLeft size={14} />}
          <bdi className="truncate">{railTitle}</bdi>
        </span>
      )}
      {sidebarBar && <strong className="bar-label">Bookmarks</strong>}
      {showTitle && railTitle ? <div className="compact-bookmarks">{links}</div> : links}
    </nav>
  );
  const plus = <Icon label="New tab" icon={Plus} click={() => run("new")} />;
  const editingHere = mode === "address" && !editingSidebar;
  const addressBar = (
    <div className="address" data-editing={editingHere}>
      {editingHere && (tab.url.startsWith("https:") || internal(tab.url)) ? (
        <Search size={14} aria-hidden="true" />
      ) : (
        <AddressSecurity tab={tab} />
      )}
      <div className="address-text">
        {editingSidebar && (
          <bdi className="truncate" title={tab.url}>
            {tab.url === home ? "New tab" : URL.parse(tab.url)?.host || tabTitle(tab)}
          </bdi>
        )}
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
                {tab.url === home ? `Search with ${s.prefs.engine}` : tab.url}
              </span>
            )
          : editor}
      </div>
      <div className="address-actions">
        {editingHere && web(tab.url) && (
          <span className="current-page subtle text-xs">This page</span>
        )}
        {s.reader && (
          <Icon
            label={s.reader === "active" ? "Exit Reader" : "Reader"}
            active={s.reader === "active"}
            icon={BookOpen}
            click={() => run("reader")}
          />
        )}
        {s.zoom !== 1 && (
          <button
            type="button"
            className="px-1 tabular-nums"
            title="Reset zoom to 100% (⌘0)"
            aria-label={`Zoom ${Math.round(s.zoom * 100)}%, reset to 100%`}
            aria-keyshortcuts="Meta+0"
            onClick={() => run("zoomReset")}
          >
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
              className="icon relative blocking-action"
              data-active={enabled && !exempt}
              title={statusText.label}
              aria-label={statusText.label}
              popoverTarget="blocking"
            >
              {enabled && !exempt ? <Shield size={16} /> : <ShieldOff size={16} />}
              {statusText.badge && (
                <span className="absolute -right-0.5 bottom-0 rounded-full bg-(--accent) px-1 text-[11px] font-semibold tabular-nums text-(--paper)">
                  {statusText.badge}
                  <span className="blocking-caption"> blocked</span>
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
                  <button
                    type="button"
                    className="underline"
                    title="Open privacy settings"
                    onClick={() => {
                      shield.current?.hidePopover();
                      openSettings("privacy");
                    }}
                  >
                    Settings
                  </button>
                </p>
              )}
            </section>
          </Fragment>
        )}
        {s.projects && web(front.url) && (
          <button
            type="button"
            className="icon project-action"
            title="Add page to project"
            aria-label="Add page to project"
            aria-expanded={mode === "project"}
            data-active={mode === "project"}
            onClick={() => (mode === "project" ? dismiss() : modeSet("project"))}
          >
            <FolderPlus size={16} aria-hidden="true" />
            <span>Add to project</span>
          </button>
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
    </div>
  );
  const inlineFind = mode === "find" && !localFind && toolbarWidth >= 1100;
  const showCaptions = toolbarWidth >= 960 && !inlineFind;
  const buttons = {
    Back: (
      <Icon key="back" label="Back" icon={ArrowLeft} disabled={!s.back} click={() => run("back")} />
    ),
    Forward: (
      <Icon
        key="forward"
        label="Forward"
        icon={ArrowRight}
        disabled={!s.forward}
        click={() => run("forward")}
      />
    ),
    Reload: (
      <Icon
        key="reload"
        label={front.loading ? "Stop" : "Reload"}
        icon={front.loading ? X : RotateCw}
        click={() => run(front.loading ? "stop" : "reload")}
      />
    ),
    Chat: (
      <Icon
        key="chat"
        label="Chat with agents"
        caption={showCaptions ? "Chat" : undefined}
        icon={MessageSquare}
        active={chat}
        click={() => run("chat")}
      />
    ),
    Search: (
      <Icon
        key="search"
        label="Command palette"
        caption={showCaptions ? "Command palette" : undefined}
        icon={Cmd}
        click={() => run("palette")}
      />
    ),
  };
  const toolButtons = rail.toolbar.map((key) => buttons[key]);
  const pivot = rail.toolbar.filter((key) => key !== "Chat" && key !== "Search").length;
  const manage = () => {
    managing.current = true;
    run("workspace");
  };
  const picker = list.ordered.length > 1 && (
    <label className="tab-picker flex items-center gap-1.5">
      {compact && !titlePicker && <span>Tabs</span>}
      {list.ordered.length}
      {(!compact || titlePicker) && " tabs"}
      <ChevronDown size={13} aria-hidden="true" />
      <select
        aria-label="All tabs"
        title={`Show all ${list.ordered.length} tabs in ${space.name}`}
        value={space.active}
        onChange={(e) => send("select", e.target.value)}
      >
        {list.ordered.map((item, index) => (
          <option key={item.id} value={item.id}>
            {index + 1}. {compactNames.get(item.id)?.title ?? (tabTitle(item) || item.url)}
            {item.pinned && " · Pinned"}
            {item.asleep && " · Asleep"}
          </option>
        ))}
      </select>
    </label>
  );
  const strip = (
    <Strip
      split={s.split}
      list={list}
      undo={undo}
      space={space}
      collapsed={compact}
      horizontal={horizontal}
      compactNames={compactNames}
      activity={horizontal || compact ? activity : undefined}
    />
  );
  const order = compact || revealed ? sidebarGroups : (rail.groups ?? sidebarGroups);
  const hiddenTasks = !order.includes("Agent tasks");
  const lists = {
    "Tab list": <div className="sidebar-list">{strip}</div>,
    "New tab button": !compact && (
      <button
        className="sidebar-action"
        type="button"
        aria-label="New tab"
        onClick={() => run("new")}
      >
        <Plus size={16} />
        New tab<kbd className="ml-auto">⌘T</kbd>
      </button>
    ),
    "Bookmark list": sidebarBar && bookmarkBar,
    "Agent tasks": (
      <>
        {visible && !compact && (
          <div className="agent-section-heading">
            <button
              type="button"
              className="agent-link"
              aria-current={tab.url === "browzer://agents/" && !stage ? "page" : undefined}
              data-waiting={waiting > 0}
              onClick={agents}
              title={agentLabel}
            >
              <span className="flex items-center gap-2">
                <Activity size={16} />
                <strong>Agents</strong>
                {unread > 0 && <small className="ml-auto">{unread} unread</small>}
              </span>
              <small className="block">
                {summary.split(" · ").map((count, i) => (
                  <Fragment key={count}>
                    {i > 0 && " · "}
                    <span className="whitespace-nowrap">{count}</span>
                  </Fragment>
                ))}
              </small>
            </button>
            {!!groups.length && (
              <button
                type="button"
                className="icon"
                aria-expanded={tasksOpen}
                title={tasksOpen ? "Hide agent tabs" : "Show agent tabs"}
                aria-label={tasksOpen ? "Hide agent tabs" : "Show agent tabs"}
                onClick={() => setShowTasks(!tasksOpen)}
              >
                {tasksOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              </button>
            )}
          </div>
        )}
        {compact && groups.some((group) => group.tabs.length) && (
          <span className="rail-task-label" aria-hidden="true">
            Tasks
          </span>
        )}
        {tasksOpen && !!groups.length && (
          <AgentGroups
            groups={groups}
            positions={agentPositions}
            selected={selected}
            watch={(id) => {
              select(id, true);
              if (tab.url !== "browzer://agents/") run("agents");
            }}
          />
        )}
      </>
    ),
  };
  return (
    <div
      className="shell"
      data-colour={space.colour}
      data-theme={s.private ? "dark" : look.scheme}
      data-layout={horizontal ? "horizontal" : "vertical"}
      data-side={rail.tabs}
      data-chat={rail.chat}
      data-no-rail={hideRail}
      data-no-tools={hideToolbar}
      data-reduced={options.reduceMotion}
      data-opaque={options.opaque}
      data-density={rail.density}
      data-contrast={options.contrast}
      data-motion={!!look.chosen?.motion && !s.private && !options.reduceMotion}
      data-agent-minimal={s.prefs.agentAppearance?.minimal}
      style={surface(options, look.chosen, rail, s.private, dark, host)}
      data-private={s.private}
      data-compact={compact}
    >
      {hideRail ? (
        !horizontal && rail.autoHide && !rail.hideSidebar ? (
          <button
            type="button"
            className="reveal-rail"
            aria-label="Reveal sidebar"
            onPointerEnter={() => hover(true)}
            onClick={() => reveal(true)}
          />
        ) : null
      ) : horizontal ? (
        <div className="horizontal drag">
          <Workspaces s={s} space={space} manage={manage} />
          {strip}
          {plus}
          {picker}
        </div>
      ) : (
        <aside
          className="rail"
          onPointerLeave={(e) => {
            if (!e.currentTarget.contains(document.activeElement)) hover(false);
          }}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget) && !e.currentTarget.matches(":hover"))
              hover(false);
          }}
        >
          {!compact && <SidebarResize state={s} />}
          <nav className="sections drag" aria-label="Browser sections">
            <Icon
              label={
                compactPanel && chat
                  ? "Widen the window or close chat to expand the sidebar"
                  : "Toggle sidebar"
              }
              disabled={compactPanel && chat}
              icon={PanelLeft}
              click={() => {
                if (compactPanel) setPanel(false);
                if (!compactPanel || s.collapsed) run("sidebar");
              }}
            />
            {visible && compact && (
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
            {!compact &&
              rail.sections
                .filter((key) => !s.private || key !== "History")
                .map((key) => (
                  <Icon
                    key={key}
                    label={key}
                    icon={sectionIcons[key]}
                    active={tab.url === "browzer://" + sectionCommands[key] + "/"}
                    click={() => run(sectionCommands[key])}
                  />
                ))}
          </nav>
          <Workspaces s={s} space={space} manage={manage} compact={compact} />
          {compact && !titlePicker && picker}
          {sideAddress && addressBar}
          <fieldset
            aria-label="Sidebar"
            className="sidebar-lists"
            onPointerOver={(event) => identify(event.target)}
            onPointerLeave={(event) => {
              const focused = document.activeElement;
              identify(event.currentTarget.contains(focused) ? focused : null);
            }}
            onFocus={(event) => identify(event.target)}
            onBlur={() => setRailTarget("")}
          >
            {order.map((key) => (
              <Fragment key={key}>{lists[key]}</Fragment>
            ))}
          </fieldset>
          <footer>
            {compact && plus}
            <button
              type="button"
              className="sidebar-action"
              title="Settings"
              aria-label="Settings"
              data-active={tab.url === "browzer://settings/"}
              onClick={() => run("settings")}
            >
              <Settings2 size={16} />
              {!compact && (
                <>
                  Settings<kbd className="ml-auto">⌘,</kbd>
                </>
              )}
            </button>
          </footer>
        </aside>
      )}
      <div
        className="body"
        data-inline-find={inlineFind}
        onPointerMove={
          // The pointer can leave the reveal button before its replacement receives pointerenter.
          hoverRail
            ? () => {
                if (!document.activeElement?.closest(".rail")) hover(false);
              }
            : undefined
        }
      >
        <header
          ref={toolbar}
          className="drag"
          data-stacked={(!sideAddress || editingSidebar) && !hideToolbar && narrowToolbar}
        >
          {(hideRail ||
            hideToolbar ||
            revealed ||
            (!horizontal && order.length < sidebarGroups.length)) && (
            <Icon
              label={revealed ? "Hide browser controls" : "Show browser controls"}
              icon={PanelLeft}
              click={() => reveal((v) => !v)}
            />
          )}
          {!hideToolbar && toolButtons.slice(0, pivot)}
          {s.private && <span className="private">Private</span>}
          {!sideAddress && !hideToolbar && addressBar}
          {sideAddress &&
            !hideToolbar &&
            (editingSidebar ? (
              <div ref={editorSlot} className="address" aria-hidden="true" />
            ) : (
              <div className="flex-1" />
            ))}
          {visible &&
            (hideRail || hiddenTasks || horizontal || (waiting > 0 && (compact || stage))) && (
              <button
                type="button"
                className="agent-badge flex items-center gap-1"
                title={agentLabel}
                aria-label={agentLabel}
                onClick={agents}
              >
                {waiting ? (
                  <>
                    <Activity size={15} />
                    <strong>{waiting}</strong>
                    {!narrow && (waiting === 1 ? "task needs you" : "tasks need you")}
                  </>
                ) : (
                  <AgentIcon status={activity} />
                )}
                {(horizontal || hiddenTasks) && unread > 0 && (
                  <small>
                    {waiting ? "· " : ""}
                    {unread} unread
                  </small>
                )}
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
          {!hideToolbar && toolButtons.slice(pivot)}
          {hideToolbar && (
            <button
              type="button"
              className="truncate flex-1 text-left"
              title="Edit address (⌘L)"
              aria-keyshortcuts="Meta+L"
              aria-description="Edit address"
              onClick={() => run("address")}
            >
              {host || tabTitle(tab)}
            </button>
          )}
          {(hideRail || hiddenTasks) && visible && (
            <Icon label="Stop all agents" icon={CircleStop} click={() => run("stopAgents")} />
          )}
          <Icon label="Browser menu" icon={Ellipsis} click={() => run("menu")} />
          {inlineBookmarks && bookmarkBar}
          {prompt && !editing && (
            <PromptTray
              key={`${prompt.id}-${fullPrompt}`}
              prompt={prompt}
              fullWidth={fullPrompt}
              privateMode={s.private}
            />
          )}
        </header>
        {message?.id === tab.id && !prompt && !editing && !s.fill && !s.login && (
          <div role="status" className="tray justify-center border-b border-(--edge) bg-(--tint)">
            <Info size={15} className="shrink-0" aria-hidden="true" />
            <span className="min-w-0 wrap-anywhere">{message.text}</span>
          </div>
        )}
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
                <kbd>Esc</kbd>
              </div>
              {results}
              {(limit > 1 || (limit === 1 && index < 0)) && (
                <div className="palette-footer">
                  {limit > 1 && (
                    <span title="Page Up and Page Down move by one page">
                      <kbd>↑</kbd> <kbd>↓</kbd> Navigate
                    </span>
                  )}
                  <span>
                    <kbd>↵</kbd> {index < 0 ? "Search or open" : "Select"}
                  </span>
                  <span className="ml-auto tabular-nums">
                    {index < 0 ? `${limit} results` : `${index + 1} of ${limit}`}
                  </span>
                </div>
              )}
            </section>
          </div>
        ) : (
          limit > 0 && results
        )}
        {titlePicker && (
          <div className="tab-context bar">
            {picker}
            {agentTarget ? <Activity size={14} /> : <PanelsTopLeft size={14} />}
            <bdi className="truncate" title={railTitle}>
              {railTitle}
            </bdi>
          </div>
        )}
        {!hideToolbar && !sidebarBar && !inlineBookmarks && bookmarkBar}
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
        {workspaceOpen && (
          <WorkspaceDialog close={dismiss}>
            {mode === "manage" ? (
              <ManageSpaces key={space.id} s={s} close={dismiss} />
            ) : (
              <SpaceForm privateMode={s.private} close={dismiss} />
            )}
          </WorkspaceDialog>
        )}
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
              aria-label={s.prefs.reader.serif ? "Serif type" : "Sans serif type"}
              title={s.prefs.reader.serif ? "Switch to sans serif" : "Switch to serif"}
              className="secondary"
              aria-pressed={s.prefs.reader.serif}
              onClick={() => send("reading", { ...s.prefs.reader, serif: !s.prefs.reader.serif })}
            >
              {s.prefs.reader.serif ? "Serif" : "Sans"}
            </button>
          </div>
        )}
        {mode === "find" && !localFind && (
          <search className="find-bar" aria-label="Page matches">
            <Search size={15} className="subtle" aria-hidden="true" />
            <input
              className="field min-w-0"
              ref={field}
              aria-label="Find in page"
              title="Enter for next match · Shift+Enter for previous"
              aria-description="Enter finds the next match. Shift+Enter finds the previous match."
              aria-describedby="find-count"
              autoComplete="off"
              spellCheck={false}
              placeholder="Find in page"
              value={needle}
              maxLength={1024}
              onChange={(e) => find(e.target.value)}
              onKeyDown={(e) => {
                if (canAdvance && e.key === "Enter" && !e.nativeEvent.isComposing)
                  send("find", needle, e.shiftKey ? "previous" : "next");
              }}
            />
            <small
              id="find-count"
              role="status"
              className="shrink-0 tabular-nums"
              data-empty={noMatches}
              aria-atomic="true"
            >
              {findCount(needle, s.findResult)}
            </small>
            <Icon
              label="Previous match"
              icon={ChevronUp}
              disabled={!canAdvance}
              click={() => run("findPrevious")}
            />
            <Icon
              label="Next match"
              icon={ChevronDown}
              disabled={!canAdvance}
              click={() => run("findNext")}
            />
            <Icon label="Close find" icon={X} click={dismiss} />
          </search>
        )}
        <div
          className="page-split"
          style={{ "--chat-width": chat ? `${dockSize}px` : "0px" } as React.CSSProperties}
        >
          <main ref={content} className={s.peek ? "relative" : undefined}>
            {still?.src && still.id === tab.id && still.url === tab.url && (
              <img className="palette-still" alt="" src={still.src} />
            )}
            <AgentContext.Provider value={s.prefs.agentAppearance}>
              <WatchContext.Provider
                value={
                  s.private
                    ? null
                    : { selected, select, stage, panel, setPanel, frame, setFrame, narrow, clipped }
                }
              >
                {s.peek ? (
                  <>
                    {backdrop && (
                      <img className="palette-still object-cover" src={backdrop} alt="" />
                    )}
                    <Peek
                      state={s}
                      page={s.peek}
                      width={width}
                      canSplit={
                        typeof addPane(
                          pair,
                          tab.id,
                          s.peek.id,
                          "right",
                          width,
                          height,
                          s.peek.id,
                        ) !== "string"
                      }
                    />
                  </>
                ) : handles.length ? (
                  // Keep drafts mounted without taking layout space from the native still.
                  <div
                    className="panes"
                    inert={overlay}
                    style={overlay && !internal(tab.url) ? { display: "none" } : undefined}
                  >
                    {Array.from(panes, ([id, rect]) => {
                      const pane = space.tabs.find((t) => t.id === id);
                      if (!pane) return null;
                      const activate = () => pane !== tab && send("select", id);
                      return (
                        <section
                          key={id}
                          className="pane"
                          aria-label={tabTitle(pane)}
                          data-active={pane === tab}
                          style={rect}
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
                      );
                    })}
                    {handles.map((handle, i) => (
                      <Divider key={handle.id} handle={handle} root={i === 0} />
                    ))}
                  </div>
                ) : (
                  <Library key={tab.id + tab.url} state={s} tab={tab} />
                )}
              </WatchContext.Provider>
            </AgentContext.Provider>
          </main>
          {chat && (
            <ChatDock
              reply={reply}
              review={agents}
              waiting={waiting}
              prefs={s.prefs}
              left={rail.chat === "Left"}
              width={dockSize}
              available={splitWidth}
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
