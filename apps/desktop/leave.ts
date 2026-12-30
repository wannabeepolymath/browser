import type { WebContents } from "electron";
import { internal, type Tabs, tabList } from "./model";

export function handleUnload(page: WebContents, leave: () => boolean) {
  page.on("will-prevent-unload", (event) => {
    // In Electron preventing this event overrides the page's veto.
    if (internal(page.getURL()) || leave()) event.preventDefault();
  });
}

function closePage(page: WebContents) {
  return new Promise<boolean>((resolve) => {
    const closed = () => resolve(true);
    page.once("destroyed", closed);
    // Runs after handleUnload, so Leave still waits for actual destruction.
    page.once("will-prevent-unload", (event) => {
      if (!event.defaultPrevented) {
        page.off("destroyed", closed);
        resolve(false);
      }
    });
    page.close({ waitForBeforeUnload: true });
  });
}

type Owner = { tabs: Tabs; views: Map<string, { webContents: WebContents }> };

export async function closeInOrder({ tabs, views }: Owner, targets = tabs.all) {
  const closed: string[] = [];
  for (const { id } of targets) {
    const page = views.get(id)?.webContents;
    if (page && !page.isDestroyed() && !(await closePage(page))) {
      // Keep the original model for session restore unless a page cancels.
      for (const previous of closed) {
        tabs.select(previous);
        tabs.close(previous);
        // Closing a space's last tab creates a fresh home tab with no view yet.
        if (!views.has(tabs.active.id)) tabs.active.asleep = true;
      }
      tabs.select(id);
      return false;
    }
    views.delete(id);
    closed.push(id);
  }
  return true;
}

export async function closeOlderTabs(
  owner: Owner & { closePages: (targets: Tabs["all"]) => Promise<boolean> },
  space: string,
  ids: string[],
) {
  const { tabs, views } = owner;
  if (tabs.current.id !== space) return false;
  const requested = new Set(ids);
  const targets = tabList(tabs.current).stale.filter((t) => requested.has(t.id));
  if (!targets.length || !(await owner.closePages(targets))) return false;
  // A page can take time to unload. Never remove a replacement view, or a tab
  // that became active, pinned or audible while a leave prompt was open.
  const unloaded = targets.filter((t) => !views.has(t.id));
  const removed = new Set(
    tabs.clearStale(
      space,
      unloaded.map((t) => t.id),
    ),
  );
  for (const t of unloaded) if (!removed.has(t.id)) t.asleep = true;
  return true;
}
