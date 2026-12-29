import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { closeInOrder, handleUnload } from "./leave";
import { Tabs } from "./model";

function fixture(states: string[], answers: boolean[] = [], privateMode = false) {
  const tabs = new Tabs();
  const views = new Map<string, { webContents: WebContents }>();
  const questions: number[] = [];
  const closed: number[] = [];
  const owner = { tabs, views, profile: { privateMode } };
  const pages = states.map((state, index) => {
    const tab = index ? tabs.open() : tabs.active;
    if (state === "sleeping") {
      tab.asleep = true;
      return tab;
    }
    const page = Object.assign(new EventEmitter(), {
      isDestroyed: () => state === "destroyed",
      getURL: () => (state === "internal" ? "browzer://new/" : "https://draft.example/"),
      close(options?: Electron.CloseOpts) {
        if (options?.waitForBeforeUnload && (state === "object" || state === "internal")) {
          const event = {
            defaultPrevented: false,
            preventDefault() {
              this.defaultPrevented = true;
            },
          };
          page.emit("will-prevent-unload", event);
          if (!event.defaultPrevented) return;
        }
        closed.push(index);
        queueMicrotask(() => page.emit("destroyed"));
      },
    });
    const webContents = page as unknown as WebContents;
    handleUnload(webContents, () => {
      questions.push(index);
      return answers.shift() ?? false;
    });
    views.set(tab.id, { webContents });
    return tab;
  });
  return { run: () => closeInOrder(owner), tabs, views, pages, questions, closed };
}

test("silent pages close in order, skipping sleeping tabs", async () => {
  const f = fixture(["quiet", "sleeping", "internal", "quiet", "destroyed"]);
  expect(await f.run()).toBe(true);
  expect(f.questions).toEqual([]);
  expect(f.closed).toEqual([0, 2, 3]);
  expect(f.views.size).toBe(0);
  expect(f.tabs.all).toEqual(f.pages); // Still available for quit's session snapshot.
});

test("Leave closes once and continues", async () => {
  const f = fixture(["object", "quiet"], [true]);
  expect(await f.run()).toBe(true);
  expect(f.questions).toEqual([0]);
  expect(f.closed).toEqual([0, 1]);
});

for (const privateMode of [false, true]) {
  test(`Stay selects the page and preserves later tabs (private: ${privateMode})`, async () => {
    const f = fixture(["object", "object"], [false, true, true], privateMode);
    expect(await f.run()).toBe(false);
    expect(f.questions).toEqual([0]);
    expect(f.pages[0]).toBe(f.tabs.active);
    expect(f.closed).toEqual([]);
    expect(await f.run()).toBe(true);
    expect(f.closed).toEqual([0, 1]);
  });
}

test("Leave then Stay removes only the closed prefix across spaces", async () => {
  const f = fixture(["object", "object", "quiet"], [true, false]);
  const last = f.tabs.addSpace("Study", "Sage");
  expect(await f.run()).toBe(false);
  expect(f.questions).toEqual([0, 1]);
  expect(f.closed).toEqual([0]);
  expect(f.pages[1]).toBe(f.tabs.active);
  expect(f.tabs.all).toEqual([...f.pages.slice(1), last]);
});

test("Stay in a second space leaves the emptied first space usable", async () => {
  const f = fixture(["quiet", "object"], [false]);
  const other = f.tabs.addSpace("Study", "Sage");
  const [first] = f.tabs.state.spaces;
  const moved = first?.tabs.pop();
  if (!moved) throw Error("Missing page");
  f.tabs.current.tabs.push(moved);
  f.tabs.select(other.id);
  expect(await f.run()).toBe(false);
  expect(f.tabs.active).toBe(moved);
  expect(first?.tabs[0]?.asleep).toBe(true);
});
