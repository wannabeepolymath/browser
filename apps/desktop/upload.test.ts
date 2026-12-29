import { expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { description, operations } from "@browzer/protocol";
import { watchFiles } from "./hosted/files";
import { confirmUpload, stageUpload } from "./upload";

const name = "Survey notes 2026.txt";
const origin = "https://forms.example:8443";

test("handoff accepts a suggested basename only and still supports sign-in", () => {
  const input = operations.handoff_request.input;
  const ask = { tabId: "tab", reason: "Attach the survey notes" };
  expect(input.parse(ask)).toEqual(ask);
  expect(input.parse({ ...ask, suggestedFile: name }).suggestedFile).toBe(name);
  for (const suggestedFile of [
    "",
    ".",
    "..",
    "/etc/passwd",
    "../notes",
    "a\\b",
    "C:notes",
    "a\n.txt",
    "a\u202etxt",
    "a. ",
    ".env",
  ])
    expect(input.safeParse({ ...ask, suggestedFile }).success).toBeFalse();
  expect(description("handoff_request")).toContain("suggestedFile");
});

test("only an explicit confirmation of the actual file and frame permits a private snapshot", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "browzer-upload-")));
  try {
    const folder = join(root, "notes");
    mkdirSync(folder);
    const path = join(folder, name);
    writeFileSync(path, "attached");
    const confirm = mock(async () => false);
    expect(await confirmUpload(folder, name, origin, confirm)).toBeNull();
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultId: 0,
        cancelId: 0,
        buttons: ["Cancel", "Share file"],
        message: expect.stringContaining(origin),
        detail: expect.stringContaining(path),
      }),
    );
    const approved = await confirmUpload(folder, name, origin, async () => true);
    if (!approved) throw Error("Expected a confirmation");
    const copy = () => stageUpload(path, approved.fileId, root, AbortSignal.timeout(2000));
    const interrupted = new AbortController();
    let checks = 0;
    interrupted.signal.throwIfAborted = () => {
      if (++checks === 2) throw Error("Cancelled after copy");
    };
    await expect(stageUpload(path, approved.fileId, root, interrupted.signal)).rejects.toThrow(
      "Cancelled after copy",
    );
    expect(readdirSync(root)).toEqual(["notes"]);
    const staged = await copy();
    expect(basename(staged)).toBe(name);
    writeFileSync(path, "replaced");
    expect(readFileSync(staged, "utf8")).toBe("attached");
    await expect(copy()).rejects.toThrow();
    symlinkSync(path, join(folder, "alias"));
    symlinkSync(folder, join(root, "alias"));
    linkSync(path, join(folder, "other"));
    for (const [dir, file] of [
      [folder, `../notes/${name}`],
      [folder, "alias"],
      [folder, "other"],
      [folder, "missing"],
      [root, "notes"],
      [join(root, "alias"), name],
    ] as const)
      await expect(confirmUpload(dir, file, origin, confirm)).rejects.toThrow();
    expect(confirm).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hosted chooser uses its subframe security origin and rejects stale navigation", async () => {
  const frame = { id: "child", securityOrigin: origin };
  const sent: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    async sendCommand(method: string, _: unknown, session: string) {
      expect(session).toBe("subframe");
      sent.push(method);
      if (method === "DOM.describeNode") return { node: {} };
      return { frameTree: { frame } };
    },
  });
  const wc = Object.assign(new EventEmitter(), { debugger: client });
  const control = { generation: () => 1, asHuman: (_: number, f: () => unknown) => f() };
  const files = watchFiles(wc as never, control as never, async () => {});
  const emit = (method: string) =>
    client.emit(
      "message",
      {},
      `Page.${method}`,
      { frameId: "child", backendNodeId: 7 },
      "subframe",
    );
  emit("fileChooserOpened");
  const id = files.pendingFiles()?.id ?? "";
  expect(await files.fileHints(id, 1)).toMatchObject({ fileOrigin: origin });
  client.emit("message", {}, "Page.navigatedWithinDocument", { frameId: "sibling" }, "subframe");
  expect(files.pendingFiles()?.id).toBe(id);
  await expect(
    files.answerFiles(id, 1, async () => {
      emit("navigatedWithinDocument");
      return [import.meta.path];
    }),
  ).rejects.toThrow();
  expect(sent).not.toContain("DOM.setFileInputFiles");
  emit("fileChooserOpened");
  await files.answerFiles(files.pendingFiles()?.id ?? "", 1, async () => [import.meta.path]);
  expect(sent.at(-1)).toBe("DOM.setFileInputFiles");
});

test("headless chooser reports the owning frame, not the top page, and expires on detach", async () => {
  const { playwrightPage } = await import("../../packages/browser-runtime/playwright");
  const page = Object.assign(new EventEmitter(), {
    url: () => "https://top.example",
    isClosed: () => false,
  });
  const frame = { url: () => `${origin}/form?private`, isDetached: () => false };
  const element = {
    ownerFrame: async () => frame,
    getAttribute: async () => "",
    $: async () => ({ textContent: async () => JSON.stringify(origin), dispose: async () => {} }),
  };
  const setFiles = mock(async () => {});
  let gate = Promise.withResolvers<{ id: string }>();
  const { driver } = playwrightPage(
    page as never,
    null as never,
    () => ({ controller: "human", generation: 1, observers: [] }),
    null as never,
    false,
    () => {},
    (e) => {
      if (e.type === "chooser") gate.resolve(e.request);
    },
  );
  page.emit("filechooser", { element: () => element, isMultiple: () => false, setFiles });
  const request = await gate.promise;
  expect(request).toMatchObject({ fileOrigin: origin });
  page.emit("framedetached", {});
  await driver.answerFiles(1, request.id, null);
  expect(setFiles).not.toHaveBeenCalled();
  gate = Promise.withResolvers<{ id: string }>();
  page.emit("filechooser", { element: () => element, isMultiple: () => false, setFiles });
  const second = await gate.promise;
  page.emit("framedetached", frame);
  await expect(driver.answerFiles(1, second.id, [import.meta.path])).rejects.toThrow();
  expect(setFiles).not.toHaveBeenCalled();
});

test("an opaque frame cannot offer a suggested upload, and a manual file still works", async () => {
  const { playwrightPage } = await import("../../packages/browser-runtime/playwright");
  const page = Object.assign(new EventEmitter(), { url: () => origin, isClosed: () => false });
  const frame = { url: () => origin, isDetached: () => false };
  const element = {
    ownerFrame: async () => frame,
    getAttribute: async () => "",
    $: async () => ({ textContent: async () => JSON.stringify("null"), dispose: async () => {} }),
  };
  const setFiles = mock(async () => {});
  const gate = Promise.withResolvers<{ id: string; fileOrigin?: string | undefined }>();
  const { driver } = playwrightPage(
    page as never,
    null as never,
    () => ({ controller: "human", generation: 1, observers: [] }),
    null as never,
    false,
    () => {},
    (e) => {
      if (e.type === "chooser") gate.resolve(e.request);
    },
  );
  page.emit("filechooser", { element: () => element, isMultiple: () => false, setFiles });
  const request = await gate.promise;
  expect(request.fileOrigin).toBeUndefined();
  await driver.answerFiles(1, request.id, [import.meta.path]);
  expect(setFiles).toHaveBeenCalledWith([import.meta.path]);
});
