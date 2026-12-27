import { startService } from "@pool/service";
import { fromDesktop, pipeReader } from "./driver-pipe";

let service: ReturnType<typeof startService> | undefined;
function start(controlToken: string) {
  service = startService({
    controlToken,
    ...(process.env.POOL_SMOKE_DIR ? { approvalMs: 5000 } : {}),
  });
  void service.then(
    () => {
      if (!stopping) process.stdout.write("ready\n");
    },
    () => process.exit(1),
  );
}
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  if (!service) process.exit(1);
  await (await service).close();
  process.exit();
}
// This pipe is private to the spawned child. No driver calls are active yet.
process.stdin.on("data", pipeReader(fromDesktop, start, stop, stop));
process.stdin.once("end", stop);
process.stdin.once("close", stop);
process.stdin.once("error", stop);
process.stdout.on("error", stop);
process.once("SIGTERM", stop);
