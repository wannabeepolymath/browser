import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { version } from "../../../package.json";
import { checkout } from "../../cli/setup";
import { type ChatEvent, CodexChat, desktopLauncher } from "./codex";
import { fakeAgent } from "./fixtures/fake";

const chats: CodexChat[] = [];
afterEach(async () => {
  for (const chat of chats.splice(0)) await chat.close();
});

function session(
  script: string,
  accountRead = 'reply({account:{type:"chatgpt",planType:"plus"}})',
  statusRead = "reply({data:[server],nextCursor:null})",
  launcher = { command: "/fake/bun", args: ["--no-install", "/fake/mcp.js"] },
  { stallAt = "", modelRead = "", overrides = {} } = {},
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
    const expected = ["initialize","initialized","account/read","thread/start","mcpServerStatus/list"];
    const server={name:"browzer",runtimeStatus:"connected",tools:{tabs:{},action_run:{}}};
    let checks=0,launch,listed=false;
    const lines = createInterface({input:process.stdin});
    lines.on("line", line => {
      const msg = JSON.parse(line);
      const {method,params,id} = msg;
      const reply = result => send({id,result});
      if(method==="model/list"){
        assert(!expected.length && !listed);
        assert.deepEqual(params,{includeHidden:false,limit:64});
        listed=true;
        ${modelRead}; return;
      }
      if(method!=="mcpServerStatus/list") appendFileSync("requests", (method ?? id)+"\\n");
      assert(!("jsonrpc" in msg));
      if (expected.length) assert.equal(method,expected.shift());
      if (method === ${JSON.stringify(stallAt)}) return appendFileSync("waiting", "");
      switch(method) {
        case "initialize":
          assert.equal(params.clientInfo.name,"browzer");
          assert.equal(params.clientInfo.version,${JSON.stringify(version)});
          assert.equal(params.capabilities?.experimentalApi, true);
          return reply({userAgent:"fake"});
        case "initialized": return assert.equal(id,undefined);
        case "account/read":
          assert.deepEqual(params,{refreshToken:false});
          ${accountRead}; return;
        case "thread/start":
          assert.deepEqual(params,{
            config:{mcp_servers:{browzer:${JSON.stringify(launcher)}}},
            cwd:process.cwd(), ephemeral:true, sandbox:"read-only",approvalsReviewer:"user",
            approvalPolicy:{granular:{
              sandbox_approval:true,rules:false,skill_approval:false,
              request_permissions:true,mcp_elicitations:true,
            }},
          });
          launch=params.config.mcp_servers.browzer; return reply({thread:{id:"t"}});
        case "mcpServerStatus/list":
          assert.deepEqual(params,{threadId:"t",serverName:"browzer",detail:"toolsAndAuthOnly"});
          checks++;
          ${statusRead}; return;
        case "turn/start":
          assert(listed);
          assert.deepEqual(params,{threadId:"t",input:[{type:"text",text:"hello"}],...${JSON.stringify(overrides)}});
      }
      ${script}
    });`);
  const events: ChatEvent[] = [];
  const tools: ChatEvent[] = [];
  const done = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<string>();
  const chat = new CodexChat(
    file,
    cwd,
    (event) => {
      if (event.type === "browserTools") tools.push(event);
      else events.push(event);
      if (event.type === "permission") asked.resolve(event.requestId);
      if (event.type === "closed" || event.type === "turnCompleted") done.resolve();
    },
    launcher,
  );
  chats.push(chat);
  return {
    chat,
    cwd,
    events,
    tools,
    done: done.promise,
    asked: asked.promise,
    requests: () => readFileSync(`${cwd}/requests`, "utf8").trim().split("\n"),
  };
}

for (const stage of [
  "initialize",
  "account/read",
  "thread/start",
  "mcpServerStatus/list",
  "ready",
]) {
  test(`one startup deadline through ${stage}`, async () => {
    const timers = spyOn(globalThis, "setTimeout");
    const cleared = spyOn(globalThis, "clearTimeout");
    try {
      const { chat, events, cwd } = session("", undefined, undefined, undefined, {
        stallAt: stage,
      });
      const index = timers.mock.calls.findIndex(([, ms]) => ms === 30_000);
      const deadline = timers.mock.calls[index];
      if (!deadline) throw Error("Missing startup deadline");
      const handle = timers.mock.results[index]?.value;
      const cancelled = () => cleared.mock.calls.some(([timer]) => timer === handle);
      if (stage === "ready") {
        expect(await chat.ready).toBeTrue();
        expect(cancelled()).toBeTrue();
        expect(events).toEqual([]);
      } else {
        const marker = join(cwd, "waiting");
        for (let i = 0; i < 200 && !existsSync(marker); i++) await Bun.sleep(10);
        expect(existsSync(marker)).toBeTrue();
        expect(cancelled()).toBeFalse();
        deadline[0]();
        expect(await chat.ready).toBeFalse();
        expect(events).toEqual([
          { type: "error", message: "Could not start Codex chat." },
          { type: "closed" },
        ]);
      }
      expect(timers.mock.calls.filter(([, ms]) => ms === 30_000)).toHaveLength(1);
    } finally {
      timers.mockRestore();
      cleared.mockRestore();
    }
  });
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
  const activity = {
    type: "activity",
    kind: "mcp",
    turnId: "u",
    id: "a",
    title: "tabs",
    detail: "demo",
  } as const;
  expect(events).toEqual([
    { type: "error", message: "transient", willRetry: true },
    { type: "textDelta", turnId: "u", itemId: "m", text: "Hi" },
    { ...activity, status: "running" },
    { ...activity, status: "done" },
    { type: "textDelta", turnId: "u", itemId: "m", text: " there" },
    { type: "turnCompleted", turnId: "u", status: "completed" },
  ]);
  await chat.close();
  await expect(chat.send("hello")).rejects.toThrow("unavailable");
});

const startupError = { type: "error", message: "Could not start Codex chat." } as const;
for (const [answer, expected] of [
  [
    "reply({account:null,requiresOpenaiAuth:true})",
    { type: "signedOut", message: "Sign in with Codex in your terminal." },
  ],
  ["reply({})", startupError],
  ["reply({account:{}})", startupError],
  ['reply({account:{type:"unknown"}})', startupError],
  ['send({id,error:{code:-1,message:"private"}})', startupError],
  ["process.exit(2)", startupError],
] as const) {
  test(`account gate: ${answer}`, async () => {
    const { chat, events, requests } = session("", answer);
    expect(await chat.ready).toBeFalse();
    await expect(chat.send("hello")).rejects.toThrow("unavailable");
    expect(events).toEqual([expected, { type: "closed" }]);
    expect(requests()).toEqual(["initialize", "initialized", "account/read"]);
  });
}

const listedModel = {
  model: "fast",
  displayName: "Fast <preview>",
  hidden: false,
  isDefault: true,
  supportedReasoningEfforts: [{ reasoningEffort: "low" }],
};
function modelSession(modelRead: string, overrides = {}) {
  return session('reply({turn:{id:"u"}}); complete()', undefined, undefined, undefined, {
    modelRead,
    overrides,
  });
}

for (const overrides of [
  {},
  { model: "fast" },
  { effort: "low" },
  { model: "fast", effort: "low" },
]) {
  test(`model list: exact turn overrides ${JSON.stringify(overrides)}`, async () => {
    const { chat, events, done } = modelSession(
      `
      const first=${JSON.stringify(listedModel)};
      reply({data:[{...first,hidden:true},first,...Array.from({length:64},(_,i)=>({
        ...first,model:"extra-"+i,isDefault:false
      }))],nextCursor:"more"});
    `,
      overrides,
    );
    await chat.send("hello", overrides.model, overrides.effort);
    await done;
    const list = events[0];
    if (list?.type !== "models") throw Error("Expected the model list");
    expect(list.models).toHaveLength(64);
    expect(list.models[0]).toEqual(listedModel);
    expect(list.models.at(-1)?.model).toBe("extra-62");
    expect(events[1]?.type).toBe("turnCompleted");
  });
}

const badModel = (fields: Record<string, unknown>) =>
  `reply({data:[${JSON.stringify({ ...listedModel, ...fields })}]})`;
for (const [name, answer] of [
  ["RPC error", 'send({id,error:{code:-1,message:"private"}})'],
  ["malformed page", "reply({data:null})"],
  ["empty list", "reply({data:[]})"],
  ["long model", badModel({ model: "x".repeat(257) })],
  ["missing label", badModel({ displayName: "" })],
  ["missing effort", badModel({ supportedReasoningEfforts: [{}] })],
  ["long effort", badModel({ supportedReasoningEfforts: [{ reasoningEffort: "x".repeat(65) }] })],
  ["no reply", ""],
] as const) {
  test(`model list: chat works without controls for ${name}`, async () => {
    const { chat, events, done } = modelSession(answer);
    await chat.send("hello");
    await done;
    expect(events).toEqual([{ type: "turnCompleted", turnId: "u", status: "completed" }]);
  });
}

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

const askCommand = `
  const ask = {id:42, method:"item/commandExecution/requestApproval",
    params:{threadId:"t",turnId:"u",itemId:"x",command:"pwd",cwd:"/work"}};
`;

for (const answer of ["allow", "deny"] as const) {
  test(`owner can ${answer} each scoped request once`, async () => {
    const { chat, events, done, asked, requests } = session(`${askCommand}
      if(method){
        reply({turn:{id:"u"}});
        event("item/started",{item:{type:"fileChange",id:"x",changes:[{path:"a.txt",diff:"private"}]}});
        send(ask);
        const params={threadId:"t",turnId:"u",itemId:"x"};
        send({id:43,method:"item/fileChange/requestApproval",params});
        send({id:44,method:"item/permissions/requestApproval",params:{...params,permissions:{network:{enabled:true},fileSystem:{read:["/work"]}}}});
        send({id:45,method:"mcpServer/elicitation/request",params:{...params,serverName:"demo",message:"Confirm",mode:"form",requestedSchema:{properties:{}}}});
      } else {
        const ok="${answer}"==="allow";
        if(id<=43) assert.deepEqual(msg.result,{decision:ok?"accept":"decline"});
        if(id===44) assert.deepEqual(msg.result,{scope:"turn",permissions:ok?{network:{enabled:true},fileSystem:{read:["/work"]}}:{}});
        if(id===45){
          assert.deepEqual(msg.result,{action:ok?"accept":"decline",content:ok?{}:null});
          const item={id:"b",type:"mcpToolCall",server:"browzer",tool:"tabs"};
          event("item/started",{item});
          event("item/completed",{item:{...item,status:"completed"}});
          complete();
        }
      }`);
    await chat.send("hello");
    await asked;
    const prompts = events.filter((e) => e.type === "permission");
    expect(prompts.map((p) => p.summary)).toEqual([
      "pwd in /work",
      "a.txt",
      "Network access, Read /work",
      "demo: Confirm",
    ]);
    for (const p of prompts) {
      expect(chat.decide(p.requestId, answer)).toBeTrue();
      expect(chat.decide(p.requestId, "allow")).toBeFalse();
    }
    await done;
    expect(requests().slice(5)).toEqual(["42", "43", "44", "45"]);
    expect(events.at(-2)).toMatchObject({
      type: "activity",
      kind: "mcp",
      detail: "browzer",
      status: "done",
    });
    expect(events.at(-1)?.type).toBe("turnCompleted");
  });
}

for (const end of ["interrupt", "complete", "close", "exit", "resolved"]) {
  test(`pending command expires at ${end}`, async () => {
    const { chat, asked, events, done, requests } = session(`${askCommand}
      if(method==="turn/start") {
        reply({turn:{id:"u"}}); send(ask);
        if("${end}"==="exit") setTimeout(()=>process.exit(3),25);
        if("${end}"==="complete") complete();
        if("${end}"==="resolved") event("serverRequest/resolved",{requestId:42});
      } else if(method) {reply({});send({...ask,id:43});}
      else if(id===43){assert(msg.error);complete("interrupted");}
      else {assert.equal(msg.result.decision,"decline");if("${end}"==="resolved") complete();}
    `);
    await chat.send("hello");
    const key = await asked;
    if (end === "interrupt") await chat.interrupt();
    if (end === "close") await chat.close();
    await done;
    await chat.close();
    expect(chat.decide(key, "allow")).toBeFalse();
    expect(events.filter((e) => e.type === "permissionResolved")).toHaveLength(1);
    if (end !== "exit") expect(requests()[5]).toBe("42");
    if (end === "interrupt")
      expect(events.at(-2)).toMatchObject({ type: "turnCompleted", status: "interrupted" });
  });
}

test("unknown, stale, unsupported or overlong approvals fail closed", async () => {
  const { chat, events, done } = session(`${askCommand}
    if(method){
      reply({turn:{id:"u"}});
      event("item/started",{item:{id:"x",type:"fileChange",changes:[{path:"f"}]}});
      const cases=[["command",{command:"pwd",turnId:"no"}],["permissions",{permissions:{}}],
        ["mcp",{mode:"url",message:"Go",serverName:"test",requestedSchema:{properties:{}}}],
        ["fileChange",{itemId:"absent"}],["future",{}],["command",{turnId:"old"}],["command",{threadId:"other"}],
        ["command",{command:"x".repeat(321)}],["command",{command:""}],["fileChange",{grantRoot:"/"}],
        ["permissions",{permissions:{network:{enabled:true},future:true}}],
        ["mcp",{serverName:"demo",message:"Form",mode:"form",requestedSchema:{properties:{input:{}}}}]];
      cases.forEach(([type,extra],id)=>send({id,method:type==="command"?ask.method:type==="mcp"?"mcpServer/elicitation/request":"item/"+type+"/requestApproval",params:{...ask.params,...extra}}));
    }else {assert(msg.error);if(id===11)complete();}
  `);
  await chat.send("hello");
  await done;
  expect(events.filter((e) => e.type === "error")).toHaveLength(12);
  expect(events.at(-1)?.type).toBe("turnCompleted");
  expect(chat.decide("unknown", "allow")).toBeFalse();
});

test("activity details are bounded, terminal failures are distinct", async () => {
  const { chat, events, done } = session(`
    reply({turn:{id:"u"}});
    event("item/completed",{item:{type:"commandExecution",id:"c",command:"x".repeat(400),status:"declined"}});
    event("item/completed",{item:{type:"fileChange",id:"f",changes:[{path:"p",diff:"secret"}],status:"failed"}});
    complete();
  `);
  await chat.send("hello");
  await done;
  expect(events[0]).toMatchObject({ kind: "command", detail: "x".repeat(320), status: "declined" });
  expect(events[1]).toMatchObject({ kind: "file", detail: "p", status: "failed" });
});

test("desktop uses the Settings launcher in checkout and packaged installs", () => {
  expect(desktopLauncher(join(import.meta.dir, ".."))).toEqual(checkout);
  expect(desktopLauncher("/app", "/Resources")).toEqual({
    command: "/Resources/service/bun",
    args: ["--no-install", "/Resources/service/mcp.js"],
  });
});

test("launcher inherits no Browzer tokens and uses the caller's argument boundaries", async () => {
  const { file } = fakeAgent(
    `
    if(Object.keys(process.env).some(key=>key.startsWith("BROWZER_")))process.exit(1);
    if(process.argv[2]!=="two words")process.exit(2);
  `,
    "launcher",
  );
  const old = process.env;
  try {
    process.env = { ...old, BROWZER_CONTROL_TOKEN: "fake", BROWZER_RESUME_TOKEN: "fake" };
    const { chat, tools } = session(
      "",
      undefined,
      `
      const run=Bun.spawnSync([launch.command,...launch.args]);
      assert.equal(run.exitCode,0);
      reply({data:[server]});`,
      { command: file, args: ["two words"] },
    );
    expect(await chat.ready).toBeTrue();
    expect(tools).toEqual([{ type: "browserTools", status: "connected", count: 2 }]);
  } finally {
    process.env = old;
  }
});

for (const [name, statusRead, status] of [
  ["absent", 'reply({data:[{...server,name:"other"}]})', "notReported"],
  ["failure", 'reply({data:[{...server,runtimeStatus:"failed",toolsError:null}]})', "failed"],
  ["catalog error", 'reply({data:[{...server,toolsError:"private".repeat(100)}]})', "failed"],
  ["unknown runtime", "reply({data:[{...server,runtimeStatus:null}]})", "failed"],
  ["RPC error", 'send({id,error:{code:1,message:"private"}})', "failed"],
  ["invalid response", "reply({data:[{...server,tools:null}]})", "failed"],
  [
    "late startup",
    'reply({data:[checks===1?{...server,runtimeStatus:"starting"}:server]})',
    "connected",
  ],
  ["still starting", 'reply({data:[{...server,runtimeStatus:"notStarted"}]})', "failed"],
  ["unresponsive", "void 0", "failed"],
] as const) {
  test(`browser tools: ${name} allows a text turn`, async () => {
    const { chat, tools, events, done } = session(
      'reply({turn:{id:"u"}});complete()',
      undefined,
      statusRead,
    );
    await chat.send("hello");
    await done;
    expect(tools).toHaveLength(1);
    const tool = tools[0];
    expect(tool).toMatchObject({ type: "browserTools", status });
    if (tool?.type === "browserTools" && tool.status !== "connected") {
      expect(tool.message).toContain("without browser tools");
      expect(tool.message).not.toContain("private");
      expect(tool.message.length).toBeLessThan(160);
    }
    expect(events.at(-1)?.type).toBe("turnCompleted");
  });
}

test("exit during the status check never advertises a live chat or tools", async () => {
  const { chat, tools, events } = session("", undefined, "process.exit(3)");
  expect(await chat.ready).toBeFalse();
  expect(tools).toEqual([]);
  expect(events.map((e) => e.type)).toEqual(["error", "closed"]);
});

for (const [name, failure] of [
  ["isolated browser", ""],
  ["write access", "write"],
  ["network access", "network"],
  ["approval changes", "approval"],
  ["persistent thread", "persistent"],
  ["missing browser action", "missing"],
  ["enabled unified execution", "exec"],
  ["extra server", "extra"],
  ["another page of servers", "pagination"],
  ["unrestricted launcher", "unrestricted"],
  ["enabled shell", "shell"],
  ["missing shell setting", "shell_tool"],
  ["missing unified execution setting", "unified_exec"],
] as const) {
  test(`saved task checks effective policy and tools before sending: ${name}`, async () => {
    const token = crypto.randomUUID();
    const { file, cwd } = fakeAgent(`
      import assert from "node:assert/strict";
      import {createInterface} from "node:readline";
      import {writeFileSync} from "node:fs";
      const failure=${JSON.stringify(failure)};
      for await (const line of createInterface({input:process.stdin})) {
        assert(!line.includes(process.env.BROWZER_TASK_TOKEN));
        const {method,id,params}=JSON.parse(line);
        const reply=result=>console.log(JSON.stringify({id,result}));
        if(method==="initialize") {
          assert(!params.capabilities?.experimentalApi);
          reply({});
        }
        if(method==="account/read") reply({account:{type:"chatgpt"}});
        if(method==="thread/start") {
          const {browzer}=params.config.mcp_servers;
          assert(process.env.BROWZER_TASK_TOKEN && browzer.env_vars.includes("BROWZER_TASK_TOKEN"));
          assert.equal(browzer.args.at(-1),"--saved-task");
          assert.equal(browzer.env.BROWZER_SOCKET,"/test/s");
          assert.equal(params.config.features.shell_tool,false);
          assert.equal(params.config.features.unified_exec,false);
          assert.equal(params.config.web_search,"disabled");
          assert.equal(params.sandbox,"read-only");
          assert.equal(params.approvalPolicy,"never");
          assert(params.ephemeral);
          reply({thread:{id:"t",ephemeral:failure!=="persistent"},approvalPolicy:failure==="approval"?"on-request":"never",
            sandbox:{type:failure==="write"?"workspaceWrite":"readOnly",networkAccess:failure==="network"}});
        }
        if(method==="experimentalFeature/list") {
          assert.equal(params.threadId,"t");
          const data = ["shell_tool","unified_exec"]
            .filter(name=>name!==failure && params.names.includes(name))
            .map(name=>({name,stage:"stable",displayName:null,description:null,announcement:null,
              defaultEnabled:true,enabled:failure===(name==="shell_tool"?"shell":"exec")}));
          reply({data,nextCursor:null});
        }
        if(method==="mcpServerStatus/list"){
          assert.equal(params.serverName,undefined);
          const tools={action_run:{},task_complete:{},tab_list:{}};
          if(failure==="unrestricted") tools.session_create={};
          if(failure==="missing") delete tools.action_run;
          const server={name:"browzer",runtimeStatus:"connected",tools};
          reply({data:failure==="extra"?[server,{...server,name:"extra"}]:[server],nextCursor:failure==="pagination"?"next":null});
        }
        if(method==="turn/start"){
          writeFileSync("sent","yes");
          reply({turn:{id:"u"}});
        }
      }`);
    const chat = new CodexChat(
      file,
      cwd,
      () => {},
      { command: "/fake/bun", args: ["mcp"] },
      { token, socketPath: "/test/s" },
    );
    chats.push(chat);
    expect(await chat.ready).toBe(!failure);
    if (failure) await expect(chat.send("read")).rejects.toThrow();
    else await chat.send("read");
    expect(existsSync(join(cwd, "sent"))).toBe(!failure);
  });
}
