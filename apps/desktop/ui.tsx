import { Globe2, LockKeyhole, type LucideIcon, Shield, TriangleAlert } from "lucide-react";
import { createContext, type HTMLAttributes, useLayoutEffect, useRef, useState } from "react";
import { activation, type WatchFrame } from "./agent-model";
import { type Bridge, type Command, promptDelay } from "./contract";
import { internal, type Tab } from "./model";

declare global {
  interface Window {
    browzer: Bridge;
  }
}
export const WatchContext = createContext<{
  frame: WatchFrame | null;
  setFrame: (frame: WatchFrame | null) => void;
  selected: string;
  stage: boolean;
  panel: boolean;
  setPanel: (open: boolean) => void;
  narrow: boolean;
  clipped: boolean;
  select: (tabId: string, full?: boolean) => void;
} | null>(null);

export const { send } = window.browzer;
export function pageLink(url: string) {
  return {
    onClick: (e: React.MouseEvent) => {
      if (e.metaKey || e.ctrlKey) send("background", url);
      else send("navigate", url);
    },
    onAuxClick: (e: React.MouseEvent) => {
      if (e.button === 1) send("background", url);
    },
  };
}
export const run = (c: Command) => send("command", c);
let settingsTarget: "connections" | "privacy" | "import" | "updates" | undefined;
export function showUpdateStatus() {
  settingsTarget = "updates";
}
export function openSettings(target: NonNullable<typeof settingsTarget>) {
  settingsTarget = target;
  run("settings");
}
export function takeSettingsTarget() {
  const target = settingsTarget;
  settingsTarget = undefined;
  return target;
}

const tileColours = ["#315eb6", "#7642b1", "#ad394c", "#965018", "#146e63", "#44683b", "#5554a9"];

export function SiteIcon({ url, position }: { url: string; position?: number }) {
  const host = URL.parse(url)?.hostname.replace(/^www\./, "");
  if (!host) return <Globe2 size={16} />;
  let hue = 0;
  for (const char of host) hue = (31 * hue + char.charCodeAt(0)) % tileColours.length;
  return (
    <span
      aria-hidden="true"
      className="site-icon"
      style={{
        backgroundColor: tileColours[hue],
        ...(position && {
          width: "auto",
          minWidth: 20,
          height: 20,
          paddingInline: 2,
          fontSize: position < 100 ? 12 : 10,
        }),
      }}
    >
      {position ?? host.charAt(0).toUpperCase()}
    </span>
  );
}

export function AddressSecurity({ tab }: { tab: Pick<Tab, "url" | "error" | "crashed"> }) {
  if (tab.error || tab.crashed)
    return (
      <span className="security" aria-hidden="true">
        <Shield size={14} />
      </span>
    );
  const local = internal(tab.url);
  const secure = tab.url.startsWith("https:");
  const label = local ? "Internal page" : secure ? "HTTPS" : "Not secure";
  return (
    <span role="img" className="security" title={label} aria-label={label}>
      {local ? (
        <Shield size={14} />
      ) : secure ? (
        <LockKeyhole size={13} />
      ) : (
        <>
          <TriangleAlert size={14} />
          Not secure
        </>
      )}
    </span>
  );
}

export function AddressDisplay({ url }: { url: string }) {
  const parsed = URL.parse(url);
  if (!parsed || !url.startsWith(parsed.origin) || !["https:", "http:"].includes(parsed.protocol))
    return null;
  return (
    <span aria-hidden="true" className="address-display truncate" dir="ltr">
      {parsed.protocol === "https:" ? parsed.host : parsed.origin}
      <span className="subtle">{url.slice(parsed.origin.length)}</span>
    </span>
  );
}

export function Icon({
  label,
  icon: Graphic,
  description,
  click,
  disabled = false,
  active = false,
}: {
  label: string;
  icon: LucideIcon;
  description?: string;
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
      aria-description={description}
      data-active={active}
      disabled={disabled}
      onClick={click}
    >
      <Graphic size={16} />
    </button>
  );
}

export function useArming(approvalList?: string) {
  const [armed, arm] = useState(false);
  const readyAt = useRef(Infinity);
  const pressed = useRef<EventTarget | null>(null);
  const check = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function reset() {
      clearTimeout(timer);
      pressed.current = null;
      readyAt.current = Infinity;
      arm(false);
      timer = setTimeout(() => {
        readyAt.current = performance.now();
        arm(true);
      }, promptDelay);
    }
    reset();
    if (!approvalList) return () => clearTimeout(timer);

    const targets = Array.from(
      document.querySelectorAll(
        ".review .primary, .review .site-access, .review [data-resolution]",
      ),
    );
    const positions = () =>
      targets
        .map((button) => {
          const { x, y, width, height } = button.getBoundingClientRect();
          return [x, y, width, height].join(",");
        })
        .join("/");
    let previous = positions();
    function measure() {
      const current = positions();
      if (current !== previous) reset();
      previous = current;
    }
    // Check on input too, in case the browser has laid out a change but hasn't
    // delivered the resize or scroll notification yet.
    check.current = measure;
    const observer = new ResizeObserver(measure);
    for (const card of document.querySelectorAll(".review, .agents, main")) observer.observe(card);
    window.addEventListener("scroll", measure, true);
    window.addEventListener("resize", measure);
    return () => {
      clearTimeout(timer);
      check.current = () => {};
      observer.disconnect();
      window.removeEventListener("scroll", measure, true);
      window.removeEventListener("resize", measure);
    };
  }, [approvalList]);
  const guard: HTMLAttributes<HTMLElement> = {
    onPointerDownCapture(e) {
      check.current();
      pressed.current = armed && e.timeStamp >= readyAt.current ? e.target : null;
    },
    onPointerCancelCapture() {
      pressed.current = null;
    },
    onKeyDownCapture(e) {
      check.current();
      if ((e.key === "Enter" || e.key === " ") && (e.repeat || e.timeStamp < readyAt.current))
        e.preventDefault();
    },
    onClickCapture(e) {
      check.current();
      if (
        !activation(armed && e.timeStamp >= readyAt.current, e.detail, pressed.current === e.target)
      )
        e.stopPropagation();
      pressed.current = null;
    },
  };
  return { armed, guard };
}
