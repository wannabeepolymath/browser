import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Runtime } from "@browzer/browser-runtime";
import { connect } from "@browzer/sdk";
import { startService } from "../../apps/service";

test("permission targets follow registration, grace, resume and expiry across same-name runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "retention-"));
  const socketPath = join(dir, "service.sock");
  const controlToken = crypto.randomUUID();
  const launch = spyOn(Runtime, "start").mockResolvedValue({
    onDisconnect() {},
    async close() {},
  } as unknown as Runtime);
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
    await expect(human.grant_create(grant)).rejects.toMatchObject(refusal);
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
