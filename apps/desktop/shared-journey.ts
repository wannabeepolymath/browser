// Bun side of hosted-smoke.mjs --shared-journey. Only Electron opens browser pages.
import assert from "node:assert/strict";
import { Socket } from "node:net";
import { join } from "node:path";
import { connect, openSession } from "@browzer/sdk";
import { Runtime } from "../../packages/browser-runtime";
import { until } from "../../tests/client";
import { startService } from "../service";
import { promptDelay } from "./contract";
import { Control } from "./control";
import { driverClient } from "./driver-client";
import { fromDesktop, pipeReader } from "./driver-pipe";
import { notifications } from "./notify";

const [, , origin, other] = process.argv;
const dir = process.env.BROWZER_SMOKE_DIR;
assert(dir && origin && other);
const account = `${origin}/account`;
const socketPath = join(dir, "service", "s");
const controlToken = crypto.randomUUID();
const pipe = new Socket({ fd: 3, readable: true, writable: true });
const hosted = driverClient(pipe);
pipe.on(
  "data",
  pipeReader(
    fromDesktop,
    (line) => assert.equal(line, "test"),
    hosted.receive,
    () => hosted.close(),
  ),
);
pipe.on("end", () => hosted.close());
pipe.write("ready\n");
// Avoid launching a second, unused Chromium alongside Electron.
Runtime.start = async () => ({ onDisconnect() {}, async close() {} }) as unknown as Runtime;
const service = await startService({ socketPath, controlToken, hosted });
const human = await connect({ socketPath, controlToken, name: "Browzer desktop" });
const agent = await connect({ socketPath, name: "Reader" });
const control = new Control(import.meta.dir, () => {}, socketPath);
Object.assign(control, { client: human, status: "connected" });
// biome-ignore lint/complexity/useLiteralKeys: Subscribe as Control.start does, without spawning another service.
void control["listen"](human);
const inbox = notifications({
  mode: () => "off",
  watching: () => false,
  now: Date.now,
  show: () => assert.fail("Unexpected notification"),
  schedule: () => assert.fail("Unexpected notification"),
});

async function review(taskId: string, destination: string, operation = "site_access") {
  const centre = () => control.state(true).centre;
  await until(
    () =>
      centre()?.approvals.some(
        (a) =>
          a.review.taskId === taskId &&
          a.review.destination === destination &&
          a.review.operation === operation,
      ) ?? false,
  );
  const data = centre();
  const approval = data?.approvals[0];
  const card = data?.cards.find((c) => c.id === taskId);
  assert(data && card && approval);
  assert.equal(data.approvals.length, 1);
  assert.equal(approval.review.agentId, card.agent.id);
  assert.equal(approval.tabId, card.reviewTab?.id);
  assert.equal(approval.review.grantableOrigin, null);
  assert.deepEqual(
    card.sharedSites,
    operation === "site_access" && destination === origin ? [] : [origin],
  );
  if (operation === "site_access") {
    const name = taskId === sessionId ? "browzer" : "Reader";
    assert.equal(
      inbox(data).find((e) => e.taskId === taskId)?.body,
      `${name} wants to use your sign-in on ${destination}.`,
    );
  } else assert.equal(approval.review.actionLabel, "Sign out");
  return approval.id;
}

async function cli(args: string[], failure = false, json = true) {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "../cli/index.ts"),
      ...args,
      ...(json ? ["--json"] : []),
    ],
    {
      env: { HOME: dir, TMPDIR: dir, BROWZER_SOCKET: socketPath },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  assert.equal(code, failure ? 1 : 0, err || out);
  if (!json) return out;
  return failure ? JSON.parse(err).error : JSON.parse(out || "null");
}

let sessionId: string;
try {
  const status = await cli(["service", "status"]);
  assert.equal(status.defaultMode, "private");
  assert.deepEqual(status.availableModes, ["private", "profile", "shared"]);
  const start = ["session", "start", "--shared", "Check account"];
  const session = await cli(start);
  assert.equal(session.mode, "shared");
  sessionId = session.id;
  const call = (op: string, input: object, failure = false, json = true) =>
    cli(["--session", sessionId, "call", op, JSON.stringify(input)], failure, json);
  let tab = await call("tab_create", { sessionId });
  const action = (action: object, failure = false) =>
    call("action_run", { tabId: tab.id, generation: tab.ownership.generation, action }, failure);
  console.log("PASS CLI offers and starts shared, default stays private");
  const go = { kind: "goto", url: account };
  const { code, approvalId } = await action(go, true);
  assert.equal(code, "approval_required");
  assert.equal(await review(sessionId, origin), approvalId);
  assert.equal((await call("approval_status", { approvalId })).status, "pending");
  console.log("PASS CLI approval_required survives reconnect, owner card and notification match");
  assert.equal(await control.act(["approve_once", approvalId]), true);
  assert.equal((await call("approval_status", { approvalId })).status, "approved");
  await action(go);
  assert.match((await action({ kind: "snapshot" })).text, /Signed in as Sam/);
  console.log("PASS CLI unchanged retry after Allow reads signed-in content");
  const redirect = await action({ kind: "goto", url: `${origin}/redirect` }, true);
  assert.equal(redirect.blockedOrigin, other);
  console.log("PASS redirect stopped with blockedOrigin");
  const second = { kind: "goto", url: `${other}/hop` };
  const { code: secondCode, approvalId: denied } = await action(second, true);
  assert.equal(secondCode, "approval_required");
  assert.equal(await review(sessionId, other), denied);
  assert.equal(await control.act(["reject", denied]), true);
  assert.match(
    await call("approval_status", { approvalId: denied }, false, false),
    /Approval was not granted. Do not retry/,
  );
  assert.equal((await action(second, true)).code, "permission_denied");
  console.log("PASS second site card, rejection guidance and session denial");
  assert.equal(await control.act(["stop", sessionId]), true);
  assert.equal((await action(go, true)).code, "session_not_found");
  console.log("PASS Stop and revoke access closes the CLI session");

  const shared = await openSession(agent, { mode: "shared", waitForApproval: true });
  const page = await shared.newPage();
  const visit = page.goto(account);
  const allow = await review(shared.id, origin);
  await Bun.sleep(promptDelay);
  assert.equal(await control.act(["approve_once", allow]), true);
  await visit;
  assert.match((await page.snapshot()).text, /Signed in as Sam/);
  console.log("PASS SDK waitForApproval waits for fresh consent and retries");
  const denial = assert.rejects(page.goto(second.url), {
    code: "permission_denied",
    message: `Access to ${other} was not granted for this session. Do not retry.`,
  });
  assert.equal(await control.act(["reject", await review(shared.id, other)]), true);
  await denial;
  await assert.rejects(page.goto(second.url), { code: "permission_denied" });
  console.log("PASS SDK rejection names the denied origin and advises against retry");
  await page.snapshot();
  const click = assert.rejects(page.click(page.find({ name: "Sign out" })), {
    code: "permission_denied",
  });
  const signOut = await review(shared.id, `${origin}/logout`, "submit");
  assert.equal(await control.act(["reject", signOut]), true);
  await click;
  assert.match((await page.snapshot()).text, /Signed in as Sam/);
  console.log("PASS Sign out held for review and rejected");
  assert.equal(await control.act(["stop", shared.id]), true);
  await assert.rejects(page.snapshot(), { code: "tab_not_found" });

  const fresh = await cli(["session", "start", "--engine", "hosted", "Check privacy"]);
  assert.equal(fresh.mode, "private");
  sessionId = fresh.id;
  tab = await call("tab_create", { sessionId });
  await action(go);
  assert.match((await action({ kind: "snapshot" })).text, /Guest/);
  await cli(["session", "close", sessionId]);
  console.log("PASS fresh private session sees only guest content");

  hosted.close();
  assert.deepEqual((await cli(["service", "status"])).availableModes, ["private", "profile"]);
  assert.deepEqual(await cli(start, true), {
    code: "mode_unavailable",
    message: "Open Browzer to use your sign-ins, then try again.",
  });
  console.log("PASS disconnected engine omits shared and gives exact mode_unavailable guidance");
} finally {
  await control.close();
  await agent.close();
  await service.close();
  hosted.close();
  pipe.destroy();
}
