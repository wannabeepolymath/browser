import {
  ArrowDown,
  ArrowDownLeft,
  ArrowLeft,
  ArrowUp,
  BookmarkPlus,
  Check,
  ChevronRight,
  CircleStop,
  ExternalLink,
  FilePen,
  FileText,
  FolderOpen,
  History,
  Info,
  MessageSquare,
  Paperclip,
  RotateCw,
  Square,
  SquarePen,
  Terminal,
  TextSelect,
  Trash2,
  TriangleAlert,
  Wrench,
  X,
} from "lucide-react";
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { agentBadge } from "./agent-appearance";
import { AgentGlyph, panelAttributes } from "./agent-controls";
import type { ChatState } from "./chat/host";
import { chatSelection } from "./contract";
import { chatWidth, type Preferences } from "./model";
import { type Draft, type SavedRow, draft as taskDraft } from "./saved-tasks";
import { Icon, send, useArming } from "./ui";

export type ChatReply = {
  folder: string;
  sent: number;
  text: string;
  attached: string | undefined;
  skipMemory: boolean;
};
type Context = {
  reply?: React.RefObject<ChatReply | undefined>;
  close: () => void;
  review: () => void;
  waiting: number;
  prefs: Preferences;
};
type Props = Context & {
  left?: boolean;
  width: number;
  available: number;
  resize: (width: number) => void;
};
export const defaultChatWidth = 384;

export function ChatDock({ left, width, available, resize, close, ...context }: Props) {
  const [chat, setChat] = useState<ChatState>();
  const dock = useRef<HTMLElement>(null);
  const [short, setShort] = useState(false);
  useLayoutEffect(() => {
    const node = dock.current;
    if (!node) return;
    const observer = new ResizeObserver(() => setShort(node.clientHeight <= 460));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => window.browzer.chat(setChat), []);
  const drag = useRef(0);
  return (
    <aside
      ref={dock}
      className="chat-dock [--text-xs:var(--detail-size)]"
      aria-label="Agent chat"
      {...panelAttributes(context.prefs.agentAppearance)}
    >
      <hr
        className="chat-resize"
        aria-label="Resize chat"
        aria-orientation="vertical"
        tabIndex={0}
        aria-valuenow={width}
        aria-valuetext={`${width} pixels`}
        title="Drag or use ← and → to resize chat. Double-click or press Enter to reset."
        aria-keyshortcuts="ArrowLeft ArrowRight Enter"
        aria-valuemin={320}
        aria-valuemax={Math.max(320, Math.floor(available / 2))}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = (left ? -1 : 1) * e.clientX + width;
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId))
            resize(chatWidth(drag.current - (left ? -1 : 1) * e.clientX, available));
        }}
        onDoubleClick={() => resize(defaultChatWidth)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            resize(defaultChatWidth);
          } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            resize(
              chatWidth(width + (left ? -1 : 1) * (e.key === "ArrowLeft" ? 16 : -16), available),
            );
          }
        }}
      />
      {chat?.status === "private" ? (
        <div className="flex items-center gap-2 p-4">
          <p>Chat with agents is unavailable in private windows.</p>
          <Icon label="Close chat" icon={X} click={close} />
        </div>
      ) : chat ? (
        <Conversation chat={chat} close={close} short={short} {...context} />
      ) : (
        <p className="subtle p-4" role="status">
          Checking for agents…
        </p>
      )}
    </aside>
  );
}

export function Conversation({
  chat,
  short,
  reply,
  close,
  waiting,
  review,
  prefs,
}: Context & { chat: ChatState; short?: boolean }) {
  const codex = chat.agents.find((a) => a.agent === "codex");
  const claude = chat.agents.find((a) => a.agent === "claude" && a.status !== "missing");
  const setup =
    !codex || codex.status === "missing"
      ? {
          status: "Not installed",
          title: "Install the Codex CLI",
          detail: "Install Codex on this Mac, then return here and select Retry.",
          guide: "Install guide",
        }
      : codex.status === "unsupported"
        ? {
            status: "Unsupported version",
            title: "Update the Codex CLI",
            detail: `Found ${codex.version ?? "an unknown version"}. Update to ${chat.minimum} or later, then select Retry.`,
            guide: "Update guide",
          }
        : chat.status === "signedOut" || codex.auth === "signedOut"
          ? {
              status: "Signed out",
              title: "Sign in to Codex",
              detail:
                "Run this command in Terminal. After signing in, return here and select Retry.",
              guide: "Sign-in help",
              command: "codex login",
            }
          : null;
  const { status, folder, nextFolder, items, tools } = chat;
  const onboarding =
    (!!setup || !folder) && !items.length && !chat.permissions.length && status !== "starting";
  const differentFolder = nextFolder && nextFolder !== folder;
  const working = status === "running" || status === "stopping";
  const lastPrompt = items.findLastIndex((item) => item.type === "user");
  const canSave = !working && !chat.reading && !chat.permissions.length;
  const ready = status === "ready" && !chat.reading;
  const busy = (working || chat.reading) && !chat.permissions.length;
  const live = ready || working || chat.reading;
  // The host keeps running while the dock is closed. A send can finish in that interval.
  const previous = reply?.current;
  const initial =
    live && previous?.folder === folder && previous.sent === chat.sent ? previous : undefined;
  const [attached, attach] = useState(initial?.attached);
  const page = attached && chat.page?.key === attached ? chat.page : undefined;
  const canAttach = ready && !!chat.page && !page;
  const changed = attached && !page;
  const [draft, write] = useState(initial?.text ?? "");
  const starter = ready && !items.length && !draft && !attached;
  const [skipMemory, skip] = useState(initial?.skipMemory ?? false);
  const [saving, setSaving] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [details, setDetails] = useState(false);
  const collapsible =
    short &&
    ready &&
    folder &&
    !setup &&
    !chat.permissions.length &&
    !chat.historyError &&
    !chat.memoryDeleted &&
    !saved &&
    !changed &&
    (!tools || tools.status === "connected");
  const condensed = !!collapsible && !details;
  const sharing = canAttach && (
    <p className="subtle">
      Choose a page prompt to draft a message. Send includes the title, site and path, plus selected
      text or page text if nothing is selected.
    </p>
  );
  const lastSent = useRef(chat.sent);
  useLayoutEffect(() => {
    if (lastSent.current !== chat.sent) {
      lastSent.current = chat.sent;
      write("");
      attach(undefined);
      skip(false);
      if (reply) reply.current = undefined;
    } else if (reply) {
      reply.current =
        live && (draft || attached || skipMemory)
          ? { text: draft, attached, skipMemory, sent: chat.sent, folder }
          : undefined;
    }
  }, [chat.sent, live, draft, attached, skipMemory, folder, reply]);
  const field = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLElement>(null);
  const heading = useRef<HTMLDivElement>(null);
  const returnTo = useRef({ top: 0, taskIndex: -1 });
  const panel = canSave && (!!chat.history || saving !== undefined);
  const wasInPanel = useRef(panel);
  const follow = useRef(true);
  const [earlier, readingEarlier] = useState(false);
  const [above, setAbove] = useState(false);
  const focus = useRef(true);
  // Setup and new chats can replace a scrolled conversation. Start at the
  // explanation, preserving manual scrolling until the content changes.
  const step = onboarding
    ? (setup?.status ?? "folder")
    : starter
      ? canAttach
        ? "page-prompts"
        : "project-prompts"
      : undefined;
  useLayoutEffect(() => {
    if (step && log.current) {
      log.current.scrollTop = 0;
      follow.current = true;
      readingEarlier(false);
    }
  }, [step]);
  useLayoutEffect(() => {
    const node = log.current;
    if (node && wasInPanel.current) {
      const { top, taskIndex } = returnTo.current;
      node.scrollTop = top;
      const task = node.querySelectorAll<HTMLButtonElement>("[data-save-task]")[taskIndex];
      const history = heading.current?.querySelector<HTMLButtonElement>(
        'button[aria-label="Chat history"]:enabled',
      );
      (
        task ??
        history ??
        heading.current?.querySelector<HTMLButtonElement>("button:enabled")
      )?.focus({
        preventScroll: true,
      });
      focus.current = false;
    } else if (ready && focus.current && !panel) {
      field.current?.focus({ preventScroll: true });
      field.current?.setSelectionRange(draft.length, draft.length);
      focus.current = false;
    }
    wasInPanel.current = panel;
    if (node && follow.current && !onboarding && !starter) node.scrollTop = node.scrollHeight;
  });
  useLayoutEffect(() => {
    const node = log.current;
    if (!node || panel || onboarding || starter) return;
    // A resize can reveal the last line without changing the scroll offset.
    const observer = new ResizeObserver(() => {
      if (follow.current) node.scrollTop = node.scrollHeight;
      if (node.scrollHeight - node.scrollTop - node.clientHeight < 2) {
        follow.current = true;
        readingEarlier(false);
        setAbove(node.scrollTop > 1);
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [panel, onboarding, starter]);
  // Only reveal a focused draft when its geometry changes. Streaming replies
  // must leave a reader's scroll position alone.
  useLayoutEffect(() => {
    const input = field.current;
    const compose = input?.parentElement;
    const dock = input?.closest(".chat-dock");
    if (!input || !compose || !dock || panel || !ready) return;
    const reveal = () => {
      if (input === document.activeElement && dock.scrollHeight > dock.clientHeight) {
        compose.scrollIntoView({ block: "nearest" });
      }
    };
    const observer = new ResizeObserver(reveal);
    observer.observe(dock);
    observer.observe(compose);
    // Attaching a page can move the composer without changing its size.
    const preview = attached && dock.querySelector(".chat-attachment");
    if (preview) observer.observe(preview);
    input.addEventListener("focus", reveal);
    return () => {
      input.removeEventListener("focus", reveal);
      observer.disconnect();
    };
  }, [ready, panel, attached]);
  const name = (path: string) => path.split("/").at(-1) || "/";
  function saveTask(text: string, button: HTMLButtonElement) {
    const node = log.current;
    if (node) {
      const taskIndex = Array.from(node.querySelectorAll("[data-save-task]")).indexOf(button);
      returnTo.current = { top: node.scrollTop, taskIndex };
    }
    setSaving(text);
  }
  async function start() {
    const cwd = (folder && nextFolder) || (await window.browzer.chooseChatFolder());
    if (!cwd) return;
    if (ready) send("chat", "close");
    setSaved(false);
    send("chat", "start", cwd);
    write("");
    attach(undefined);
    skip(false);
    focus.current = true;
    follow.current = true;
    readingEarlier(false);
  }
  function setAttachment(key?: string) {
    attach(key);
    field.current?.focus();
  }
  function submit() {
    if (!ready || !draft.trim() || changed) return;
    if (skipMemory || !chat.memoryCount) send("chat", "send", draft, attached, "skipMemory");
    else if (attached) send("chat", "send", draft, attached);
    else send("chat", "send", draft);
  }
  function suggestion(text: string, Graphic: typeof FolderOpen, withPage = false) {
    if (withPage && !canAttach) return null;

    return (
      <button
        type="button"
        className="flex w-full items-center gap-2 border border-(--edge) px-3 py-2 text-left wrap-normal"
        onClick={() => {
          write(text);
          if (withPage) attach(chat.page?.key);
          focus.current = true;
        }}
      >
        <Graphic size={14} className="text-(--accent)" />
        {text}
        <ArrowDownLeft size={14} className="subtle ml-auto shrink-0" aria-hidden="true" />
      </button>
    );
  }
  const idle =
    status === "starting"
      ? "Starting…"
      : status === "closed"
        ? "Stopped"
        : folder
          ? "Ready"
          : "Choose a folder";
  const progress =
    status === "stopping" ? "Stopping…" : chat.permissions.length ? "Needs approval" : "Working";
  const label = chat.reading ? "Reading page…" : working ? progress : idle;
  const hint = folder ? "Start a conversation" : "Choose a folder to chat";
  const action = chat.reading || working || status === "starting" ? label : hint;
  const dismiss = () => send("prefs", { ...prefs, chatNoticeDismissed: true });
  const notice = !prefs.chatNoticeDismissed && (
    <div
      className={`chat-notice subtle flex items-start gap-2 text-xs leading-normal ${onboarding ? "" : "mx-4 mt-2"}`}
    >
      <p>
        Browzer reviews browser actions. Codex handles file and terminal access. Pages can contain
        misleading instructions.
      </p>
      <Icon label="Dismiss notice" icon={X} click={dismiss} />
    </div>
  );
  const last = items.findLast((i) => i.type === "assistant");
  const first = items.find((i) => i.type === "user");
  const title =
    !setup && folder
      ? (first?.type === "user" && first.text.trim().slice(0, 100)) ||
        (items.length ? "Conversation" : "New conversation")
      : undefined;
  const titleLines = chat.permissions.length
    ? "line-clamp-1"
    : "line-clamp-1 [@media(min-height:720px)]:line-clamp-2";
  if (chat.history && canSave)
    return <HistoryPanel history={chat.history} error={chat.historyError} close={close} />;
  if (saving !== undefined && canSave)
    return (
      <>
        <div className="panel-heading flex items-center gap-2">
          Save as task
          <span className="ml-auto">
            <Icon label="Close chat" icon={X} click={close} />
          </span>
        </div>
        <div className="flex-1 overflow-auto p-4">
          <TaskForm
            instructions={saving}
            close={(success) => {
              setSaving(undefined);
              setSaved(success);
            }}
          />
        </div>
      </>
    );
  return (
    <>
      <div
        className="panel-heading flex flex-wrap items-center gap-x-1.5"
        ref={heading}
        data-condensed={condensed}
      >
        <AgentGlyph badge={agentBadge(prefs.agentAppearance, "chat")} fallback={MessageSquare} />
        <div className="min-w-0 flex-1" hidden={condensed && !!first}>
          {title && !first && (
            <bdi data-conversation-title="" className={`text-[13px] ${titleLines}`} title={title}>
              {condensed && !items.length ? "Chat" : title}
            </bdi>
          )}
          <div
            hidden={condensed}
            className={`flex items-baseline gap-x-1.5 ${onboarding ? "flex-wrap" : ""} ${title && !first ? "subtle text-xs font-normal" : ""}`}
          >
            <span
              className="truncate"
              title={codex?.version ? `Codex ${codex.version}` : undefined}
            >
              {first && title ? "Codex chat" : "Codex"}
            </span>
            <span className="subtle ml-auto text-xs font-normal" role="status">
              {setup?.status ?? label}
            </span>
          </div>
        </div>
        {collapsible && (
          <button
            type="button"
            className="flex min-h-[30px] items-center gap-1 px-1 text-xs"
            aria-label={`Chat details · ${name(folder)}${waiting ? ` · ${waiting} waiting` : ""}`}
            aria-expanded={details}
            title={`Chat details · ${folder}`}
            onClick={() => setDetails(!details)}
          >
            {details ? "Less" : "Details"}
            {waiting > 0 && (
              <span className="rounded bg-(--tint) px-1 text-(--attention)">{waiting}</span>
            )}
          </button>
        )}
        <Icon
          label="Chat history"
          icon={History}
          disabled={!canSave}
          click={() => {
            returnTo.current = { top: log.current?.scrollTop ?? 0, taskIndex: -1 };
            send("chat", "history");
          }}
        />
        {folder && (
          <Icon
            label="New conversation"
            icon={SquarePen}
            disabled={!!setup || working || chat.reading || status === "starting"}
            click={start}
          />
        )}
        <Icon label="Close chat" icon={X} click={close} />
        {title && first && above && (
          <button
            type="button"
            className="flex min-h-6 w-full items-center gap-2 text-left"
            title={title}
            aria-label={`Jump to start of conversation · ${title}`}
            onClick={() => {
              const node = log.current;
              if (!node) return;
              node.scrollTop = 0;
              node.focus();
            }}
          >
            <bdi data-conversation-title="" className={`min-w-0 wrap-anywhere ${titleLines}`}>
              {title}
            </bdi>
            <ArrowUp className="subtle ml-auto shrink-0" size={14} aria-hidden="true" />
          </button>
        )}
        {/* Keep the jump row's dimensions at the start of a scrollable transcript. */}
        {title && first && !above && (condensed || earlier) && (
          <bdi
            data-conversation-title=""
            className={`w-full min-h-6 wrap-anywhere ${condensed ? "" : "pr-[calc(14px+0.5rem)]"} ${titleLines}`}
            title={title}
          >
            {title}
          </bdi>
        )}
      </div>
      <div className="chat-meta" hidden={condensed}>
        {chat.historyError && (
          <p className="warning mx-4" role="status">
            {chat.historyError}
          </p>
        )}
        {(chat.savingHistory !== undefined || tools) && (
          <div className="subtle mx-4 mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            {chat.savingHistory !== undefined && (
              <span>
                {chat.savingHistory ? "Chat history on this Mac" : "This chat won’t be saved."}
              </span>
            )}
            {tools?.status === "connected" && (
              <span className="flex items-center gap-1">
                <Wrench size={12} aria-hidden="true" />
                {tools.count} browser {tools.count === 1 ? "tool" : "tools"} connected
              </span>
            )}
            {tools && tools.status !== "connected" && (
              <span role="status" className="warning">
                Browser tools unavailable · Chat still works
              </span>
            )}
          </div>
        )}
        {folder && (
          <button
            className="flex items-center gap-2 mx-2 px-2 py-2 text-left"
            type="button"
            title={differentFolder ? `${folder}\nNext chat · ${nextFolder}` : folder}
            aria-label="Change folder for next conversation"
            aria-description={`Current folder: ${folder}. Next conversation: ${nextFolder || "Choose a folder"}.`}
            onClick={() => window.browzer.chooseChatFolder()}
          >
            <FolderOpen size={14} />
            <span className="truncate font-medium">{name(folder)}</span>
            <span className="subtle ml-auto max-w-3/5 shrink-0 truncate text-xs">
              {differentFolder ? `Next chat · ${name(nextFolder)}` : "Change for next chat"}
            </span>
          </button>
        )}
        {waiting > 0 && (
          <button
            type="button"
            className="chat-review mx-4 my-1 flex flex-wrap items-center justify-between gap-2 text-xs"
            onClick={review}
          >
            <span className="font-semibold">
              {waiting} {waiting === 1 ? "task needs you" : "tasks need you"}
            </span>
            <span className="flex items-center gap-1">
              <span>Review in Agents</span>
              <ChevronRight size={14} aria-hidden="true" />
            </span>
          </button>
        )}
      </div>
      <div className="chat-viewport flex-1">
        <section
          className="chat-log select-text overflow-auto px-4 py-3 space-y-2.5 leading-normal border-t border-(--edge)"
          aria-label="Conversation"
          tabIndex={items.length || onboarding || starter ? 0 : -1}
          data-align-end={
            !!items.length && !setup && (status === "ready" || working) && !chat.permissions.length
          }
          data-starter={starter}
          ref={log}
          onScroll={({ currentTarget: n }) => {
            setAbove(n.scrollTop > 1);
            if (onboarding || starter) return;
            follow.current = n.scrollHeight - n.scrollTop - n.clientHeight < 2;
            readingEarlier(!follow.current);
          }}
        >
          {setup && (
            <div className="chat-setup" key={setup.status}>
              <strong className="text-[15px]">{setup.title}</strong>
              <p className="subtle">{setup.detail}</p>
              {setup.command && <SetupCommand command={setup.command} />}
              <div className="flex flex-wrap gap-2">
                <SetupGuide label={setup.guide} signIn={!!setup.command} />
                <button
                  className="secondary flex items-center gap-2"
                  type="button"
                  onClick={() => send("chat", "retry")}
                >
                  <RotateCw size={14} />
                  Retry
                </button>
              </div>
            </div>
          )}
          {!setup && !folder && status !== "starting" && (
            <div className="chat-setup">
              <strong className="text-[15px]">Where should Codex work?</strong>
              <p className="subtle">Choose the project folder for this conversation.</p>
              <button type="button" className="primary flex items-center gap-2" onClick={start}>
                <FolderOpen size={15} />
                Choose folder
              </button>
            </div>
          )}
          {onboarding && notice}
          {claude && !folder && (
            <div className="chat-other subtle flex flex-wrap items-baseline gap-x-2">
              <span>Claude Code {claude.version}</span>
              <span>Detected — chat support is not available yet</span>
            </div>
          )}
          {starter && (
            <>
              {condensed && sharing ? (
                <details className="chat-sharing">
                  <summary>
                    <strong>Draft a message</strong> · What’s shared?
                  </summary>
                  {sharing}
                </details>
              ) : (
                <div className="space-y-1">
                  <strong className="text-[15px]">Start a conversation</strong>
                  {sharing || (
                    <p className="subtle">
                      Choose a prompt to draft a message. Open a webpage to attach it or share
                      selected text.
                    </p>
                  )}
                </div>
              )}
              <div className="space-y-2">
                {suggestion("Summarise this page", FileText, true)}
                {suggestion("Explain the selected text", TextSelect, true)}
                {suggestion("What does this project do?", FolderOpen)}
              </div>
            </>
          )}
          {items.map((item, index) => (
            <Fragment
              key={item.type === "activity" ? `${item.turnId}-${item.id}` : `${item.at}-${index}`}
            >
              <Entry
                item={item}
                earlier={index < lastPrompt}
                save={canSave ? saveTask : undefined}
              />
              {item.interrupted && (
                <p className="flex items-center gap-2 text-xs font-medium text-(--attention)">
                  <CircleStop size={14} aria-hidden="true" />
                  Response stopped
                </p>
              )}
            </Fragment>
          ))}
          {chat.permissions.map((p) => (
            <Request key={p.requestId} request={p} />
          ))}
          {!setup && !changed && chat.message && chat.message !== "Stopped" && (
            <p role="status" className="warning">
              {chat.message}
            </p>
          )}
          <div className="sr-only" aria-live="polite">
            {ready && last && "text" in last ? last.text : ""}
          </div>
        </section>
      </div>
      {earlier && items.length > 0 && (
        <button
          type="button"
          className="mx-auto flex min-h-[30px] shrink-0 items-center gap-1 px-3 text-xs text-(--accent)"
          onClick={() => {
            const node = log.current;
            if (!node) return;
            follow.current = true;
            readingEarlier(false);
            if (ready) field.current?.focus();
            else node.focus();
          }}
        >
          <ArrowDown size={14} aria-hidden="true" /> Jump to latest
        </button>
      )}
      <div className="chat-options" key={attached || ""} data-condensed={condensed}>
        {saved && (
          <div className="mx-4 flex flex-wrap items-center gap-2 text-xs">
            <p role="status" className="subtle mr-auto">
              Task saved in Agents.
            </p>
            <button
              type="button"
              className="link"
              onClick={() => {
                setSaved(false);
                review();
              }}
            >
              View in Agents
            </button>
            <Icon label="Dismiss" icon={X} click={() => setSaved(false)} />
          </div>
        )}
        {!onboarding && !condensed && notice}
        {chat.memoryDeleted && (
          <div className="mx-4 mt-3 flex items-center gap-2 text-xs subtle" role="status">
            This chat may have seen deleted entries.
            <button
              className="secondary ml-auto shrink-0"
              type="button"
              disabled={!ready}
              onClick={start}
            >
              New conversation
            </button>
          </div>
        )}
        {!setup && status === "closed" && folder && (
          <button
            type="button"
            className="secondary mx-4 mt-2 flex items-center justify-center gap-2"
            onClick={start}
          >
            <SquarePen size={15} aria-hidden="true" /> Start a new conversation
          </button>
        )}
        {chat.models.length > 0 ? (
          <ModelControls
            models={chat.models}
            prefs={prefs}
            ready={ready}
            condensed={condensed}
            recovering={!!changed}
          />
        ) : (
          (status === "ready" || working) &&
          (prefs.chatModel || prefs.chatEffort) && (
            <p role="status" className="mx-4 mt-2 flex items-center gap-2 text-xs subtle">
              <Info size={14} aria-hidden="true" />
              Using Codex defaults · Model list unavailable
            </p>
          )
        )}
        {chat.memoryCount > 0 && (
          <label
            className="mx-4 mt-2 flex min-h-6 items-center gap-2 text-xs subtle"
            title="Include memory with this message"
          >
            <input
              type="checkbox"
              checked={!skipMemory}
              disabled={!ready}
              onChange={(e) => skip(!e.target.checked)}
            />
            {condensed ? "Memory" : `Include memory · ${chat.memoryCount}`}
          </label>
        )}
      </div>
      {page ? (
        <div className="chat-attachment mx-4 mt-2 flex shrink-0 items-center gap-2 rounded-(--control-radius) bg-(--tint) pl-2 text-xs">
          {page.icon && <img src={page.icon} alt="" width="14" height="14" className="shrink-0" />}
          <span className="min-w-0 flex-1 py-1">
            <bdi className="block truncate font-medium" title={page.title}>
              {page.title}
            </bdi>
            <bdi dir="ltr" className="block subtle truncate" title={page.host + page.path}>
              {page.host}
              {page.path}
            </bdi>
            <span className={condensed ? "block" : "block mt-1"} role="status">
              Sends selected text, or page text if none is selected.
              {!condensed && " Includes the title, site and path."}
            </span>
          </span>
          <Icon
            label="Remove attached page"
            icon={X}
            disabled={chat.reading}
            click={() => setAttachment(undefined)}
          />
        </div>
      ) : (
        changed && (
          <div
            className="chat-attachment chat-change mx-4 mt-2 flex shrink-0 flex-wrap items-center gap-x-1 rounded-(--control-radius) bg-(--tint) pl-2 text-xs"
            aria-live="polite"
          >
            <span className="warning mr-auto font-medium">
              Page changed.{!chat.page && " This page can’t be attached."}
            </span>
            {chat.page && canAttach && (
              <button
                type="button"
                aria-label="Attach this page"
                className="link shrink-0"
                onClick={() => setAttachment(chat.page?.key)}
              >
                Attach page
              </button>
            )}
            <button
              type="button"
              className={chat.page ? "icon" : "link"}
              title="Dismiss page change"
              aria-label="Dismiss page change"
              aria-description="Continue without attaching a page"
              disabled={chat.reading}
              onClick={() => setAttachment(undefined)}
            >
              {chat.page ? <X size={16} /> : "Dismiss page change"}
            </button>
            {chat.page && (
              <bdi
                dir="ltr"
                className="w-full truncate pr-2 pb-1"
                title={chat.page.host + chat.page.path}
              >
                {chat.page.host}
                {chat.page.path}
              </bdi>
            )}
          </div>
        )
      )}
      <div
        hidden={!!setup && (onboarding || !folder)}
        className="chat-compose field mx-4 mt-2 mb-4 flex items-end gap-1.5"
      >
        {!changed && (
          <button
            type="button"
            className="chat-attach flex size-[30px] shrink-0 items-center justify-center gap-1 subtle text-xs"
            title="Attach this page"
            aria-label="Attach this page"
            aria-description={canAttach ? chat.page?.host : undefined}
            disabled={!canAttach}
            onClick={() => setAttachment(chat.page?.key)}
          >
            <Paperclip className="shrink-0" size={16} />
            {canAttach && !condensed && chat.page && (
              <>
                <span className="shrink-0">Attach page</span>
                <bdi className="truncate" dir="ltr" title={chat.page.host}>
                  {chat.page.host}
                </bdi>
              </>
            )}
          </button>
        )}
        <textarea
          className="flex-1 min-w-0 max-h-[min(15vh,8rem)] resize-none outline-none [field-sizing:content] min-h-[30px] py-[5px] leading-normal"
          aria-label="Message Codex"
          aria-description="Enter to send. Shift+Enter for a new line."
          rows={1}
          ref={field}
          placeholder={setup?.status ?? (ready ? "Message Codex" : action)}
          value={draft}
          readOnly={busy}
          disabled={!ready && !busy}
          maxLength={8192}
          onChange={(e) => write(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
        {working ? (
          <Icon
            label="Stop response"
            icon={Square}
            click={() => send("chat", "stop")}
            disabled={status === "stopping"}
          />
        ) : (
          <Icon
            label="Send"
            icon={ArrowUp}
            click={submit}
            disabled={!ready || !!changed || !draft.trim()}
          />
        )}
      </div>
    </>
  );
}

function SetupCommand({ command }: { command: string }) {
  const [message, report] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      report("Copied");
    } catch {
      report("Copy failed. Select the command to copy it manually.");
    }
  }
  return (
    <div className="w-full">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-(--control-radius) bg-(--field) p-2">
        <code className="select-all px-1">{command}</code>
        <button type="button" className="primary" onClick={copy}>
          Copy command
        </button>
      </div>
      <p role="status" className="subtle mt-1 text-xs empty:hidden">
        {message}
      </p>
    </div>
  );
}

function SetupGuide({ label, signIn }: { label: string; signIn: boolean }) {
  const [opened, setOpened] = useState(false);
  const url = signIn
    ? "https://developers.openai.com/codex/auth/"
    : "https://developers.openai.com/codex/cli/";
  return (
    <>
      <button
        className={`flex items-center gap-2 ${signIn ? "secondary" : "primary"}`}
        type="button"
        title={`Open ${url} in a background tab`}
        onClick={() => {
          send("background", url);
          setOpened(true);
        }}
      >
        {label}
        <ExternalLink size={14} />
      </button>
      {opened && (
        <span role="status" className="subtle order-last w-full text-xs">
          Opened in a background tab.
        </span>
      )}
    </>
  );
}

function HistoryPanel({
  history,
  error,
  close,
}: {
  history: NonNullable<ChatState["history"]>;
  error: string | undefined;
  close: () => void;
}) {
  const { selected, enabled, rows } = history;
  const current = selected && rows.find((row) => row.id === selected.id);
  const [confirm, setConfirm] = useState<string>();
  const target = selected?.id ?? "all";
  // A different regular window can replace the list while this panel is open.
  const scope =
    selected?.id ??
    `all:${rows
      .map((row) => row.id)
      .sort()
      .join(",")}`;
  const confirming = confirm === scope;
  if (confirm && !confirming) setConfirm(undefined);
  const heading = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const remove = useRef<HTMLButtonElement>(null);
  const focusedRow = useRef<string | undefined>(undefined);
  const previous = useRef({ target: "", confirming, rows });
  const empty = !rows.length;
  useLayoutEffect(() => {
    const back = heading.current?.querySelector("button");
    const prev = previous.current;
    const lostFocus = document.activeElement === document.body;
    const restore = prev.target === "all" ? focusedRow.current : prev.target;
    const index = prev.rows.findIndex((r) => r.id === restore);
    if (
      prev.target !== target ||
      (lostFocus && index >= 0 && !rows.some((r) => r.id === restore))
    ) {
      const buttons = list.current?.querySelectorAll<HTMLButtonElement>("[data-chat]");
      const current = rows.findIndex((r) => r.id === restore);
      const next = current >= 0 ? current : Math.min(index, rows.length - 1);
      (buttons?.[next] ?? back)?.focus();
    } else if (confirming !== prev.confirming && (confirming || lostFocus)) {
      ((confirming ? cancel : remove).current ?? back)?.focus();
    } else if (empty && prev.rows.length && lostFocus) {
      back?.focus();
    }
    previous.current = { target, confirming, rows };
  }, [target, confirming, rows, empty]);
  return (
    <>
      <div className="panel-heading flex items-center gap-2" ref={heading}>
        <Icon
          label={selected ? "Back to history" : "Back to chat"}
          icon={ArrowLeft}
          click={() => {
            setConfirm(undefined);
            send("chat", selected ? "history" : "back");
          }}
        />
        {current ? (
          <div className="min-w-0">
            <bdi className="block truncate" title={current.title}>
              {current.title}
            </bdi>
            <span className="subtle block truncate text-xs font-normal">
              {new Date(current.at).toLocaleString()}
            </span>
          </div>
        ) : selected ? (
          "Saved conversation"
        ) : (
          "Chat history"
        )}
        <span className="ml-auto">
          <Icon label="Close chat" icon={X} click={close} />
        </span>
      </div>
      {error && (
        <p role="alert" className="warning mx-4">
          {error}
        </p>
      )}
      {selected ? (
        <section
          key={selected.id}
          aria-label="Saved conversation"
          tabIndex={selected.items.length ? 0 : -1}
          className="chat-log flex-1 select-text overflow-auto p-4 space-y-4"
        >
          <p className="subtle text-xs">Read-only copy on this Mac</p>
          {selected.items.map((item, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: Read-only messages can share a timestamp.
            <Entry item={item} save={undefined} key={`${item.at}-${i}`} />
          ))}
        </section>
      ) : (
        <>
          <div className="p-4 space-y-2">
            <label className="flex gap-2 items-center font-medium">
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => send("chat", "saveHistory", e.target.checked)}
              />
              Save new chats on this Mac
            </label>
            <p className="subtle text-xs">
              Keeps messages from up to 20 recent chats. Turning this off stops saving current and
              new chats. Saved copies stay until you delete them.
            </p>
          </div>
          <div ref={list} className="flex-1 overflow-auto px-2">
            {empty && <p className="subtle px-2 py-4">No saved chats</p>}
            {rows.map(({ id, title, at }) => (
              <button
                type="button"
                key={id}
                data-chat={id}
                onFocus={() => {
                  focusedRow.current = id;
                }}
                onBlur={(e) => {
                  if (e.relatedTarget) focusedRow.current = undefined;
                }}
                title={title}
                className="flex items-center gap-2 w-full px-2 py-2.5 text-left"
                onClick={() => {
                  setConfirm(undefined);
                  send("chat", "history", id);
                }}
              >
                <span className="min-w-0 grow">
                  <span className="block truncate font-medium">{title}</span>
                  <span className="subtle text-xs tabular-nums">
                    {new Date(at).toLocaleString()}
                  </span>
                </span>
                <ChevronRight size={14} className="subtle" />
              </button>
            ))}
          </div>
        </>
      )}
      {rows.length > 0 &&
        (confirming ? (
          <div
            className="p-4 space-y-2"
            onKeyDownCapture={(e) => {
              if (e.key !== "Escape") return;
              e.preventDefault();
              e.stopPropagation();
              setConfirm(undefined);
            }}
          >
            <p role="alert">
              {selected ? "Delete this saved copy?" : "Delete all saved chats on this Mac?"} Open
              chats will stay open.
            </p>
            <div className="flex gap-2 justify-end">
              <button
                ref={cancel}
                type="button"
                className="secondary"
                onClick={() => setConfirm(undefined)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="secondary warning"
                onClick={() => {
                  setConfirm(undefined);
                  if (selected) send("chat", "deleteHistory", selected.id);
                  else send("chat", "clearHistory");
                }}
              >
                Delete
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            ref={remove}
            className="warning m-4 flex items-center justify-center gap-2 py-2"
            onClick={() => setConfirm(scope)}
          >
            <Trash2 size={14} />
            {selected ? "Delete saved chat" : "Delete all saved chats"}
          </button>
        ))}
    </>
  );
}

function ModelControls({
  models,
  prefs,
  ready,
  condensed,
  recovering,
}: {
  models: ChatState["models"];
  prefs: Preferences;
  ready: boolean;
  condensed: boolean;
  recovering: boolean;
}) {
  const { model, effort, efforts } = chatSelection(models, prefs);
  const fallback = recovering ? "Default" : "Codex default";
  const hint = "Applies to the next message. Codex default keeps this conversation’s setting.";
  return (
    <fieldset
      disabled={!ready}
      className="chat-models mx-4 mt-3 grid min-w-0 grid-cols-2 gap-2 text-xs disabled:opacity-65"
    >
      <label className="min-w-0">
        <span className="subtle font-medium">Model</span>
        <select
          className="mt-1 block w-full truncate"
          title={hint}
          aria-description={hint}
          value={model ?? ""}
          onChange={(e) => {
            const chatModel = e.target.value;
            const next = chatSelection(models, { chatModel, chatEffort: effort });
            send("prefs", "chat", { chatModel, chatEffort: next.effort });
          }}
        >
          <option value="">{condensed ? "Model" : fallback}</option>
          {models.map((m) => (
            <option key={m.model} value={m.model}>
              {m.displayName}
            </option>
          ))}
        </select>
      </label>
      <label className="min-w-0">
        <span className="subtle font-medium">Effort</span>
        <select
          className="mt-1 block w-full truncate"
          title={hint}
          aria-description={hint}
          value={effort ?? ""}
          onChange={(e) => send("prefs", "chat", { chatModel: model, chatEffort: e.target.value })}
        >
          <option value="">{condensed ? "Effort" : fallback}</option>
          {efforts.map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
      </label>
      <span aria-hidden="true" className="chat-model-hint">
        {hint}
      </span>
    </fieldset>
  );
}

function Entry({
  item,
  earlier,
  save,
}: {
  item: ChatState["items"][number];
  earlier?: boolean;
  save: ((text: string, button: HTMLButtonElement) => void) | undefined;
}) {
  if (item.type === "activity") {
    const Graphic = item.kind === "file" ? FilePen : item.kind === "command" ? Terminal : Wrench;
    // A start event can precede approval and may have no matching completion.
    const started = item.kind === "command" ? "Requested" : "Started";
    return (
      <details className="group subtle text-xs">
        <summary className="-mx-1.5 flex items-center cursor-pointer gap-2 min-h-8 px-1.5 rounded-(--control-radius) hover:bg-(--hover)">
          <Graphic size={14} />
          <span className="truncate" title={item.title}>
            {item.title}
          </span>
          <span
            className={`ml-auto flex items-center gap-1 capitalize ${item.status === "failed" ? "warning" : ""}`}
          >
            {item.status === "done" && (
              <Check size={13} className="text-(--accent)" aria-hidden="true" />
            )}
            {item.status === "running" ? started : item.status}
          </span>
          <ChevronRight size={14} className="group-open:rotate-90" />
        </summary>
        {item.detail && (
          <div className="ml-1 border-l-2 border-(--edge) py-1 pl-3 wrap-anywhere">
            <span className="font-medium text-(--ink)">
              {item.kind === "mcp" ? "Server" : item.kind === "file" ? "Files" : "Command"}
            </span>
            <code className="ml-2 whitespace-pre-wrap">{item.detail}</code>
          </div>
        )}
      </details>
    );
  }
  if (item.type === "decision") {
    const text = <span className="whitespace-pre-wrap wrap-anywhere">{item.text}</span>;
    return item.text.length > 64 || item.text.includes("\n") ? (
      <details className="chat-decision group subtle text-xs">
        <summary className="flex min-h-[30px] cursor-pointer items-start gap-2">
          <ChevronRight size={14} className="mt-0.5 shrink-0 group-open:rotate-90" />
          <span className="line-clamp-2 group-open:line-clamp-none">{text}</span>
        </summary>
      </details>
    ) : (
      <p className="chat-decision subtle text-xs">{text}</p>
    );
  }
  if (item.type === "user")
    return (
      <article
        aria-label="You"
        data-earlier={earlier}
        className="chat-user flex flex-col items-end"
      >
        <p className="min-w-0 max-w-9/10 whitespace-pre-wrap rounded-(--panel-radius) bg-(--tint) px-3 py-2">
          {item.page && (
            <span className="block subtle truncate text-xs" title={item.page}>
              {item.page}
            </span>
          )}
          {item.text}
        </p>
        {save && (
          <button
            type="button"
            className="subtle flex items-center gap-1.5 min-h-[30px] px-2 text-xs"
            title="Save as task"
            aria-label="Save as task"
            aria-description={item.text.length > 100 ? `${item.text.slice(0, 100)}…` : item.text}
            data-save-task=""
            onClick={(e) => save(item.text, e.currentTarget)}
          >
            <BookmarkPlus size={earlier ? 16 : 14} aria-hidden="true" />
            {!earlier && "Save as task"}
          </button>
        )}
      </article>
    );
  return (
    <article aria-label="Codex" className="whitespace-pre-wrap">
      {item.text
        .split(/(?:\r?\n){0,2}```[^\n]*\n([\s\S]*?)(?:```(?:\r?\n){0,2}|$)/g)
        // biome-ignore lint/suspicious/noArrayIndexKey: Code fences stream in order and may repeat.
        .map((part, i) => (i % 2 ? <pre key={i}>{part}</pre> : part))}
    </article>
  );
}

export const accessLabels = { private: "Private session", shared: "Use my sign-ins" };
export function TaskForm({
  instructions,
  task,
  close,
}: {
  instructions: string;
  task?: SavedRow;
  close: (success: boolean) => void;
}) {
  const name = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => name.current?.focus(), []);
  const [mode, setMode] = useState<Draft["mode"]>(task?.mode ?? "private");
  const [busy, wait] = useState(false);
  const [error, show] = useState("");
  const [invalid, setInvalid] = useState<string>();
  const [nameLength, setNameLength] = useState(task?.name.length ?? 0);
  const [length, setLength] = useState(instructions.length);
  const id = useId();
  const over = length > 2000;
  const fromChat = !task && !!instructions;
  const alert = error && (
    <p role="alert" className="warning" id={`${id}-error`}>
      {error}
    </p>
  );
  function feedback(field: string) {
    const descriptions = [
      invalid === field && `${id}-error`,
      field !== "address" && `${id}-${field}`,
      field === "instructions" && fromChat && `${id}-context`,
    ];
    return {
      "aria-invalid": invalid === field || (field === "instructions" && over),
      "aria-describedby": descriptions.filter(Boolean).join(" ") || undefined,
    };
  }
  return (
    <form
      className="grid grid-cols-1 gap-4 [--text-xs:var(--detail-size)] [&_label]:min-w-0"
      aria-busy={busy}
      onChange={(event) => {
        const field = event.target.name;
        if (field === invalid || (field === "mode" && invalid === "address")) {
          setInvalid(undefined);
          show("");
        }
      }}
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy) return;
        const fields = new FormData(event.currentTarget);
        const parsed = taskDraft.safeParse(Object.fromEntries(fields));
        if (!parsed.success) {
          const path = parsed.error.issues[0]?.path[0];
          // The shared-mode HTTPS refinement is reported at the form root.
          const field = path === "name" || path === "instructions" ? path : "address";
          setInvalid(field);
          event.currentTarget.querySelector<HTMLElement>(`[name="${field}"]`)?.focus();
          return show(
            field === "name"
              ? "Enter a task name."
              : field === "instructions"
                ? "Enter instructions of up to 2,000 characters."
                : mode === "shared"
                  ? "Use an HTTPS address without a username or password."
                  : "Use an HTTP or HTTPS address without a username or password.",
          );
        }
        setInvalid(undefined);
        show("");
        wait(true);
        const result = await (task
          ? window.browzer.saved("edit", task.id, parsed.data)
          : window.browzer.saved("save", parsed.data)
        ).catch(() => "Couldn’t update saved tasks.");
        if (result === true) close(true);
        else {
          show(result);
          wait(false);
        }
      }}
    >
      <div>
        <label htmlFor={`${id}-title`}>Name</label>
        <span id={`${id}-name`} className="float-right subtle tabular-nums text-xs">
          {nameLength} / 60
        </span>
        <input
          id={`${id}-title`}
          ref={name}
          {...feedback("name")}
          onChange={(event) => setNameLength(event.target.value.length)}
          required
          name="name"
          defaultValue={task?.name}
          maxLength={60}
          className="field block mt-1 w-full min-w-0"
        />
        {invalid === "name" && alert}
      </div>
      <label>
        Kind
        <select name="kind" defaultValue={task?.kind ?? "task"} className="block mt-1 w-full">
          <option value="task">Task</option>
          <option value="research">Research report</option>
        </select>
      </label>
      <div>
        <label htmlFor={`${id}-body`}>Instructions</label>
        <span
          id={`${id}-instructions`}
          className={`float-right tabular-nums text-xs ${over ? "warning" : "subtle"}`}
        >
          {over ? `${length - 2000} over limit` : `${length} / 2,000`}
        </span>
        <textarea
          id={`${id}-body`}
          required
          name="instructions"
          {...feedback("instructions")}
          onChange={(event) => setLength(event.target.value.length)}
          rows={4}
          maxLength={2000}
          defaultValue={instructions}
          className="field block mt-1 w-full resize-y select-text focus-visible:outline-2 focus-visible:outline-(--accent)"
        />
        {fromChat && (
          <p id={`${id}-context`} className="mt-1 subtle text-xs">
            Chat history and attachments won’t carry over. Include the steps and links this task
            needs.
          </p>
        )}
        {invalid === "instructions" && alert}
      </div>
      <label>
        Starting address (optional)
        <input
          name="address"
          {...feedback("address")}
          type="url"
          maxLength={8192}
          defaultValue={task?.address}
          placeholder="https://example.org"
          className="field block mt-1 w-full min-w-0"
        />
      </label>
      {invalid === "address" && alert}
      <label>
        Access
        <select
          name="mode"
          aria-describedby={`${id}-access`}
          value={mode}
          className="block mt-1 w-full"
          onChange={(e) => setMode(e.target.value === "shared" ? "shared" : "private")}
        >
          <option value="private">{accessLabels.private}</option>
          <option value="shared">{accessLabels.shared}</option>
        </select>
      </label>
      <p className="subtle text-xs" id={`${id}-access`}>
        {mode === "shared"
          ? "You’ll approve each site on every run."
          : "Each run starts signed out."}{" "}
        Leave passwords and private details out of saved tasks.
        {task?.schedule && mode === "shared" && (
          <strong role="alert" className="warning block mt-2">
            Saving with your sign-ins removes this task’s schedule. Only private sessions can run on
            a schedule.
          </strong>
        )}
      </p>
      {!invalid && alert}
      <div className="flex gap-2 justify-end">
        {busy && <span className="subtle mr-auto self-center">Saving…</span>}
        <button type="button" className="secondary" disabled={busy} onClick={() => close(false)}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={busy}>
          {task ? "Save changes" : "Save task"}
        </button>
      </div>
    </form>
  );
}

function Request({ request }: { request: ChatState["permissions"][number] }) {
  const { requestId, summary, kind } = request;
  const id = useId();
  const access = {
    command: "terminal access",
    file: "file access",
    mcp: "tool access",
    permissions: "additional permissions",
  };
  const { armed, guard } = useArming(requestId);
  const deny = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    // Reveal new decisions before arming. Leave subsequent scrolling to the reader.
    deny.current?.closest(".review")?.scrollIntoView({ block: "nearest" });
  }, []);
  useLayoutEffect(() => {
    const button = deny.current;
    if (!armed || !button) return;
    const log = button.closest(".chat-log")?.getBoundingClientRect();
    const rect = button.getBoundingClientRect();
    if (log && rect.top >= log.top && rect.bottom <= log.bottom)
      button.focus({ preventScroll: true });
  }, [armed]);
  return (
    <section className="review" aria-labelledby={id} {...guard}>
      <strong id={id} className="flex items-center gap-2">
        <TriangleAlert size={15} className="review-icon" />
        Codex requests {access[kind]}
      </strong>
      {kind === "permissions" && <p className="subtle text-xs">Access lasts for this turn.</p>}
      <pre id={`${id}-detail`} className="review-detail">
        {summary}
      </pre>
      <div className="flex gap-2 justify-end">
        {(["deny", "allow"] as const).map((answer) => (
          <button
            key={answer}
            ref={answer === "deny" ? deny : null}
            type="button"
            className={answer === "deny" ? "secondary" : "primary"}
            disabled={!armed}
            aria-describedby={`${id} ${id}-detail`}
            onClick={() => send("chat", "decide", requestId, answer)}
          >
            {answer === "deny" ? "Deny" : "Allow"}
          </button>
        ))}
      </div>
    </section>
  );
}
