import type { LucideIcon } from "lucide-react";
import type { Bridge, Command } from "./contract.ts";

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
