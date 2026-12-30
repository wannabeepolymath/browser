import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { version } from "../package.json";
import { answerPrompt } from "./notary-prompt";
import { app, out } from "./package-mac";
import { identity, type Run, run, sign } from "./sign";

const repo = "wannabeepolymath/browser";
const bun = "./node_modules/.bin/bun";
const tag = `v${version}`;
const ref = `refs/tags/${tag}`;
const base = `${out}/Browzer-${version}-mac-arm64`;
const zip = `${base}.zip`;
const dmg = `${base}.dmg`;
type Release = {
  id: number;
  tag_name: string;
  draft: boolean;
  assets: { name: string; digest: string }[];
};

export async function release(
  mode: string,
  exec: Run,
  env: NodeJS.ProcessEnv,
  log = console.log,
  prompt = answerPrompt,
) {
  function step<T>(name: string, action: () => T) {
    try {
      const value = action();
      if (value === false) throw Error("requirement not met");
      log(`PASS ${name}`);
      return value;
    } catch (e) {
      throw Error(`FAIL ${name} — ${e instanceof Error ? e.message : e}`);
    }
  }
  const git = (...args: string[]) => exec("git", ...args);
  const api = `repos/${repo}`;
  const drafts = () => {
    const pages: Release[][] = JSON.parse(
      exec("gh", "api", `${api}/releases`, "--paginate", "--slurp"),
    );
    const matches = pages.flat().filter((r) => r.tag_name === tag);
    if (matches.length > 1 || matches.some((r) => !r.draft))
      throw Error("Bump the version before releasing again");
    return matches[0];
  };
  const { APPLE_ID: apple, APPLE_TEAM_ID: team, APPLE_KEYCHAIN_PROFILE: profile } = env;
  step("Use release check or yes", () => mode === "check" || mode === "yes");
  // ponytail: add per-arch runtimes for Intel and map prereleases to numeric Squirrel versions first.
  step(
    "Use an Apple silicon Mac and a numeric x.y.z version",
    () => exec("uname", "-sm") === "Darwin arm64" && /^\d+\.\d+\.\d+$/.test(version),
  );
  const head = step("Read HEAD", () => git("rev-parse", "HEAD"));
  step("Set origin to the Browzer GitHub repository", () => {
    const url = git("remote", "get-url", "--push", "--all", "origin").replace(/\.git$/, "");
    return ["https://github.com/", "git@github.com:", "ssh://git@github.com/"].some(
      (prefix) => url === prefix + repo,
    );
  });
  const noted = new Set<string>();
  function cleanTree() {
    const status = git("status", "--porcelain", "-z", "--untracked-files=normal");
    for (const entry of status.split("\0").filter(Boolean)) {
      const folder = /^\?\? ([^/]+)\//.exec(entry)?.[1];
      if (!folder || ["apps", "packages", "scripts", "tests"].includes(folder)) throw Error(entry);
      if (!noted.has(folder)) log(`Note: ignoring untracked ${folder}/ outside the release.`);
      noted.add(folder);
    }
    return true;
  }
  const clean = () =>
    step(
      "Commit changes and sync main with origin/main",
      () =>
        cleanTree() &&
        git("branch", "--show-current") === "main" &&
        head === git("rev-parse", "origin/main") &&
        head === git("rev-parse", "HEAD") &&
        git("ls-remote", "origin", "refs/heads/main") === `${head}\trefs/heads/main`,
    );
  clean();
  step("Export APPLE_ID, APPLE_TEAM_ID and APPLE_APP_PASSWORD", () =>
    Boolean(apple && team && env.APPLE_APP_PASSWORD),
  );
  const password = profile ? undefined : env.APPLE_APP_PASSWORD;
  if (profile) log("Notarization will use a stored profile.");
  else log("Notarization will answer Apple's prompt with the exported password.");
  const id = step("Check Developer ID", () => identity(team ?? "", exec));
  step("Install Xcode with notarytool", () => exec("xcrun", "notarytool", "--version"));
  step(
    `Sign in with gh and obtain push access to ${repo}`,
    () => exec("gh", "api", api, "--jq", ".permissions.push") === "true",
  );
  const draft = step(`Check GitHub for ${tag}`, drafts);
  const remoteTag = () => git("ls-remote", "--refs", "origin", ref).split("\t")[0];
  const remote = step(`Check ${tag} on GitHub`, remoteTag);
  step(`Use a fresh tag or run yes to resume a matching draft for ${tag}`, () => {
    if (remote && !draft) {
      const note = `${tag} exists on GitHub without a release and points at ${remote}.`;
      if (remote !== head) throw Error(`${note} Delete the tag or bump the version.`);
      log(`${note} It matches HEAD. bun run release yes will continue from it.`);
    }
    if (git("tag", "--list", tag) && (!remote || git("rev-parse", ref) !== head)) return false;
    return !draft || (mode === "yes" && remote === head);
  });

  for (const cwd of [".", "apps/desktop"])
    for (const check of ["typecheck", "lint"])
      step(`Run ${check} in ${cwd}`, () => exec(bun, "run", "--cwd", cwd, check));
  step("Package Browzer", () => exec(bun, "scripts/package-mac.ts"));
  step("Sign Browzer", () => exec(bun, "scripts/sign.ts"));
  const verify = (file: string) => exec("codesign", "--verify", "--deep", "--strict", file);
  step("Verify signed app", () => verify(app));
  step("Start and quit the signed app and its service", () => exec(bun, "scripts/check-app.ts"));
  if (mode === "check") return;

  async function notarize(file: string, name: string) {
    const auth = profile
      ? ["--keychain-profile", profile]
      : ["--apple-id", apple ?? "", "--team-id", team ?? ""];
    const args = ["submit", file, "--wait", "--output-format", "json", ...auth];
    const logHint = (id: string) =>
      Error(`Fetch submission log with xcrun notarytool log ${id} ${auth.join(" ")}`);
    try {
      const cmd = ["xcrun", "notarytool", ...args];
      const output = password ? await prompt(cmd, password, log) : exec(...cmd);
      const result = JSON.parse(output.slice(output.indexOf("{")));
      if (result.status === "Accepted") return log(`PASS ${name}`);
      throw logHint(result.id);
    } catch (error) {
      const id = error instanceof Error && /"id"\s*:\s*"([^"]+)"/.exec(error.message)?.[1];
      const reason = id ? logHint(id) : error;
      throw Error(`FAIL ${name} — ${reason}`);
    }
  }
  const ghRelease = (action: string, ...args: string[]) =>
    exec("gh", "release", action, tag, ...args, "-R", repo);
  function validate(file: string) {
    verify(file);
    const type = file === app ? ["execute"] : ["open", "--context", "context:primary-signature"];
    exec("spctl", "--assess", "--type", ...type, file);
    exec("xcrun", "stapler", "validate", file);
  }
  if (!draft) {
    step("Zip app for Apple", () => exec("ditto", "-c", "-k", "--keepParent", app, zip));
    await notarize(zip, "Notarize app");
    step("Staple app", () => exec("xcrun", "stapler", "staple", app));
    step("Create disk image", () => {
      const dir = exec("mktemp", "-d", `${out}/disk.XXXXXX`);
      try {
        exec("ditto", app, `${dir}/Browzer.app`);
        exec("ln", "-s", "/Applications", `${dir}/Applications`);
        exec("hdiutil", "create", "-ov", "-volname", "Browzer", "-srcfolder", dir, dmg);
      } finally {
        exec("rm", "-r", dir);
      }
    });
    step("Sign disk image", () => sign(dmg, id, exec));
    await notarize(dmg, "Notarize disk image");
    step("Staple disk image", () => exec("xcrun", "stapler", "staple", dmg));
    step("Validate Browzer.app", () => validate(app));
  }
  if (!draft?.assets.length) {
    step(
      `Validate ${dmg} (if invalid, restore the original signed and stapled DMG and retry)`,
      () => validate(dmg),
    );
    clean();
    if (remote) step("Confirm the tag still matches HEAD", () => remoteTag() === head);
    else step(`Push ${tag}`, () => git("push", "origin", `${head}:${ref}`));
    if (!draft) {
      const notes = join(import.meta.dir, "../releases", `${tag}.md`);
      const flags = existsSync(notes) ? ["--notes-file", notes] : ["--generate-notes"];
      step("Create draft", () => ghRelease("create", "--draft", "--verify-tag", ...flags));
      step("Confirm GitHub created a draft", () => Boolean(drafts()));
    }
    step("Upload disk image", () => ghRelease("upload", dmg));
  }
  const ready = step("Compare the draft disk image with the original local DMG", () => {
    const current = drafts();
    if (remoteTag() !== head) throw Error("Check the remote tag before publishing");
    if (
      !current ||
      (draft && current.id !== draft.id) ||
      current.assets.length !== 1 ||
      current.assets[0]?.name !== basename(dmg) ||
      current.assets[0].digest !== `sha256:${exec("shasum", "-a", "256", dmg).slice(0, 64)}`
    )
      throw Error("Restore the matching DMG as the only draft asset before retrying");
    return current;
  });
  step("Publish verified draft", () =>
    exec("gh", "api", `${api}/releases/${ready.id}`, "-X", "PATCH", "-F", "draft=false"),
  );
}

if (import.meta.main) {
  try {
    await release(process.argv[2] ?? "", run, process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
