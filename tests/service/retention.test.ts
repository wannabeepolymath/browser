import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runtime } from "@browzer/browser-runtime";
import { operations } from "@browzer/protocol";
import { connect } from "@browzer/sdk";
import { openStore } from "@browzer/storage";
import { startService } from "../../apps/service";

function stubRuntime() {
  return spyOn(Runtime, "start").mockResolvedValue({
    onDisconnect() {},
    async close() {},
  } as unknown as Runtime);
}

test("permission targets follow registration, grace, resume and expiry across same-name runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "retention-"));
  const socketPath = join(dir, "service.sock");
  const controlToken = crypto.randomUUID();
  const launch = stubRuntime();
  const start = () => startService({ socketPath, controlToken, graceMs: 250 });
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  try {
    service = await start();
    const owner = () => connect({ socketPath, name: "Owner", controlToken });
    let human = await owner();
    const options = { name: "Saved task", socketPath };
    const first = await connect(options);
    const agentId = first.agentId;
    const row = async () => (await human.agents_list()).find((a) => a.id === agentId);
    const grant = {
      agentId,
      operation: "submit" as const,
      resources: ["https://shop.example"],
      expiresAt: Date.now() + 60_000,
      reusable: false,
    };
    expect(await row()).toEqual({ id: agentId, name: options.name, connected: true });
    const active = await human.grant_create(grant);
    await first.close();
    expect(await row()).toMatchObject({ connected: false, resumeUntil: expect.any(Number) });
    const once = await human.grant_create(grant);
    await human.grant_revoke({ grantId: once.id });
    const resumed = await connect({ ...options, resumeToken: first.resumeToken });
    expect(resumed.agentId).toBe(agentId);
    expect(await row()).toEqual({ id: agentId, name: options.name, connected: true });
    await resumed.close();
    const fresh = await connect(options);
    expect(fresh.agentId).not.toBe(agentId);
    await Bun.sleep(320);
    const gone = { id: agentId, name: options.name, connected: false };
    expect(await row()).toEqual(gone);
    const refusal = {
      code: "invalid_request",
      message: "This agent disconnected and can no longer resume.",
    };
    for (const operation of operations.grant_create.input.shape.operation.options)
      await expect(human.grant_create({ ...grant, operation })).rejects.toMatchObject(refusal);
    await expect(connect({ ...options, resumeToken: resumed.resumeToken })).rejects.toMatchObject({
      code: "unauthorized",
    });
    expect(await human.grants_list()).toEqual([active]);
    const other = await human.grant_create({ ...grant, agentId: fresh.agentId });
    await fresh.close();
    await service.close();
    service = await start();
    human = await owner();
    expect(await row()).toEqual(gone);
    await expect(human.grant_create({ ...grant, agentId: other.agentId })).rejects.toMatchObject(
      refusal,
    );
  } finally {
    await service?.close();
    launch.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent list replies from older services default to disconnected", () => {
  const old = { id: "old", name: "Reader" };
  const current = { id: "new", name: null, connected: true };
  expect(operations.agents_list.output.parse([old, current])).toEqual([
    { ...old, connected: false },
    current,
  ]);
});

for (const [table, field, bad] of [
  [
    "tabs",
    "observers",
    [
      "",
      "[",
      '["alt"]',
      "{}",
      "[{}]",
      "[null]",
      "[{id:'owner'}]",
      JSON.stringify(['{"id":"owner"}']),
    ],
  ],
  ["identities", "allowedAgents", ["", "[", "{}", "[42]", '["owner",]']],
  ["approvals", "review", ["", "[", '["alt"]', "{}", "{agentId:'owner'}"]],
] as const) {
  test(`startup skips the sweep for unreadable ${field}, still recovers and sweeps valid data`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "retention-"));
    const socketPath = join(dir, "service.sock");
    const file = join(dir, "browzer.sqlite");
    const launch = stubRuntime();
    try {
      openStore(file).close();
      using db = new Database(file);
      db.exec(`
        INSERT INTO agents VALUES ('owner','Reader'), ('idle','Saved task');
        INSERT INTO connections VALUES ('closed','idle',1);
        INSERT INTO tasks(id,agentId,state) VALUES ('job','owner','running');
        INSERT INTO sessions VALUES ('window','job',NULL,0);
        INSERT INTO tabs VALUES ('tab','window','owner','[]',0);
        INSERT INTO identities VALUES ('work','Office','blue','work','[]','["owner"]',NULL,0);
        INSERT INTO approvals VALUES ('review','job','{"agentId":"owner"}',100,'pending');
      `);
      const column = db.query(`SELECT ${field} FROM ${table}`);
      const valid = column.values()[0]?.[0] as string;
      const agents = db.query("SELECT * FROM agents ORDER BY id");
      const connections = db.query("SELECT * FROM connections");
      const before = [agents.all(), connections.all()];
      if (field === "observers") {
        db.exec(`CREATE TRIGGER fail_sweep BEFORE DELETE ON agents
          BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
        await (await startService({ socketPath })).close();
        expect([agents.all(), connections.all()]).toEqual(before);
        db.exec("DROP TRIGGER fail_sweep");
      }
      for (const value of [...bad, valid]) {
        db.run(`UPDATE ${table} SET ${field}=?`, [value]);
        db.run("UPDATE tasks SET state='running'");
        const service = await startService({ socketPath });
        await service.close();
        expect(column.values()).toEqual([[value]]);
        expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(db.query("SELECT state FROM tasks").values()).toEqual([["recovering"]]);
        if (value !== valid) expect([agents.all(), connections.all()]).toEqual(before);
        else {
          expect(agents.all()).toEqual([{ id: "owner", name: "Reader" }]);
          expect(connections.all()).toEqual([]);
        }
      }
    } finally {
      launch.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
