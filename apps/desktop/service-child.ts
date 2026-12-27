import { createInterface } from "node:readline";
import { startService } from "@pool/service";

// The private pipe carries one line, then stays open until the parent exits.
const input = createInterface({ input: process.stdin });
input.once("line", async (controlToken: string) => {
  if (!controlToken) process.exit(1);
  const service = startService({
    controlToken,
    ...(process.env.POOL_SMOKE_DIR ? { approvalMs: 5000 } : {}),
  });
  async function stop() {
    await (await service).close();
    process.exit();
  }
  input.once("close", stop);
  process.once("SIGTERM", stop);
  await service;
  console.log("ready");
});
