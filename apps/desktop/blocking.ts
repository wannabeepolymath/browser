import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  Config,
  type ElectronRequestType,
  FiltersEngine,
  parseFilters,
  Request,
} from "@ghostery/adblocker";
// @ts-expect-error Node native type stripping requires the explicit TypeScript extension.
import { maxFilterRuleBytes } from "./model.ts";

export type Blocker = FiltersEngine | "unavailable";

export function buildBlocker(easyList: string, easyPrivacy: string): Blocker {
  try {
    const config = new Config({
      loadCosmeticFilters: false,
      loadGenericCosmeticsFilters: false,
      loadCSPFilters: false,
      enableHtmlFiltering: false,
      enableMutationObserver: false,
      enablePushInjectionsOnNavigationEvents: false,
    });
    const lists = [easyList, easyPrivacy].map((text) =>
      parseFilters(text, config).networkFilters.filter(
        (rule) => !rule.isRedirect() && !rule.isRemoveParam(),
      ),
    );
    if (lists.some((rules) => !rules.length)) return "unavailable";
    return new FiltersEngine({ config, networkFilters: lists.flat() });
  } catch {
    return "unavailable";
  }
}

// ponytail: refresh both lists and their hashes only with releases.
// Call after the first window opens. Reading is async, parsing is synchronous.
export async function loadBlocker(directory: string, cache?: string): Promise<Blocker> {
  try {
    const [ads, privacy] = await Promise.all([
      readFile(join(directory, "easylist.txt")),
      readFile(join(directory, "easyprivacy.txt")),
    ]);
    // Arbitrary text can be a valid filter. Reject damaged snapshots before parsing.
    const adsHash = createHash("sha256").update(ads).digest("hex");
    const privacyHash = createHash("sha256").update(privacy).digest("hex");
    if (
      adsHash !== "33775de6c512217997cb07b1f9e615eaee4866c4f580383c0b80a9d0505347e2" ||
      privacyHash !== "c11af9ffbb4a376dd63004c8e099febb8be591ae7141a400507dd550869ccda3"
    )
      return "unavailable";
    if (cache) {
      try {
        const saved = FiltersEngine.deserialize(await readFile(cache));
        if (saved.hasList("easylist", adsHash) && saved.hasList("easyprivacy", privacyHash))
          return saved;
      } catch {
        // Missing, corrupt or from another engine version. Rebuild from the verified lists.
      }
    }
    const engine = buildBlocker(ads.toString(), privacy.toString());
    if (cache && engine !== "unavailable") {
      try {
        engine.lists.set("easylist", adsHash);
        engine.lists.set("easyprivacy", privacyHash);
        await writeFile(cache, engine.serialize());
      } catch {
        // A read-only cache still leaves a working in-memory engine.
      }
    }
    return engine;
  } catch {
    return "unavailable";
  }
}

// The cache and the original engine contain bundled rules only. Always extend a fresh
// copy so removing a rule also removes its effect, including exceptions.
export function applyFilterRules(
  bundled: Blocker,
  text: string,
  commit: (engine: FiltersEngine, skipped: number, line?: number) => void,
): string {
  const excess = Buffer.byteLength(text) - maxFilterRuleBytes;
  if (excess > 0)
    return `Use 256 KB or less. Remove ${excess.toLocaleString()} byte${excess === 1 ? "" : "s"}. Your rules haven’t changed.`;
  if (bundled === "unavailable") return "Couldn’t load the blocking lists. Try again later.";
  try {
    // Ask Ghostery to identify cosmetics too, so unsupported lines count in the result.
    const { networkFilters, cosmeticFilters, notSupportedFilters } = parseFilters(text);
    const rules = networkFilters.filter(
      (rule) =>
        !rule.isRedirect() &&
        !rule.isRemoveParam() &&
        !rule.isCSP() &&
        !rule.isHtmlFilteringRule() &&
        !rule.isGenericHide() &&
        !rule.isSpecificHide(),
    );
    const skipped =
      notSupportedFilters.length + cosmeticFilters.length + networkFilters.length - rules.length;
    const engine = rules.length ? FiltersEngine.deserialize(bundled.serialize()) : bundled;
    if (rules.length) engine.update({ newNetworkFilters: rules });
    // Only unsupported entries carry a source location. Don't guess for cosmetic rules.
    const first = notSupportedFilters[0];
    const line = first && first.lineNumber + 1;
    commit(engine, skipped, line);
    const saved = `${rules.length} rule${rules.length === 1 ? "" : "s"} saved`;
    if (!skipped) return saved;
    const hint = line ? `. Check line ${line}.` : "";
    return `${saved}, ${skipped} line${skipped === 1 ? "" : "s"} not understood${hint}`;
  } catch {
    return "Couldn’t apply your rules. Your previous rules are still in use.";
  }
}

type BlockingRequest = {
  url: string;
  resourceType: ElectronRequestType;
  documentUrl: string | undefined;
  enabled: boolean;
  exemptHosts: ReadonlySet<string>;
};

function webUrl(value: string) {
  const url = URL.parse(value);
  return url?.protocol === "https:" || url?.protocol === "http:" ? url : null;
}

export function shouldBlock(blocker: Blocker, request: BlockingRequest): boolean {
  try {
    const { url, resourceType, documentUrl, enabled, exemptHosts } = request;
    if (!enabled || blocker === "unavailable" || resourceType === "mainFrame") return false;
    const page = webUrl(documentUrl ?? "");
    if (!page || exemptHosts.has(page.hostname) || !webUrl(url)) return false;
    return blocker.match(Request.fromRawDetails({ url, type: resourceType, sourceUrl: page.href }))
      .match;
  } catch {
    return false;
  }
}
