import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { agentAppearance, agentBadge, agentNoticeOptions, tileCaption } from "./agent-appearance";
import type { Centre } from "./agent-model";
import type { ChatState } from "./chat/host";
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

test("grid reserves previews by preference and keeps each Watch target distinct", async () => {
  Object.assign(globalThis, { window: { browzer: {} } });
  try {
    const { Grid } = await import("./agents");
    const { AgentContext } = await import("./agent-controls");
    const { WatchContext } = await import("./ui");
    const data: Centre = {
      agents: [{ id, name: "Scout", connected: true }],
      cards: [
        {
          id: "task",
          agent: { id },
          objective: "Compare two routes",
          live: true,
          state: "running",
          tabs: ["a", "b"],
          handoffs: [],
          recent: [],
          start: 1,
          lastAt: 1,
          revision: 1,
          tail: 1,
          currentOrigin: "https://task-only.test",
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
    function render(previews: boolean, selected = "") {
      const grid = createElement(Grid, { data, now: 184001, open: () => {} });
      const value = { previews, columns: "2" as const, badges: { [id]: custom } };
      const watch = {
        selected,
        frame: null,
        setFrame() {},
        select() {},
        setPanel() {},
        stage: false,
        panel: false,
        narrow: false,
        clipped: false,
      };
      return renderToStaticMarkup(
        createElement(
          WatchContext.Provider,
          { value: watch },
          createElement(AgentContext.Provider, { value }, grid),
        ),
      );
    }
    for (const previews of [true, false]) {
      const html = render(previews);
      expect(html).toContain('data-agent-colour="Violet"');
      expect(html).toContain('title="Scout"');
      expect(html.match(/title="Compare two routes"/g)).toHaveLength(1);
      expect(html.match(/data-tile="/g)).toHaveLength(2);
      expect(html.match(/<fieldset/g)).toHaveLength(1);
      expect(html).toContain(previews ? "No preview yet" : "Previews off");
      expect(html.match(/class="tile-preview"/g) ?? []).toHaveLength(previews ? 2 : 0);
      expect(html).not.toContain("task-only.test");
      expect(html).not.toContain("<img");
      expect(html).toContain("3m 4s elapsed");
      expect(html).toContain("Tab 1 of 2");
      expect(html).toContain("Tab 2 of 2");
      expect(html.match(/class="tile-position /g)).toHaveLength(2);
      expect(html).not.toMatch(/class="tile-preview">[^<]*Tab [12] of 2/);
      expect(html).toContain("Watch tab 1");
      expect(html).toContain("Watch tab 2");
      expect(html).not.toMatch(/<span[^>]*aria-hidden="true"[^>]*>.*?Watch tab/s);
    }
    const card = data.cards[0];
    if (!card) throw Error("Missing task");
    card.start = 0;
    expect(render(true)).toContain("Time unavailable");
    expect(render(true)).not.toContain("elapsed");
    card.start = 1;
    const [watching, sibling] = render(true, "a").split("</button>");
    expect(watching).toContain("Preview open");
    expect(watching).not.toContain("Live");
    expect(sibling).toContain("No preview yet");
    data.held.b = 0;
    const [other, held] = render(true).split("</button>");
    expect(other).toContain("Driving tab 2");
    expect(other).not.toContain(">You’re driving<");
    expect(held).toContain(">You’re driving<");
    delete data.held.b;
    card.handoffs = [
      { at: 1, text: "Asked you to take over", agent: false, request: { tabId: "b", reason: "" } },
    ];
    const [first, second] = render(true).split("</button>");
    expect(first).toContain('data-attention="false"');
    expect(second).toContain('data-attention="true"');
    expect(first).not.toContain("Takeover requested");
    expect(second).toContain("Takeover requested");
    expect(render(false)).toContain("Takeover requested");
    expect(second?.indexOf("Takeover requested")).toBeLessThan(
      second?.indexOf("tile-preview") ?? 0,
    );
    card.handoffs = [];
    card.state = "waiting_auth";
    expect(render(true)).not.toContain("Waiting for sign-in");
    card.tabs = ["b"];
    expect(render(true)).toContain("View sign-in");
    expect(render(true, "b")).not.toContain("View sign-in");
    expect(render(true)).toContain("Waiting for sign-in");
    expect(render(true)).toContain("task-only.test");
    expect(render(false)).not.toContain("task-only.test");
    expect(render(true, "b")).not.toContain("task-only.test");
    card.state = "waiting_website";
    expect(render(true)).toContain("Waiting for the site");
    data.held.b = 0;
    expect(render(true)).toContain("You’re driving");
    expect(render(true)).not.toContain("Waiting for the site");
    expect(render(true)).not.toContain("task-only.test");
    delete data.held.b;
    card.state = "human_controlled";
    expect(render(true)).not.toContain("task-only.test");
  } finally {
    Reflect.deleteProperty(globalThis, "window");
  }
});

test("chat keeps review and model controls available after the notice is dismissed", async () => {
  Object.assign(globalThis, { window: { browzer: {} } });
  try {
    const { Conversation } = await import("./chat");
    const chat: ChatState = {
      status: "ready",
      agents: [{ agent: "codex", status: "supported", auth: "signedIn" }],
      models: [
        {
          model: "test",
          displayName: "Test model",
          hidden: false,
          isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: "high" }],
        },
      ],
      folder: "/research",
      nextFolder: "/research",
      items: [],
      permissions: [],
      memoryCount: 0,
      memoryDeleted: false,
      reading: false,
      minimum: "1",
      sent: 0,
      message: "",
      tools: null,
    };
    for (const chatNoticeDismissed of [false, true]) {
      const html = renderToStaticMarkup(
        createElement(Conversation, {
          chat,
          waiting: 1,
          prefs: { ...defaults, chatNoticeDismissed },
          close() {},
          review() {},
        }),
      );
      expect(html).toContain("Review in Agents");
      expect(html).toContain("task needs you");
      expect(html).toContain("Change for next chat");
      expect(html.includes("misleading instructions")).toBe(!chatNoticeDismissed);
      expect(html.includes('aria-label="Dismiss notice"')).toBe(!chatNoticeDismissed);
      expect(html).toMatch(/>Model<.*<select.*>Effort<.*<select.*aria-label="Message Codex"/s);
      expect(html).toContain('aria-label="Attach this page"');
      expect(html).toContain('aria-label="Send"');
    }
    function view(state: ChatState, prefs = defaults, short = false) {
      return renderToStaticMarkup(
        createElement(Conversation, {
          chat: state,
          short,
          waiting: 0,
          prefs,
          close() {},
          review() {},
        }),
      );
    }
    const message = { type: "user" as const, at: 1, text: "Check the reading list." };
    const title = (state: ChatState, short = false) =>
      view(state, defaults, short).match(
        /<bdi[^>]*data-conversation-title=""[^>]*>([^<]+)<\/bdi>/,
      )?.[1];
    expect(title(chat)).toBe("New conversation");
    const readingReply = { type: "assistant" as const, text: "I found three books.", at: 2 };
    const selected = { id: "reading", items: [message, readingReply] };
    const savedView = view({
      ...chat,
      history: { enabled: true, rows: [{ id: selected.id, title: message.text, at: 2 }], selected },
    });
    expect(savedView.split("<section")[0]).toContain(message.text);
    expect(savedView).toContain("Read-only copy on this Mac");
    expect(savedView).not.toContain("Save as task");
    for (const html of [savedView, view({ ...chat, items: selected.items })]) {
      expect(html).toContain('<article aria-label="You"');
      expect(html).toContain('<article aria-label="Codex"');
    }
    const single = { ...chat, items: selected.items };
    expect(title(single)).toBeUndefined();
    expect(view(single)).toContain("Codex chat");
    expect(view(single)).not.toContain(">Attach page<");
    expect(view(single)).toContain(`>${message.text}</p>`);
    const multiple = { ...chat, items: [message, readingReply, { ...message, text: "Again" }] };
    expect(title(multiple)).toBeUndefined();
    expect(view(multiple)).toContain(`>${message.text}</p>`);
    expect(title(multiple, true)).toBe(message.text);
    expect(title({ ...chat, items: [{ ...message, type: "assistant" }] })).toBe("Conversation");
    expect(
      title({ ...chat, items: [{ ...message, text: "a".repeat(200) }, message] }, true),
    ).toHaveLength(100);
    expect(title({ ...chat, folder: "", items: [] })).toBeUndefined();
    const choosingFolder = view({ ...chat, folder: "", nextFolder: "", status: "closed" });
    expect(choosingFolder).toContain("Choose folder");
    expect(choosingFolder).not.toContain('aria-label="New conversation"');
    expect(choosingFolder).toContain('aria-label="Chat history"');
    expect(view(chat)).toContain('aria-label="New conversation"');
    expect(view({ ...chat, savingHistory: true })).toContain("Chat history on this Mac");
    expect(view({ ...chat, savingHistory: false })).toContain("This chat won’t be saved.");
    const offline = view({
      ...chat,
      items: [message],
      tools: { type: "browserTools", status: "failed", message: "Disconnected" },
    });
    expect(offline).toContain("Browser tools unavailable");
    expect(offline.indexOf("Browser tools unavailable")).toBeLessThan(
      offline.indexOf('aria-label="Conversation"'),
    );
    expect(offline).toContain('data-align-end="true"');
    for (const pending of [{ reading: true }, { status: "running" as const }]) {
      const busy = view({ ...chat, ...pending, items: [message] });
      expect(busy).toContain('data-align-end="true"');
      const input = busy.match(/<textarea[^>]+>/)?.[0];
      expect(input).toContain('readOnly=""');
      expect(input).not.toContain('disabled=""');
    }
    expect(view(chat).match(/<textarea[^>]+>/)?.[0]).not.toContain('readOnly=""');
    const online = view({
      ...chat,
      tools: { type: "browserTools", status: "connected", count: 2 },
    });
    expect(online).toContain("2 browser tools connected");
    expect(online).not.toContain("Browser tools unavailable");
    const signedOut = view({ ...chat, status: "signedOut" });
    expect(signedOut).toContain('data-align-end="false"');
    expect(signedOut).toContain("codex login");
    expect(signedOut).toContain("Copy command");
    const setup: ChatState = {
      ...chat,
      folder: "",
      status: "signedOut",
      agents: [...chat.agents, { agent: "claude", status: "supported", auth: "unknown" }],
    };
    for (const state of [setup, { ...setup, folder: "/work" }]) {
      const html = view(state);
      const log = html.match(/<section class="chat-log.*?<\/section>/s)?.[0];
      expect(log).toContain('tabindex="0"');
      expect(log).toMatch(/Copy command.*misleading instructions/s);
      expect(html.match(/Dismiss notice/g)?.length).toBe(
        view(chat).match(/Dismiss notice/g)?.length,
      );
    }
    expect(view(setup)).toMatch(/Copy command.*misleading instructions.*Claude Code.*<\/section>/s);
    expect(view(chat).split("</section>")[0]).not.toContain("misleading instructions");
    const dismissed = view(setup, { ...defaults, chatNoticeDismissed: true });
    expect(dismissed).not.toContain("Dismiss notice");
    expect(dismissed).toContain("Copy command");
    expect(view({ ...chat, agents: [] })).not.toContain("Copy command");
    expect(view(chat)).not.toContain("Copy command");
    expect(view(chat)).toContain("Open a webpage");
    const page = {
      key: "p",
      title: "Library",
      host: "example.test",
      path: "/books",
      icon: undefined,
    };
    const reply = {
      current: {
        text: "Compare these guides",
        folder: chat.folder,
        sent: 2,
        attached: "p",
        skipMemory: true,
      },
    };
    function reopen(patch: Partial<ChatState>, short = false, withPage = true) {
      return renderToStaticMarkup(
        createElement(Conversation, {
          chat: { ...chat, ...(withPage && { page }), sent: 2, memoryCount: 1, ...patch },
          short,
          reply,
          waiting: 0,
          prefs: defaults,
          close() {},
          review() {},
        }),
      );
    }
    expect(reopen({})).toContain("Compare these guides");
    const available = view({ ...single, page });
    expect(available).toContain(">Attach page<");
    expect(available).toContain('aria-label="Attach this page" aria-description="example.test"');
    expect(available).toContain(">example.test</bdi>");
    expect(available).not.toContain("example.test/books");
    expect(view(single)).not.toContain('aria-description="example.test"');
    expect(view({ ...single, page, memoryCount: 2 })).toContain("Include memory");
    expect(reopen({})).not.toContain(">Attach page<");
    expect(reopen({})).not.toContain('aria-description="example.test"');
    expect(reopen({})).toContain("Remove attached page");
    expect(reopen({})).not.toContain('checked=""');
    const compact = reopen({}, true);
    expect(compact).toContain('aria-label="Chat details');
    expect(compact).toContain("Sends selected text, or page text if none is selected.");
    expect(compact).toContain("example.test/books");
    expect(compact).toContain("Compare these guides");
    expect(compact).not.toContain('checked=""');
    for (const patch of [
      { memoryDeleted: true },
      { historyError: "Could not save this chat" },
      { page: { ...page, key: "other" } },
    ]) {
      expect(reopen(patch, true)).not.toContain('data-condensed="true"');
    }
    const changed = reopen({ page: { ...page, key: "other" } });
    expect(changed).toContain("Compare these guides");
    expect(changed).toContain("Dismiss page change");
    expect(changed).toContain("example.test/books");
    expect(changed.match(/aria-label="Attach this page"/g)).toHaveLength(1);
    expect(changed).toContain(">Attach page<");
    const unavailable = reopen({}, false, false);
    expect(unavailable).toContain("Dismiss page change");
    expect(unavailable).toContain("can’t be attached");
    expect(unavailable).toContain(">Dismiss page change<");
    expect(reopen({})).not.toContain("Dismiss page change");
    expect(unavailable).not.toContain('aria-label="Attach this page"');
    expect(unavailable).toContain("Compare these guides");
    expect(unavailable.match(/<button[^>]*aria-label="Send"[^>]*>/)?.[0]).toContain("disabled");
    expect(changed.match(/<button[^>]*aria-label="Send"[^>]*>/)?.[0]).toContain("disabled");
    for (const patch of [{ sent: 3 }, { folder: "/elsewhere" }, { status: "closed" as const }]) {
      const fresh = reopen(patch);
      expect(fresh).not.toContain("Compare these guides");
      expect(fresh).not.toContain("Remove attached page");
      expect(fresh).toContain('checked=""');
    }
    const starters = view({ ...chat, page });
    const shortPrompts = view({ ...chat, page }, defaults, true);
    expect(shortPrompts).toContain('title="New conversation">Chat</bdi>');
    expect(view({ ...chat, items: [message] }, defaults, true)).toContain(message.text);
    expect(shortPrompts).toMatch(
      /What’s shared\?.*page text if nothing is selected.*Summarise this page/s,
    );
    expect(view(chat, defaults, true)).not.toContain("What’s shared?");
    expect(starters).not.toContain("What’s shared?");
    expect(starters).toContain("draft a message");
    expect(view(chat)).toContain("draft a message");
    expect(view({ ...chat, status: "running" })).not.toContain("draft a message");
    expect(starters).not.toContain("Open a webpage");
    expect(starters).toContain("title, site and path");
    expect(starters).toContain("page text if nothing is selected");
    expect(starters).not.toContain("only the selection");
    expect(view(chat)).not.toContain("title, site and path");
    expect(view(chat)).toContain("What does this project do?");
    const saved = { ...defaults, chatModel: "test" };
    const fallback = "Using Codex defaults";
    expect(view({ ...chat, models: [] }, saved)).toContain(fallback);
    expect(view({ ...chat, models: [], status: "running" }, saved)).toContain(fallback);
    expect(view({ ...chat, models: [], status: "closed" }, saved)).not.toContain(fallback);
    expect(view(chat, saved)).not.toContain(fallback);
    const code = "  lines = 2\n  print(lines)";
    const answer = ["Result", "", "```py", code, "```", "", "Done"].join("\n");
    const response = (text: string) =>
      view({ ...chat, items: [{ type: "assistant", text, at: 2 }] });
    expect(response(answer)).toContain(`Result<pre>${code}\n</pre>Done`);
    expect(response("First\n\nSecond")).toContain("First\n\nSecond");
    expect(view({ ...chat, models: [] })).not.toContain(fallback);
    expect(view({ ...chat, status: "closed", models: [] }, saved)).toContain(
      "Start a new conversation",
    );
    expect(view(chat)).not.toContain("Start a new conversation");
    for (const nextFolder of ["", "/work/reading"]) {
      const html = renderToStaticMarkup(
        createElement(Conversation, {
          chat: { ...chat, nextFolder },
          waiting: 0,
          prefs: defaults,
          close() {},
          review() {},
        }),
      );
      expect(html).toContain(nextFolder ? "Next chat · reading" : "Change for next chat");
      expect(html).not.toContain("Next chat · /</span>");
      expect(html).not.toContain("Review in Agents");
    }
  } finally {
    Reflect.deleteProperty(globalThis, "window");
  }
});
