import type { ClickInfo } from "@browzer/browser-runtime";
import type { Consequence } from "@browzer/protocol";

// ponytail: English names cannot reveal what a click handler does. GET links that write,
// unnamed or non-English handlers and effects triggered by field edits can escape review.
// Prefer per-site rules or site-declared actions when available.
export function classifyClick(info: ClickInfo, shared = false): "browse" | Consequence {
  if (info.ambiguous) return "submit";
  const reviewAccount = shared && info.nameConsequence === "account";
  if (info.link) return reviewAccount ? "submit" : "browse";
  if (info.submits && info.payment) return "purchase";
  if (reviewAccount) return "submit";
  if (info.nameConsequence && info.nameConsequence !== "account") return info.nameConsequence;
  // A form can default to GET even when its submit handler writes via JavaScript.
  return info.submits && (info.method !== "get" || info.implicitWrite || info.password)
    ? "submit"
    : "browse";
}
