import { startService } from "@pool/service";

// Keep the token out of Chromium's environment. The pipe closes even on parent SIGKILL.
const controlToken = process.env.POOL_CONTROL_TOKEN;
delete process.env.POOL_CONTROL_TOKEN;
const service = startService({
  controlToken,
  ...(process.env.POOL_SMOKE_DIR ? { approvalMs: 5000 } : {}),
});
async function stop() {
  await (await service).close();
  process.exit();
}
process.stdin.on("end", stop).resume();
process.once("SIGTERM", stop);
await service;
console.log("ready");
