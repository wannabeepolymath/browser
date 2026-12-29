import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type ChatEvent, CodexChat } from "./codex";
import { fakeAgent } from "./fixtures/fake";

const chats: CodexChat[] = [];
afterEach(async () => {
  for (const chat of chats.splice(0)) await chat.close();
});

function session(
  script: string,
  accountRead = 'reply({account:{type:"chatgpt",planType:"plus"}})',
) {
  const { file, cwd } = fakeAgent(`
    import assert from "node:assert/strict";
    import {appendFileSync} from "node:fs";
    import {createInterface} from "node:readline";
    assert.deepEqual(process.argv.slice(2),["app-server"]);
    // Flush one batch per input so a turn and all its deltas share a read.
    const batch = [];
    const send = msg => {
      if (!batch.length) queueMicrotask(() => console.log(batch.splice(0).join("\\n")));
      batch.push(JSON.stringify(msg));
    };
    const event = (method,params) => send({method,params:{threadId:"t",turnId:"u",...params}});
    const complete = (status="completed",error=null) => event("turn/completed",{turn:{id:"u",status,error}});
    const expected = ["initialize","initialized","account/read","thread/start"];
    const lines = createInterface({input:process.stdin});
    lines.on("line", line => {
      const msg = JSON.parse(line);
      const {method,params,id} = msg;
      const reply = result => send({id,result});
      appendFileSync("requests", (method ?? id)+"\\n");
      assert(!("jsonrpc" in msg));
      if (expected.length) assert.equal(method,expected.shift());
      switch(method) {
        case "initialize":
          assert.equal(params.clientInfo.name,"browzer");
          assert(params.clientInfo.version);
          return reply({userAgent:"fake"});
        case "initialized": return assert.equal(id,undefined);
        case "account/read":
          assert.deepEqual(params,{refreshToken:false});
          ${accountRead}; return;
        case "thread/start":
          assert.deepEqual(params,{
            cwd:process.cwd(), ephemeral:true, sandbox:"read-only",approvalsReviewer:"user",
            approvalPolicy:{granular:{
              sandbox_approval:false,rules:false,skill_approval:false,
              request_permissions:false,mcp_elicitations:true,
            }},
          });
          return reply({thread:{id:"t"}});
        case "turn/start":
          assert.deepEqual(params,{threadId:"t",input:[{type:"text",text:"hello"}]});
      }
      ${script}
    });`);
  const events: ChatEvent[] = [];
  const done = Promise.withResolvers<void>();
  const chat = new CodexChat(file, cwd, (event) => {
    events.push(event);
    if (event.type === "closed" || event.type === "turnCompleted") done.resolve();
  });
  chats.push(chat);
  return {
    chat,
    events,
    done: done.promise,
    requests: () => readFileSync(`${cwd}/requests`, "utf8").trim().split("\n"),
  };
}

test("handshake, restrictive fresh thread, scoped streaming, tool metadata and completion", async () => {
  const { chat, events, done } = session(`
    reply({turn:{id:"u"}});
    const delta = (extra={}) => event("item/agentMessage/delta",{itemId:"m",delta:"bad",...extra});
    delta({threadId:"different"}); delta({turnId:"old"}); delta({delta:2}); delta({itemId:undefined});
    event("turn/completed",{turn:{id:"other",status:"completed"}});
    event("turn/completed",{turn:{id:"u",status:"inProgress"}});
    event("item/started",{});
    event("item/agentMessage/delta",{itemId:"m"});
    event("item/other",{itemId:"m",delta:"bad"});
    event("error",{});
    event("error",{error:{message:"transient"},willRetry:true});
    delta({delta:"Hi"});
    const tool = {id:"a",type:"mcpToolCall",server:"demo",tool:"tabs",arguments:{private:true}};
    event("item/started",{item:{...tool,status:"inProgress"}});
    event("item/completed",{item:{...tool,status:"completed",result:"private"}});
    delta({delta:" there"});
    complete();
    delta({turnId:undefined});
  `);
  await chat.send("hello");
  await done;
  const activity = { name: "tabs", server: "demo" };
  expect(events).toEqual([
    { type: "error", message: "transient" },
    { type: "textDelta", turnId: "u", itemId: "m", text: "Hi" },
    { type: "itemStarted", turnId: "u", itemId: "a", tool: { ...activity, status: "inProgress" } },
    { type: "itemCompleted", turnId: "u", itemId: "a", tool: { ...activity, status: "completed" } },
    { type: "textDelta", turnId: "u", itemId: "m", text: " there" },
    { type: "turnCompleted", turnId: "u", status: "completed" },
  ]);
  await chat.close();
  await expect(chat.send("hello")).rejects.toThrow("unavailable");
});

for (const answer of [
  "reply({account:null,requiresOpenaiAuth:true})",
  "reply({account:{}})",
  'reply({account:{type:"unknown"}})',
  'send({id,error:{code:-1,message:"private"}})',
  "process.exit(2)",
]) {
  test(`account gate: ${answer}`, async () => {
    const { chat, events, requests } = session("", answer);
    expect(await chat.ready).toBeFalse();
    await expect(chat.send("hello")).rejects.toThrow("unavailable");
    expect(events).toEqual([
      { type: "signedOut", message: "Sign in with Codex in your terminal." },
      { type: "closed" },
    ]);
    expect(requests()).toEqual(["initialize", "initialized", "account/read"]);
  });
}

test("refuses approvals, permission grants, MCP prompts and unknown methods", async () => {
  const methods = [
    "item/commandExecution/requestApproval",
    "item/fileChange/requestApproval",
    "item/permissions/requestApproval",
    "mcpServer/elicitation/request",
    "future/request",
  ];
  const { chat, events, done } = session(`
    if (method) {
      reply({turn:{id:"u"}});
      ${JSON.stringify(methods)}.forEach((method,i)=>send({method,id:String(i),params:{}}));
    } else {
      if (id === "0" || id === "1") assert.deepEqual(msg.result,{decision:"decline"});
      if (id === "2") assert.deepEqual(msg.result,{permissions:{},scope:"turn"});
      if (id === "3") assert.deepEqual(msg.result,{action:"decline",content:null});
      if (id === "4") {assert.equal(msg.error.code,-32601); complete();}
    }`);
  await chat.send("hello");
  await done;
  expect(events).toEqual([
    ...methods.map((method) => ({
      type: "error" as const,
      message: `Refused Codex request: ${method}`,
    })),
    { type: "turnCompleted", turnId: "u", status: "completed" },
  ]);
});

test("interrupt targets the active turn only and completion permits another turn", async () => {
  const { chat, events, done, requests } = session(`
    if (method === "turn/start") setTimeout(()=>reply({turn:{id:"u"}}),25);
    else {
      assert.equal(method,"turn/interrupt");
      assert.deepEqual(params,{threadId:"t",turnId:"u"});
      reply({}); complete("interrupted");
    }`);
  await chat.ready;
  await chat.interrupt();
  const pending = chat.send("hello");
  await expect(chat.send("hello")).rejects.toThrow("already active");
  await pending;
  await expect(chat.send("hello")).rejects.toThrow("already active");
  await chat.interrupt();
  await done;
  await chat.interrupt();
  await chat.send("hello");
  expect(events).toEqual([{ type: "turnCompleted", turnId: "u", status: "interrupted" }]);
  expect(requests().slice(4)).toEqual(["turn/start", "turn/interrupt", "turn/start"]);
});

test("child exit mid-turn emits one error and closes without replay", async () => {
  const { chat, events, done, requests } = session(
    'reply({turn:{id:"u"}}); setTimeout(()=>process.exit(2),30)',
  );
  await chat.send("hello");
  await done;
  expect(events.map((e) => e.type)).toEqual(["error", "closed"]);
  expect(requests().slice(4)).toEqual(["turn/start"]);
});

test("failed turn surfaces its error and terminal status", async () => {
  const { chat, events, done } = session(
    'reply({turn:{id:"u"}}); complete("failed",{message:"failed"});',
  );
  await chat.send("hello");
  await done;
  expect(events).toEqual([
    { type: "error", message: "failed" },
    { type: "turnCompleted", turnId: "u", status: "failed" },
  ]);
});

test("missing turn id rejects send without accepting unscoped content", async () => {
  const { chat, events } = session(`
    reply({turn:{id:""}});
    event("item/agentMessage/delta",{itemId:"m",delta:"bad",turnId:undefined});
  `);
  await expect(chat.send("hello")).rejects.toThrow();
  expect(events).toEqual([{ type: "error", message: "Could not start Codex turn." }]);
});

test("startup errors outside account/read are not sign-out", async () => {
  const { chat, events } = session(
    "",
    'reply({account:{type:"apiKey"}}); lines.removeAllListeners("line"); lines.once("line",()=>process.exit(1))',
  );
  expect(await chat.ready).toBeFalse();
  expect(events.map((e) => e.type)).toEqual(["error", "closed"]);
});
