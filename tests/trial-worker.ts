import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { isOperation } from "../packages/protocol";
import { BrowzerError, connect } from "../packages/sdk";

const {
  positionals: [mode, dir, operation, json = "{}"],
  values,
} = parseArgs({
  allowPositionals: true,
  options: { name: { type: "string", default: "trial-worker" } },
});
if (!dir || (mode !== "serve" && mode !== "call"))
  throw Error("Expected serve or call and a directory");
const unix = resolve(dir, "worker.sock");

if (mode === "call") {
  if (!existsSync(unix)) {
    console.error("Worker socket missing. Start serve first.");
    process.exit(1);
  }
  const response = await fetch("http://localhost/", {
    unix,
    method: "POST",
    body: JSON.stringify({ operation, params: JSON.parse(json) }),
  });
  console.log(await response.text());
  if (!response.ok) process.exitCode = 1;
} else {
  const socketPath = process.env.BROWZER_SOCKET;
  if (!socketPath) throw Error("Set BROWZER_SOCKET to the trial service socket");
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700)
    throw Error("Use a private worker directory (0700)");
  const client = await connect({ name: values.name, socketPath });
  const server = Bun.serve({
    unix,
    async fetch(request) {
      try {
        const { operation, params } = await request.json();
        if (
          !isOperation(operation) ||
          operation === "approval_decide" ||
          operation === "service_hold" ||
          operation === "events_subscribe"
        )
          throw new BrowzerError("invalid_request");
        const result = await client[operation](params as never);
        if (result && typeof result === "object" && "base64" in result) {
          const path = resolve(dir, `${crypto.randomUUID()}.png`);
          await Bun.write(path, Buffer.from(result.base64, "base64"));
          return Response.json({ path });
        }
        return Response.json(result);
      } catch (e) {
        const { code, message, approvalId } =
          e instanceof BrowzerError ? e : new BrowzerError("invalid_request");
        return Response.json({ error: { code, message, approvalId } }, { status: 400 });
      }
    },
  });
  process.once("SIGINT", client.close);
  process.once("SIGTERM", client.close);
  console.log(unix);
  await client.closed;
  await server.stop(true);
}
