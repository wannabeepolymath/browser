import type { ClickInfo } from "@pool/browser-runtime";
import type { Consequence } from "@pool/protocol";

// ponytail: English names cannot reveal what a click handler does. Prefer per-site rules
// or site-declared actions when available.
export function classifyClick(info: ClickInfo, identity: boolean): "browse" | Consequence {
  if (info.ambiguous) return "submit";
  if (info.link) return "browse";
  const sensitive = info.submits && (info.password || info.payment);
  const search = info.submits && info.method === "get" && !info.implicitWrite;
  if (!sensitive && (!identity || search)) return "browse";
  const name = info.name;
  return;
  (info.submits && info.payment) ||
  /\b(buy|pay|purchase|order|checkout|subscribe|book)\b/i.test(name)
    ? "purchase"
    : /\b(send|post|publish|transfer)\b/i.test(name)
      ? "send"
      : /\b(delete|remove)\b/i.test(name)
        ? "delete"
        : info.submits || /\bconfirm\b/i.test(name)
          ? "submit"
          : "browse";
}
