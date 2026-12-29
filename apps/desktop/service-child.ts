import { identitySecrets, startService } from "@browzer/service";
import { MigrationError } from "../../packages/storage/rename";
import { driverClient } from "./driver-client";
import { fromDesktop, pipeReader } from "./driver-pipe";

const desktop = driverClient(process.stdout);
let service: ReturnType<typeof startService> | undefined;
function start(controlToken: string) {
  const options = {
    controlToken,
    secrets: identitySecrets(process.env),
    hosted: desktop,
    downloads: process.env.BROWZER_DOWNLOADS,
    ...(process.env.BROWZER_SMOKE_DIR
      ? { approvalMs: Number(process.env.BROWZER_SMOKE_APPROVAL_MS) || 5000 }
      : {}),
  };
  service = startService(options);
  void service.then(
    () => {
      if (!stopping) process.stdout.write("ready\n");
    },
    (error) => {
      if (error instanceof MigrationError) console.error(error.message);
      process.exit(1);
    },
  );
}
let stopping = false;
async function stop(shutdown = false) {
  if (stopping) return;
  stopping = true;
  desktop.close(shutdown);
  if (!service) process.exit(1);
  await (await service).close();
  process.exit();
}
// Only the desktop-spawned child owns this private driver connection.
const disconnected = () => stop();
process.stdin.on("data", pipeReader(fromDesktop, start, desktop.receive, disconnected));
process.stdin.once("end", disconnected);
process.stdin.once("close", disconnected);
process.stdin.once("error", disconnected);
process.stdout.on("error", disconnected);
process.once("SIGTERM", () => stop(true));
