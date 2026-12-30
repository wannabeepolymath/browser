import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { version } from "../package.json";
import { out } from "../scripts/package-mac";
import { release } from "../scripts/release";

const tag = `v${version}`;
const base = `Browzer-${version}-mac-arm64`;
const hash = "1".repeat(64);
const env = {
  APPLE_ID: "dev@example.test",
  APPLE_TEAM_ID: "TEAM123456",
  APPLE_APP_PASSWORD: "secret",
};

function scenario(kind = "", mode = "yes") {
  const calls: string[] = [];
  const resume = kind.startsWith("resume");
  function run(...args: string[]) {
    const cmd = args.join(" ");
    calls.push(cmd);
    if (cmd.startsWith("git remote"))
      return kind === "origin" ? "other" : "https://github.com/wannabeepolymath/browser.git";
    if (cmd.startsWith("uname")) return "Darwin arm64";
    if (cmd.startsWith("git status") && kind === "dirty") return " M package.json";
    if (cmd.startsWith("git status") && kind === "research") return "?? research-output/\0";
    if (cmd.startsWith("git status") && kind === "desktop") return "?? apps/desktop/new.ts\0";
    if (cmd.startsWith("git status") && kind === "root") return "?? new.ts\0";
    if (cmd.endsWith("check-app.ts") && ["never ready", "leftover"].includes(kind))
      throw Error(kind);
    if (cmd.startsWith("git branch")) return kind === "branch" ? "work" : "main";
    if (cmd.startsWith("git rev-parse")) return "abc";
    if (cmd.startsWith("git tag") && kind === "local") return tag;

    if (cmd.includes("refs/heads/main")) return "abc\trefs/heads/main";
    const tagged = resume || ["remote", "matching"].includes(kind);
    if (
      cmd.startsWith("git ls-remote --refs") &&
      (tagged || calls.some((c) => c.startsWith("git push")))
    ) {
      const moved = kind === "resume moved" && calls.indexOf(cmd) !== calls.length - 1;
      return `${kind === "remote" || moved ? "def" : "abc"}\trefs/tags/${tag}`;
    }
    if (cmd.startsWith("security") && kind !== "identity")
      return `  1) ${"A".repeat(40)} "Developer ID Application: Browzer (TEAM123456)"`;
    if (cmd.includes("permissions.push")) return "true";
    if (cmd.includes("--slurp")) {
      if (!resume && kind !== "published" && !calls.some((c) => c.includes("release create")))
        return "[[]]";
      const uploaded = calls.some((c) => c.includes("release upload"));
      const assets = [];
      if (uploaded || ["resume", "resume mismatch", "resume extra"].includes(kind))
        assets.push({
          name: `${base}.dmg`,
          digest: `sha256:${kind.endsWith("mismatch") ? "bad" : hash}`,
        });
      if (kind === "resume extra" || kind === "resume zip")
        assets.push({ name: `${base}.zip`, digest: `sha256:${hash}` });
      return JSON.stringify([[{ id: 42, tag_name: tag, draft: kind !== "published", assets }]]);
    }
    if (cmd.endsWith(".dmg") && kind === `resume ${args[0]}`) throw Error("missing or invalid");
    if (cmd.includes("notarytool submit") && kind === "nonzero")
      throw Error('{"id":"submission-1"}');
    if (cmd.includes("notarytool submit"))
      return JSON.stringify({
        status: kind === "reject" ? "Invalid" : "Accepted",
        id: "submission-1",
      });
    if (cmd.startsWith("shasum")) return hash;
    return "";
  }
  const config: NodeJS.ProcessEnv = kind === "env" ? {} : { ...env };
  if (kind === "profile") config.APPLE_KEYCHAIN_PROFILE = "stored";
  if (kind === "manual") delete config.APPLE_APP_PASSWORD;
  const log = (line: string) => {
    if (!line.startsWith("PASS")) calls.push(line);
  };
  const prompt = async (cmd: string[]) => {
    calls.push("answer prompt");
    return run(...cmd);
  };
  const start = () => release(mode, run, config, log, prompt);
  return { start, calls };
}

test("refuse unsafe releases before packaging or publishing", async () => {
  const invalid =
    "origin dirty desktop root branch local env manual identity published reject nonzero mismatch";
  for (const kind of invalid.split(" ")) {
    const { start, calls } = scenario(kind);
    await expect(start()).rejects.toThrow(
      ["reject", "nonzero"].includes(kind) ? "notarytool log submission-1" : "FAIL",
    );
    const trace = calls.join("\n");
    expect(trace).not.toContain("PATCH");
    if (!["reject", "nonzero", "mismatch"].includes(kind))
      expect(trace).not.toContain("package-mac");
    if (kind !== "mismatch") expect(trace).not.toContain("git push");
  }
});

test("recover a tag without a release only at HEAD", async () => {
  const match = scenario("matching");
  await match.start();
  expect(match.calls.join("\n")).toMatch(/abc.*matches HEAD[\s\S]*release create[\s\S]*PATCH/);
  expect(match.calls.join("\n")).not.toContain("git push");
  await expect(scenario("remote").start()).rejects.toThrow(/def.*Delete the tag or bump/);
});

test("a failed signed start or shutdown prevents submission", async () => {
  for (const kind of ["never ready", "leftover"]) {
    const { start, calls } = scenario(kind);
    await expect(start()).rejects.toThrow(kind);
    expect(calls.join("\n")).not.toMatch(/submit|git push|release create/);
  }
});

test("check ends after the signed start and shutdown", async () => {
  for (const [kind, text] of Object.entries({
    profile: "stored profile",
    export: "exported password",
  })) {
    const { start, calls } = scenario(kind, "check");
    await start();
    expect(calls.join("\n")).toContain(text);
    expect(calls.at(-2)).toContain("codesign --verify --deep --strict");
    expect(calls.at(-1)).toContain("check-app.ts");
    expect(calls.join("\n")).not.toMatch(/submit|git push|release create/);
  }
});

test("resume a digest-matched draft without resubmission or upload", async () => {
  const { start, calls } = scenario("resume");
  await start();
  expect(calls.join("\n")).not.toMatch(/submit|git push|release upload/);
  expect(calls.at(-1)).toContain("releases/42 -X PATCH");
});

test("resume an empty draft only with a validated local DMG, never replace assets", async () => {
  const { start, calls } = scenario("resume empty");
  await start();
  expect(calls.join("\n")).toMatch(
    /codesign --verify.*\.dmg\nspctl --assess --type open --context context:primary-signature .*\.dmg\nxcrun stapler validate .*\.dmg[\s\S]*release upload[\s\S]*shasum[\s\S]*PATCH/,
  );
  expect(calls.join("\n")).not.toMatch(/submit|git push|release create/);
  expect(calls.filter((c) => c.startsWith("git status"))).toHaveLength(2);
  const moved = scenario("resume moved");
  await expect(moved.start()).rejects.toThrow("tag still matches HEAD");
  expect(moved.calls.join("\n")).not.toMatch(/release upload|PATCH/);
  for (const reason of ["codesign", "spctl", "xcrun", "mismatch", "extra", "zip"]) {
    const failed = scenario(`resume ${reason}`);
    await expect(failed.start()).rejects.toThrow(
      /restore the original signed and stapled DMG|only draft asset/,
    );
    expect(failed.calls.join("\n")).not.toMatch(/release upload|PATCH/);
  }
});

test("verify the stapled artifacts and uploaded bytes before publishing", async () => {
  for (const kind of ["research", "profile"]) {
    const { start, calls } = scenario(kind);
    await start();
    const trace = calls.join("\n");
    expect(trace).not.toMatch(/secret|--password/);
    expect(calls.filter((c) => c === "answer prompt")).toHaveLength(kind === "research" ? 2 : 0);
    if (kind === "research") expect(trace.match(/research-output\//g)).toHaveLength(1);
    expect(trace).toContain(
      kind === "profile" ? "--keychain-profile stored" : "--apple-id dev@example.test",
    );
    expect(trace).not.toContain("SHA256SUMS");
    const create = calls.find((c) => c.startsWith("gh release create"));
    const notes = join(import.meta.dir, "../releases", `${tag}.md`);
    expect(create).toContain(existsSync(notes) ? `--notes-file ${notes}` : "--generate-notes");
    expect(calls.filter((c) => c.startsWith("ditto -c"))).toHaveLength(1);
    expect(calls.filter((c) => c.includes("release upload"))).toEqual([
      `gh release upload ${tag} ${out}/${base}.dmg -R wannabeepolymath/browser`,
    ]);
    let pos = -1;
    for (const part of "typecheck|lint|typecheck|lint|package-mac|sign.ts|codesign --verify|check-app.ts|ditto -c|submit|staple |ln -s|hdiutil|codesign --force|submit|staple |spctl|validate|spctl|validate|git push|--draft --verify-tag|release upload|--slurp|shasum|PATCH".split(
      "|",
    )) {
      pos = calls.findIndex((c, i) => i > pos && c.includes(part));
      expect(pos, part).toBeGreaterThan(-1);
    }
  }
});
