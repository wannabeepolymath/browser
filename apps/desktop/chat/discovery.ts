import { execFile } from "node:child_process";
import { basename, delimiter, isAbsolute, join } from "node:path";

// ponytail: these are the versions tested for discovery, not upstream compatibility promises.
export const MIN_CODEX_VERSION = "0.180.0";
export const MIN_CLAUDE_VERSION = "2.1.358";
const minimum = { codex: MIN_CODEX_VERSION, claude: MIN_CLAUDE_VERSION };

type Agent = keyof typeof minimum;
type Auth = "signedIn" | "signedOut" | "unknown";
export type Discovery =
  | { agent: Agent; status: "missing"; auth: "unknown" }
  | {
      agent: Agent;
      status: "supported" | "unsupported";
      file: string;
      version: string | null;
      auth: Auth;
    };

type Run = (
  file: string,
  args: string[],
) => Promise<{
  code: number;
  stdout: string;
  stderr: string;
}>;

export function agentEnvironment() {
  const { PATH, HOME, LANG, LC_ALL, LC_CTYPE } = process.env;
  return { PATH, HOME, LANG, LC_ALL, LC_CTYPE };
}

// Injected runners must enforce the same per-command bounds.
export const runProbe: Run = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { env: agentEnvironment(), timeout: 2000, killSignal: "SIGKILL", maxBuffer: 8192 },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") return reject(error);
        resolve({ code: typeof error?.code === "number" ? error.code : 0, stdout, stderr });
      },
    ).stdin?.end();
  });

function supported(version: string, min: string) {
  const floor = min.split(".").map(Number);
  for (const [i, part] of version.split(".").entries()) {
    const difference = Number(part) - (floor[i] ?? 0);
    if (difference) return difference > 0;
  }
  return true;
}

async function authState(agent: Agent, file: string, run: Run): Promise<Auth> {
  // https://developers.openai.com/codex/cli/reference/ and https://code.claude.com/docs/en/cli-reference
  try {
    const { code, stderr } = await run(file, [agent === "codex" ? "login" : "auth", "status"]);
    if (code === 0) return "signedIn";
    // Codex also exits 1 on configuration errors.
    if (code === 1 && (agent === "claude" || stderr.trim() === "Not logged in")) return "signedOut";
  } catch {
    // A failed status probe doesn't invalidate an installation.
  }
  return "unknown";
}

export function discoverAgents(paths: string | readonly string[], run: Run = runProbe) {
  return Promise.all(
    (["codex", "claude"] as const).map(async (agent): Promise<Discovery> => {
      const candidates =
        typeof paths === "string"
          ? paths
              .split(delimiter)
              .filter(isAbsolute)
              .map((dir) => join(dir, agent))
          : paths.filter((file) => isAbsolute(file) && basename(file) === agent);
      for (const file of new Set(candidates)) {
        let version: string | null = null;
        try {
          const { code, stdout } = await run(file, ["--version"]);
          const pattern =
            agent === "codex"
              ? /^codex-cli (\d{1,9}\.\d{1,9}\.\d{1,9})$/
              : /^(\d{1,9}\.\d{1,9}\.\d{1,9}) \(Claude Code\)$/;
          if (!code) version = pattern.exec(stdout.trim())?.[1] ?? null;
        } catch (error) {
          if (
            ["ENOENT", "ENOTDIR", "EACCES"].includes((error as NodeJS.ErrnoException)?.code ?? "")
          )
            continue;
        }
        const status = version && supported(version, minimum[agent]) ? "supported" : "unsupported";
        const auth = version ? await authState(agent, file, run) : "unknown";
        return { agent, file, version, status, auth };
      }
      return { agent, status: "missing", auth: "unknown" };
    }),
  );
}
