import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { agentAppearance, agentBadge, agentNoticeOptions, tileCaption } from "./agent-appearance";
import type { Centre } from "./agent-model";
import { defaults, preferences } from "./model";

const id = "9ebc2815-9234-4063-a17a-9cbbc78130ba";
const custom = { icon: "Compass", colour: "Violet" } as const;
const fallback = { icon: "Default", colour: "Default" } as const;

test("appearance follows the agent ID independently of chat, task order and display names", () => {
  const settings = agentAppearance.parse({
    theme: "dark",
    density: "compact",
    border: true,
    minimal: true,
    columns: "3",
    previews: false,
    badges: { [id]: custom, chat: { icon: "Bot", colour: "Blue" } },
  });
  expect(agentBadge(settings, id)).toEqual(custom);
  expect(agentBadge(settings, "chat").icon).toBe("Bot");
  expect(agentBadge(settings, crypto.randomUUID())).toEqual(fallback);
  expect(agentBadge(undefined, id)).toEqual(fallback);
  expect(agentAppearance.parse({})).toEqual({});
  expect(preferences.parse(defaults).agentAppearance).toBeUndefined();
  expect(preferences.parse({ ...defaults, agentAppearance: settings }).agentAppearance).toEqual(
    settings,
  );
  for (const invalid of [
    { columns: "0" },
    { theme: "purple" },
    { density: "huge" },
    { previews: "yes" },
    { badges: { Alice: custom } },
    { badges: { [id]: { ...custom, icon: "file:///icon" } } },
    { badges: { [id]: { ...custom, colour: "url(example)" } } },
  ])
    expect(agentAppearance.safeParse(invalid).success).toBeFalse();
});

test("the local alert sound is opt-in", () => {
  expect(agentNoticeOptions()).toEqual({ silent: true });
  expect(agentNoticeOptions({ sound: false })).toEqual({ silent: true });
  expect(agentNoticeOptions(agentAppearance.parse({ sound: true }))).toEqual({
    silent: false,
    sound: "Pop",
  });
});

test("a preview can have no host, and only the matching tab can supply its caption", () => {
  const frame = { tabId: "a", host: "survey.test" };
  expect(tileCaption("a", frame, true)).toBe("survey.test");
  expect(tileCaption("a", { ...frame, host: null }, true)).toBe("Preview");
  expect(tileCaption("a", undefined, true)).toBe("No preview yet");
  expect(tileCaption("b", frame, true)).toBe("No preview yet");
  expect(tileCaption("a", frame, false)).toBe("Previews off");
});

test("both grid buttons expose their tab number with and without thumbnails", async () => {
  Object.assign(globalThis, { window: { browzer: {} } });
  try {
    const { Grid } = await import("./agents");
    const { AgentContext } = await import("./agent-controls");
    const data: Centre = {
      agents: [{ id, name: "Scout", connected: true }],
      cards: [
        {
          id: "task",
          agent: { id },
          live: true,
          state: "running",
          tabs: ["a", "b"],
          handoffs: [],
          recent: [],
          start: 1,
          lastAt: 1,
          revision: 1,
          tail: 1,
          currentOrigin: null,
          humanSignIn: false,
        },
      ],
      emergencyStopped: false,
      stale: false,
      verifications: [],
      changes: [],
      grants: [],
      identities: [],
      signIn: null,
      approvals: [],
      held: {},
    };
    for (const previews of [true, false]) {
      const grid = createElement(Grid, { data, open: () => {} });
      const value = { previews, columns: "2" as const, badges: { [id]: custom } };
      const html = renderToStaticMarkup(createElement(AgentContext.Provider, { value }, grid));
      expect(html).toContain('data-agent-colour="Violet"');
      expect(html).toContain(previews ? "No preview yet" : "Previews off");
      expect(html).toContain("Watch tab 1");
      expect(html).toContain("Watch tab 2");
      expect(html).not.toMatch(/<span[^>]*aria-hidden="true"[^>]*>.*?Watch tab/s);
    }
  } finally {
    Reflect.deleteProperty(globalThis, "window");
  }
});
