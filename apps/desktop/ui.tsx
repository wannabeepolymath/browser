import type { LucideIcon } from "lucide-react";
import { type HTMLAttributes, useLayoutEffect, useRef, useState } from "react";
import { activation } from "./agent-model";
import { type Bridge, type Command, promptDelay } from "./contract";

declare global {
  interface Window {
    pool: Bridge;
  }
}
export const { send } = window.pool;
export const run = (c: Command) => send("command", c);
export function Icon({
  label,
  icon: Graphic,
  click,
  disabled = false,
  active = false,
}: {
  label: string;
  icon: LucideIcon;
  click: () => void;
  disabled?: boolean;
  active?: boolean;
}) {
  return (
    <button
      type="button"
      className="icon"
      title={label}
      aria-label={label}
      data-active={active}
      disabled={disabled}
      onClick={click}
    >
      <Graphic size={16} />
    </button>
  );
}

export function useArming() {
  const [armed, arm] = useState(false);
  const readyAt = useRef(Infinity);
  const pressed = useRef<EventTarget | null>(null);
  useLayoutEffect(() => {
    const timer = setTimeout(() => {
      readyAt.current = performance.now();
      arm(true);
    }, promptDelay);
    return () => clearTimeout(timer);
  }, []);
  const guard: HTMLAttributes<HTMLElement> = {
    onPointerDownCapture(e) {
      pressed.current = armed && e.timeStamp >= readyAt.current ? e.target : null;
    },
    onPointerCancelCapture() {
      pressed.current = null;
    },
    onKeyDownCapture(e) {
      if ((e.key === "Enter" || e.key === " ") && (e.repeat || e.timeStamp < readyAt.current))
        e.preventDefault();
    },
    onClickCapture(e) {
      if (!activation(armed, e.detail, pressed.current === e.target)) e.stopPropagation();
      pressed.current = null;
    },
  };
  return { armed, guard };
}
