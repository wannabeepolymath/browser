import {
  ArrowLeft,
  ArrowUp,
  FilePen,
  FolderOpen,
  History,
  MessageSquare,
  Paperclip,
  RotateCw,
  Square,
  SquarePen,
  Terminal,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatState } from "./chat/host";
import { chatSelection } from "./contract";
import { chatWidth, type Preferences } from "./model";
import { type Draft, type SavedRow, draft as taskDraft } from "./saved-tasks";
import { Icon, send, useArming } from "./ui";

type Context = { close: () => void; review: () => void; waiting: number; prefs: Preferences };
type Props = Context & { width: number; resize: (width: number) => void };
export function ChatDock({ width, resize, close, ...context }: Props) {
  const [chat, setChat] = useState<ChatState>();
  useEffect(() => window.browzer.chat(setChat), []);
  const drag = useRef(0);
  return (
    <aside className="chat-dock" aria-label="Agent chat">
      <hr
        className="chat-resize"
        aria-label="Resize chat"
        aria-orientation="vertical"
        tabIndex={0}
        aria-valuenow={chatWidth(width, innerWidth)}
        aria-valuemin={320}
        aria-valuemax={Math.floor(innerWidth / 2)}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = e.clientX + chatWidth(width, innerWidth);
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId))
            resize(chatWidth(drag.current - e.clientX, innerWidth));
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            resize(
              chatWidth(
                chatWidth(width, innerWidth) + (e.key === "ArrowLeft" ? 16 : -16),
                innerWidth,
              ),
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
        <Conversation chat={chat} close={close} {...context} />
      ) : (
        <p className="subtle p-4">Checking for agents…</p>
      )}
    </aside>
  );
}

export function Conversation({
  chat,
  close,
  waiting,
  review,
  prefs,
}: Context & { chat: ChatState }) {
  const codex = chat.agents.find((a) => a.agent === "codex");
  const claude = chat.agents.find((a) => a.agent === "claude" && a.status !== "missing");
  const setup =
    !codex || codex.status === "missing"
      ? ["Not installed", "Install the Codex CLI, then retry."]
      : codex.status === "unsupported"
        ? [
            "Unsupported version",
            `Found ${codex.version ?? "an unknown version"}. Update Codex to ${chat.minimum} or later, then retry.`,
          ]
        : chat.status === "signedOut" || codex.auth === "signedOut"
          ? ["Signed out", "Run codex login in your terminal, then retry."]
          : null;
  const { status, folder, nextFolder, items, tools } = chat;
  const working = status === "running" || status === "stopping";
  const canSave = !working && !chat.reading && !chat.permissions.length;
  const ready = status === "ready" && !chat.reading;
  const [attached, attach] = useState<string>();
  const page = attached && chat.page?.key === attached ? chat.page : undefined;
  const canAttach = ready && !!chat.page && !page;
  const changed = attached && !page;
  const [draft, write] = useState("");
  const [skipMemory, skip] = useState(false);
  const [saving, setSaving] = useState<string>();
  const [saved, setSaved] = useState(false);
  useLayoutEffect(() => {
    if (chat.sent) {
      write("");
      attach(undefined);
      skip(false);
    }
  }, [chat.sent]);
  const field = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const returnTo = useRef<number | null>(null);
  const follow = useRef(true);
  const focus = useRef(true);
  useLayoutEffect(() => {
    if (ready && focus.current) {
      field.current?.focus({ preventScroll: true });
      field.current?.setSelectionRange(draft.length, draft.length);
      focus.current = false;
    }
    const node = log.current;
    if (node && follow.current) node.scrollTop = node.scrollHeight;
    else if (node && returnTo.current !== null && !chat.history) node.scrollTop = returnTo.current;
    if (node && !chat.history) returnTo.current = null;
  });
  const name = (path: string) => path.split("/").at(-1) || "/";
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
  }
  function submit() {
    if (!ready || !draft.trim() || changed) return;
    if (skipMemory || !chat.memoryCount) send("chat", "send", draft, attached, "skipMemory");
    else if (attached) send("chat", "send", draft, attached);
    else send("chat", "send", draft);
  }
  function suggestion(text: string, withPage = false) {
    if (withPage && !canAttach) return null;
    return (
      <button
        type="button"
        className="secondary wrap-normal text-left"
        onClick={() => {
          write(text);
          if (withPage) attach(chat.page?.key);
          focus.current = true;
        }}
      >
        {text}
      </button>
    );
  }
  const stopped = status === "closed" || chat.message === "Stopped";
  const idle =
    status === "starting"
      ? "Starting…"
      : stopped
        ? "Stopped"
        : folder
          ? "Ready"
          : "Choose a folder";
  const label = working ? "Working" : idle;
  const hint = folder ? "Start a conversation" : "Choose a folder to chat";
  const action = working || status === "starting" ? label : hint;
  const dismiss = () => send("prefs", { ...prefs, chatNoticeDismissed: true });
  const last = items.findLast((i) => i.type === "assistant");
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
      <div className="panel-heading flex items-center gap-2">
        <MessageSquare size={15} /> Codex
        <span className="subtle text-xs font-normal">{codex?.version}</span>
        <span className="subtle ml-auto text-xs font-normal">{setup?.[0] ?? label}</span>
        <Icon
          label="Chat history"
          icon={History}
          disabled={!canSave}
          click={() => {
            returnTo.current = log.current?.scrollTop ?? null;
            send("chat", "history");
          }}
        />
        <Icon
          label="New conversation"
          icon={SquarePen}
          disabled={!!setup || working || chat.reading || status === "starting"}
          click={start}
        />
        <Icon label="Close chat" icon={X} click={close} />
      </div>
      {chat.historyError && (
        <p className="warning mx-4" role="status">
          {chat.historyError}
        </p>
      )}
      {chat.savingHistory !== undefined && (
        <p className="subtle mx-4 text-xs">
          {chat.savingHistory ? "Chat history is saved on this Mac." : "This chat won’t be saved."}
        </p>
      )}
      {folder && (
        <button
          className="flex items-center gap-2 mx-2 px-2 py-2 subtle"
          type="button"
          title={folder}
          aria-label="Change folder for next conversation"
          onClick={() => window.browzer.chooseChatFolder()}
        >
          <FolderOpen size={14} />
          <span className="truncate">{name(folder)}</span>
          <span className="ml-auto truncate">
            {nextFolder === folder ? "Change for next chat" : `Next · ${name(nextFolder)}`}
          </span>
        </button>
      )}
      <div
        className="chat-log flex-1 select-text overflow-auto p-4 space-y-4"
        ref={log}
        onScroll={({ currentTarget: n }) => {
          follow.current = n.scrollHeight - n.scrollTop - n.clientHeight < 2;
        }}
      >
        {setup && (
          <div className="chat-setup">
            <p>{setup[1]}</p>
            <button
              className="secondary flex items-center gap-2"
              type="button"
              onClick={() => send("chat", "retry")}
            >
              <RotateCw size={14} />
              Retry
            </button>
          </div>
        )}
        {!setup && !folder && status !== "starting" && (
          <div className="chat-setup">
            <strong>Choose a working folder</strong>
            <p className="subtle">Codex will start a new conversation in the folder you select.</p>
            <button type="button" className="primary flex items-center gap-2" onClick={start}>
              <FolderOpen size={15} />
              Choose folder
            </button>
          </div>
        )}
        {claude && !folder && (
          <div className="chat-other">
            <strong>Claude Code {claude.version}</strong>
            <p className="subtle">Detected — chat support is not available yet</p>
          </div>
        )}
        {tools && (
          <p className="subtle text-xs">
            {tools.status === "connected"
              ? `Browser tools connected (${tools.count} tools)`
              : "Browser tools unavailable — chat continues without them"}
          </p>
        )}
        {ready && !items.length && (
          <>
            <p className="subtle">
              Codex can’t see your page unless you attach it to a message. Select text to share just
              that part.
            </p>
            {!draft && (
              <div className="flex flex-col items-start gap-2">
                {suggestion("Summarise this page", true)}
                {suggestion("Explain the selected text", true)}
                {suggestion("What does this project do?")}
              </div>
            )}
          </>
        )}
        {items.map((item, index) => (
          <Entry
            item={item}
            save={canSave ? setSaving : undefined}
            key={item.type === "activity" ? `${item.turnId}-${item.id}` : `${item.at}-${index}`}
          />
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
      </div>
      {saved && (
        <div className="mx-4 flex items-center gap-2">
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
      {waiting > 0 && (
        <div className="flex mx-4 items-center justify-between subtle">
          <span>Needs you · {waiting}</span>
          <button className="secondary" type="button" onClick={review}>
            Review in Agents
          </button>
        </div>
      )}
      {!prefs.chatNoticeDismissed && (
        <div className="mx-4 mt-2 subtle flex items-start gap-2">
          <p>
            Browzer reviews browser actions. Codex manages access to your files and terminal. Web
            pages may contain misleading instructions.
          </p>
          <Icon label="Dismiss notice" icon={X} click={dismiss} />
        </div>
      )}
      {(page || changed) && (
        <div className="mx-3 mt-3 flex items-center gap-2 rounded-(--control-radius) bg-(--tint) pl-2 text-xs">
          {page ? (
            <>
              {page.icon && (
                <img src={page.icon} alt="" width="14" height="14" className="shrink-0" />
              )}
              <span className="truncate" title={page.title}>
                {page.title}
              </span>
              <span className="subtle ml-auto max-w-1/2 truncate">{page.host}</span>
            </>
          ) : (
            <span className="mr-auto" role="status">
              Page changed. Reattach or dismiss.
            </span>
          )}
          <Icon
            label={page ? "Remove attached page" : "Dismiss page change"}
            icon={X}
            disabled={chat.reading}
            click={() => attach(undefined)}
          />
        </div>
      )}
      {chat.memoryDeleted && (
        <div className="mx-3 mt-3 flex items-center gap-2 text-xs subtle" role="status">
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
      {chat.models.length > 0 && <ModelControls models={chat.models} prefs={prefs} ready={ready} />}
      {chat.memoryCount > 0 && (
        <label
          className="mx-4 mt-3 flex items-center gap-2 text-xs subtle"
          title="Include memory with this message"
        >
          <input
            type="checkbox"
            checked={!skipMemory}
            disabled={!ready}
            onChange={(e) => skip(!e.target.checked)}
          />
          Memory · {chat.memoryCount}
        </label>
      )}
      <div className="chat-compose field m-3 flex items-end gap-2">
        <button
          type="button"
          className="grid size-[30px] shrink-0 place-items-center subtle"
          title="Attach this page"
          aria-label="Attach this page"
          disabled={!canAttach}
          onClick={() => {
            attach(chat.page?.key);
            field.current?.focus();
          }}
        >
          <Paperclip size={16} />
        </button>
        <textarea
          className="flex-1 min-w-0 resize-none outline-none"
          aria-label="Message Codex"
          rows={2}
          ref={field}
          placeholder={setup?.[0] ?? (ready ? "Message Codex" : action)}
          value={draft}
          disabled={!ready}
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
  const [confirm, setConfirm] = useState<string>();
  const target = selected?.id ?? "all";
  return (
    <>
      <div className="panel-heading flex items-center gap-2">
        <Icon
          label={selected ? "Back to history" : "Back to chat"}
          icon={ArrowLeft}
          click={() => {
            setConfirm(undefined);
            send("chat", selected ? "history" : "back");
          }}
        />
        {selected ? "Saved conversation" : "Chat history"}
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
        <div key={selected.id} className="chat-log flex-1 select-text overflow-auto p-4 space-y-4">
          <p className="subtle text-xs">Read-only copy on this Mac</p>
          {selected.items.map((item, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: Read-only messages can share a timestamp.
            <Entry item={item} save={undefined} key={`${item.at}-${i}`} />
          ))}
        </div>
      ) : (
        <>
          <div className="p-4 space-y-2">
            <label className="flex gap-2 items-center">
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
          <div className="flex-1 overflow-auto px-3">
            {!rows.length && <p className="subtle p-2">No saved chats</p>}
            {rows.map(({ id, title, at }) => (
              <button
                type="button"
                key={id}
                className="block w-full rounded-(--control-radius) p-2 text-left hover:bg-(--tint)"
                onClick={() => {
                  setConfirm(undefined);
                  send("chat", "history", id);
                }}
              >
                <span className="block truncate">{title}</span>
                <span className="subtle text-xs">{new Date(at).toLocaleString()}</span>
              </button>
            ))}
          </div>
        </>
      )}
      {rows.length > 0 &&
        (confirm === target ? (
          <div className="p-4 space-y-2">
            <p>
              {selected ? "Delete this saved copy?" : "Delete all saved chats on this Mac?"} Open
              chats will stay open.
            </p>
            <div className="flex gap-2">
              <button type="button" className="secondary" onClick={() => setConfirm(undefined)}>
                Cancel
              </button>
              <button
                type="button"
                className="secondary"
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
            className="secondary m-4 flex items-center gap-2"
            onClick={() => setConfirm(target)}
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
}: {
  models: ChatState["models"];
  prefs: Preferences;
  ready: boolean;
}) {
  const { model, effort, efforts } = chatSelection(models, prefs);
  const hint = "Applies to the next message. Codex default keeps this conversation’s setting.";
  return (
    <fieldset disabled={!ready} className="mx-3 mt-3 grid min-w-0 grid-cols-2 gap-2 text-xs">
      <label className="min-w-0">
        <span className="subtle">Model</span>
        <select
          className="mt-1 block w-full truncate"
          title={hint}
          value={model ?? ""}
          onChange={(e) => {
            const chatModel = e.target.value;
            const next = chatSelection(models, { chatModel, chatEffort: effort });
            send("prefs", "chat", { chatModel, chatEffort: next.effort });
          }}
        >
          <option value="">Codex default</option>
          {models.map((m) => (
            <option key={m.model} value={m.model}>
              {m.displayName}
            </option>
          ))}
        </select>
      </label>
      <label className="min-w-0">
        <span className="subtle">Effort</span>
        <select
          className="mt-1 block w-full truncate"
          title={hint}
          value={effort ?? ""}
          onChange={(e) => send("prefs", "chat", { chatModel: model, chatEffort: e.target.value })}
        >
          <option value="">Codex default</option>
          {efforts.map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
      </label>
    </fieldset>
  );
}

function Entry({
  item,
  save,
}: {
  item: ChatState["items"][number];
  save: ((text: string) => void) | undefined;
}) {
  if (item.type === "activity") {
    const Graphic = item.kind === "file" ? FilePen : item.kind === "command" ? Terminal : Wrench;
    return (
      <details className="subtle text-xs">
        <summary className="flex items-center cursor-pointer gap-2">
          <Graphic size={14} />
          <span className="truncate">{item.title}</span>
          <span className="ml-auto capitalize">{item.status}</span>
        </summary>
        <pre>{item.detail}</pre>
      </details>
    );
  }
  if (item.type === "decision")
    return (
      <div title={item.text} className="subtle truncate text-xs">
        {item.text}
      </div>
    );
  if (item.type === "user")
    return (
      <div>
        <p className="ml-auto w-fit max-w-9/10 whitespace-pre-wrap rounded-(--panel-radius) bg-(--tint) px-3 py-2">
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
            className="subtle block ml-auto mt-1 px-2 py-1 text-xs"
            onClick={() => save(item.text)}
          >
            Save as task
          </button>
        )}
      </div>
    );
  return (
    <div className="whitespace-pre-wrap">
      {item.text
        .split(/```[^\n]*\n([\s\S]*?)(?:```|$)/g)
        // biome-ignore lint/suspicious/noArrayIndexKey: Code fences stream in order and may repeat.
        .map((part, i) => (i % 2 ? <pre key={i}>{part}</pre> : part))}
    </div>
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
  return (
    <form
      className="grid gap-3"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy) return;
        const fields = new FormData(event.currentTarget);
        const parsed = taskDraft.safeParse(Object.fromEntries(fields));
        if (!parsed.success) {
          const field = parsed.error.issues[0]?.path[0];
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
      <label>
        Name
        <input
          ref={name}
          required
          name="name"
          defaultValue={task?.name}
          maxLength={60}
          className="field block mt-1 w-full min-w-0"
        />
      </label>
      <label>
        Kind
        <select name="kind" defaultValue={task?.kind ?? "task"} className="block mt-1 w-full">
          <option value="task">Task</option>
          <option value="research">Research report</option>
        </select>
      </label>
      <label>
        Instructions
        <textarea
          required
          name="instructions"
          rows={4}
          maxLength={2000}
          defaultValue={instructions}
          className="field block mt-1 w-full resize-y select-text"
        />
      </label>
      <label>
        Starting address (optional)
        <input
          name="address"
          type="url"
          maxLength={8192}
          defaultValue={task?.address}
          placeholder="https://example.org"
          className="field block mt-1 w-full min-w-0"
        />
      </label>
      <label>
        Access
        <select
          name="mode"
          value={mode}
          className="block mt-1 w-full"
          onChange={(e) => setMode(e.target.value === "shared" ? "shared" : "private")}
        >
          <option value="private">{accessLabels.private}</option>
          <option value="shared">{accessLabels.shared}</option>
        </select>
      </label>
      <p className="subtle">
        {mode === "shared"
          ? "You’ll approve each site on every run."
          : "Each run starts signed out."}{" "}
        Leave passwords and private details out of saved tasks.
      </p>
      {error && (
        <p role="alert" className="warning">
          {error}
        </p>
      )}
      <div className="flex gap-2 justify-end">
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
  const access = {
    command: "terminal access",
    file: "file access",
    mcp: "tool access",
    permissions: "additional permissions",
  };
  const { armed, guard } = useArming(requestId);
  const deny = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (armed) deny.current?.focus({ preventScroll: true });
  }, [armed]);
  return (
    <section className="review" {...guard}>
      <strong>Codex requests {access[kind]}</strong>
      <pre className="review-detail">{summary}</pre>
      <div className="flex gap-2 justify-end">
        {(["deny", "allow"] as const).map((answer) => (
          <button
            key={answer}
            ref={answer === "deny" ? deny : null}
            type="button"
            className={answer === "deny" ? "secondary" : "primary"}
            disabled={!armed}
            onClick={() => send("chat", "decide", requestId, answer)}
          >
            {answer === "deny" ? "Deny" : "Allow"}
          </button>
        ))}
      </div>
    </section>
  );
}
