// Copied into the hidden profile's bin with a pinned Bun shebang by smoke.mjs.
import assert from "node:assert/strict";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const state = readFileSync(join(import.meta.dir, "state"), "utf8");
const command = process.argv.slice(2).join(" ");
if (command === "--version") {
  console.log(
    import.meta.file === "claude"
      ? "2.1.358 (Claude Code)"
      : `codex-cli ${state === "old" ? "0.170.0" : "0.180.0"}`,
  );
  process.exit(0);
}
if (command === "auth status") process.exit(0);
if (command === "login status") {
  if (state === "signedOut") {
    console.error("Not logged in");
    process.exit(1);
  }
  process.exit(0);
}
assert.equal(command, "app-server");
writeFileSync(join(import.meta.dir, "pid"), String(process.pid));
const send = (msg) => console.log(JSON.stringify(msg));
let turn = 0;
const event = (method, params) =>
  send({ method, params: { threadId: "thread", turnId: String(turn), ...params } });
const text = (delta) => event("item/agentMessage/delta", { itemId: "msg", delta });
const finish = (status) => event("turn/completed", { turn: { id: String(turn), status } });
const commandItem = { type: "commandExecution", id: "cmd", command: "git status --short" };
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  switch (method) {
    case "initialize":
      reply({});
      break;
    case "initialized":
      break;
    case "account/read":
      reply({ account: { type: "chatgpt" } });
      break;
    case "thread/start":
      assert.equal(realpathSync(params.cwd), realpathSync(join(import.meta.dir, "../Project")));
      assert.equal(process.cwd(), realpathSync(params.cwd));
      assert.ok(params.config.mcp_servers.browzer.command);
      reply({ thread: { id: "thread" } });
      break;
    case "mcpServerStatus/list":
      reply({
        data: [{ name: "browzer", runtimeStatus: "connected", tools: { tabs: {}, read: {} } }],
      });
      break;
    case "model/list": {
      assert.deepEqual(params, { includeHidden: false, limit: 64 });
      if (state === "unavailable") break;
      const small = {
        model: "small",
        displayName: "Fast <preview>",
        hidden: false,
        isDefault: true,
        supportedReasoningEfforts: [{ reasoningEffort: "low" }],
      };
      const large = {
        model: "large",
        displayName: "Deep reasoning",
        hidden: false,
        isDefault: false,
        supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
      };
      reply({
        data: [small, large, { ...large, model: "secret", hidden: true }],
        nextCursor: null,
      });
      break;
    }
    case "turn/start":
      assert.deepEqual(params, {
        threadId: "thread",
        input: [{ type: "text", text: params.input[0].text }],
        ...(state === "installed" && !turn && { model: "large", effort: "high" }),
      });
      reply({ turn: { id: String(++turn) } });
      if (state === "unavailable") {
        text("Still here.");
        finish("completed");
        break;
      }
      if (turn === 1 && params.input[0].text.startsWith("--- Owner-supplied page content")) {
        assert.match(params.input[0].text, /Page text:\n> Updated reading list/);
        assert.match(
          params.input[0].text,
          /--- End page content ---\n\nSummarise this page in one line\.$/,
        );
        text("Summary received.");
        finish("completed");
        break;
      }
      if (turn > 2) {
        const prompt = params.input[0].text;
        assert.match(prompt, /^> URL: http:\/\/127\.0\.0\.1:\d+\/books$/m);
        assert.doesNotMatch(prompt, /private|fragment|hidden|secret/);
        if (turn === 3) assert.match(prompt, /Page text:\n> Local reading list/);
        else assert.match(prompt, /Selection:\n> reading\n--- End page content ---/);
        text(turn === 3 ? "Page received." : "Selection received.");
        finish("completed");
        break;
      }
      if (turn > 1) {
        text("Checking the latest changes…");
        break;
      }
      text("I’ll check the working tree");
      await Bun.sleep(75);
      text(" before comparing it with the open page.");
      event("item/started", { item: commandItem });
      send({
        id: "review",
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "thread",
          turnId: String(turn),
          itemId: "cmd",
          command: commandItem.command,
        },
      });
      break;
    case "turn/interrupt":
      reply({});
      finish("interrupted");
      break;
    default: {
      assert.equal(id, "review");
      assert.deepEqual(result, { decision: "accept" });
      event("item/completed", { item: { ...commandItem, status: "completed" } });
      const item = { type: "mcpToolCall", id: "tool", server: "browzer", tool: "tabs" };
      event("item/started", { item });
      event("item/completed", { item: { ...item, status: "completed" } });
      text("The working tree is clean. I found one open tab.\n\n```sh\ngit status --short\n```");
      finish("completed");
    }
  }
}
