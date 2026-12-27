import type { ClickInfo } from "@pool/browser-runtime";
import type { Consequence } from "@pool/protocol";

// ponytail: English names cannot reveal what a click handler does. GET links that write,
// unnamed or non-English handlers and effects triggered by field edits can escape review.
// Prefer per-site rules or site-declared actions when available.
export function classifyClick(info: ClickInfo): "browse" | Consequence {
  if (info.ambiguous) return "submit";
  if (info.link) return "browse";
  const name = info.name;
  if (
    (info.submits && info.payment) ||
    /\b(buy|pay|purchase|order|checkout|subscribe|book)\b/i.test(name)
  )
    return "purchase";
  if (/\b(send|post|publish|transfer)\b/i.test(name)) return "send";
  if (/\b(delete|remove)\b/i.test(name)) return "delete";
  // A form can default to GET even when its submit handler writes via JavaScript.
  if (/\b(confirm|submit)\b/i.test(name)) return "submit";
  return info.submits && (info.method !== "get" || info.implicitWrite || info.password)
    ? "submit"
    : "browse";
}
