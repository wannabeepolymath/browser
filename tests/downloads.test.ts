import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { diagnostics } from "../packages/browser-runtime/diagnostics";
import { operations } from "../packages/protocol";

test("download evidence is bounded across tabs and excludes paths and hidden downloads", async () => {
  const context = { newCDPSession: async (page: EventEmitter) => page };
  let visible = true;
  function tab() {
    const events = Object.assign(new EventEmitter(), {
      context: () => context,
      url: () => "https://shop.example/docs?key=secret",
      send: async () => {},
    });
    const log = diagnostics(events as unknown as Parameters<typeof diagnostics>[0], () => visible);
    function download(guid: string, suggestedFilename: string) {
      events.emit("Page.downloadWillBegin", {
        guid,
        suggestedFilename,
        url: "https://example.org/private?token=secret",
      });
      events.emit("Page.downloadProgress", {
        guid,
        state: "completed",
        receivedBytes: 7,
        filePath: "/private/disk/file",
      });
    }
    return { events, download, read: () => log.read()?.downloads, log };
  }
  const a = tab(),
    b = tab();
  await Bun.sleep(0);
  visible = false;
  a.events.emit("Page.downloadWillBegin", { guid: "0", suggestedFilename: "hidden" });
  visible = true;
  a.events.emit("Page.downloadProgress", { guid: "0", state: "completed", receivedBytes: 42 });
  expect(a.read()).toBeUndefined();
  a.download("1", "https://example.org/private/report.txt?secret");
  a.download("2", "C:\\private\\safe\u202e.txt");
  a.download("3", "x".repeat(190));
  b.events.emit("Page.downloadProgress", { guid: "3", state: "canceled", receivedBytes: 0 });
  expect(b.read()).toBeUndefined();
  expect(a.read()).toEqual(
    ["report.txt", "safe.txt", "x".repeat(160)].map((name) => ({
      state: "completed",
      downloadId: expect.any(String),
      name,
      bytes: 7,
    })),
  );
  const id = a.read()?.[1]?.downloadId;
  if (!id) throw Error("missing id");
  expect(id).not.toBe("2");
  expect(a.log.download(id)).toMatchObject({ guid: "2", origin: "https://shop.example", bytes: 7 });
  expect(b.log.download(id)).toBeUndefined();
  expect(a.log.download(crypto.randomUUID())).toBeUndefined();
  visible = false;
  expect(a.log.download(id)).toBeUndefined();
  visible = true;
  a.events.emit("Page.downloadProgress", { guid: "2", state: "canceled", receivedBytes: 7 });
  expect(a.read()?.[1]?.downloadId).toBeUndefined();
  expect(a.log.download(id)).toBeUndefined();
  for (let i = 0; i < 16; i++) b.download(String(i + 4), "sample.txt");
  expect(a.read()).toBeUndefined();
  expect(a.log.download(id)).toBeUndefined();
  expect(b.read()).toHaveLength(16);
  expect(JSON.stringify(b.read())).not.toContain("private");
  b.events.emit("Page.downloadWillBegin", { guid: "next", suggestedFilename: "report" });
  expect(b.read()?.at(-1)?.state).toBe("in_progress");
  b.events.emit("Page.downloadProgress", { guid: "next", state: "inProgress", receivedBytes: 3 });
  expect(b.read()?.at(-1)?.downloadId).toBeUndefined();
  expect(b.log.download("next")).toBeUndefined();
  visible = false;
  b.events.emit("Page.downloadProgress", { guid: "next", state: "completed", receivedBytes: 42 });
  visible = true;
  expect(b.read()).toHaveLength(15);
  b.log.stop();
  for (let i = 0; i < 16; i++) a.download(String(i), "safe.txt");
  b.download("late", "hidden");
  expect(b.log.read()).toBeUndefined();
  b.events.emit("close");
  expect(a.read()).toHaveLength(16);
});

test("the wire format bounds download metadata", () => {
  const validate = (name: string, count = 1, bytes = 0) =>
    operations.diagnostics.output.safeParse({
      console: [],
      errors: [],
      network: [],
      downloads: Array(count).fill({ state: "completed", name, bytes }),
    }).success;
  expect(validate("a".repeat(160), 16)).toBe(true);
  expect(validate("a".repeat(161))).toBe(false);
  expect(validate("sample", 17)).toBe(false);
  expect(validate("sample", 1, -1)).toBe(false);
});
