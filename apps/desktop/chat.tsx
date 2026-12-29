import { MessageSquare, RotateCw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ChatState } from "./chat/host";
import { chatWidth } from "./model";
import { Icon, send } from "./ui";

type Props = { width: number; resize: (width: number) => void; close: () => void };
export function ChatDock({ width, resize, close }: Props) {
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
        <Conversation chat={chat} close={close} />
      ) : (
        <p className="subtle p-4">Checking for agents…</p>
      )}
    </aside>
  );
}

function Conversation({ chat, close }: { chat: ChatState; close: () => void }) {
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
  return (
    <>
      <div className="panel-heading flex items-center gap-2">
        <MessageSquare size={15} /> Codex
        <span className="subtle text-xs font-normal">{codex?.version}</span>
        <span className="subtle ml-auto text-xs font-normal">{setup?.[0] ?? "Ready"}</span>
        <Icon label="Close chat" icon={X} click={close} />
      </div>
      <div className="flex-1 overflow-auto p-4">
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
        {claude && (
          <div className="chat-other">
            <strong>Claude Code {claude.version}</strong>
            <p className="subtle">Detected — chat support is not available yet</p>
          </div>
        )}
      </div>
    </>
  );
}
