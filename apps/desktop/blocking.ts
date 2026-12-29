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
