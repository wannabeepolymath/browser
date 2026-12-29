import { expect, test } from "bun:test";
import * as translation from "./translate";

const { canTranslate, translatePage, translationPath } = translation;

test("translation uses the bundled Mac executable in development and outside app.asar", () => {
  const binary = "Translate.app/Contents/MacOS/Translate";
  expect(translationPath("/repo/apps/desktop")).toBe(`/repo/apps/desktop/dist/${binary}`);
  expect(translationPath("/App/Contents/Resources/app.asar", "/App/Contents/Resources")).toBe(
    `/App/Contents/Helpers/${binary}`,
  );
});

const source = "Today’s news\nThe library is open until noon.";
const read = async () => source;
const signal = new AbortController().signal;

test("only rendered text and the app locale go to Apple, with plain paragraphs back", async () => {
  const calls: unknown[] = [];
  const result = await translatePage("fr-CA", signal, read, async (input) => {
    calls.push(JSON.parse(input));
    return JSON.stringify(["Actualités", "La bibliothèque <img src=x> & le café."]);
  });
  expect(calls).toEqual([{ target: "fr-CA", paragraphs: source.split("\n") }]);
  expect(result?.html).toContain('<p dir="auto">Actualités</p>');
  expect(result?.html).toContain("La bibliothèque &lt;img src=x&gt; &amp; le café.");
  expect(result?.html).not.toContain("<img");
});

test("empty and oversized pages never start a helper, and long valid paragraphs stay intact", async () => {
  const calls: string[] = [];
  for (const text of ["   ", "a".repeat(60001), "Bonjour ".repeat(7000)]) {
    const result = await translatePage(
      "zh-Hant-HK",
      signal,
      async () => text,
      async (input) => {
        calls.push(input);
        return '["你好"]';
      },
    );
    if (text.startsWith("Bonjour")) expect(result?.html).toContain("你好");
    else expect(result?.message).toBeTruthy();
  }
  expect(calls.map((input) => JSON.parse(input))).toEqual([
    { target: "zh-Hant-HK", paragraphs: ["Bonjour ".repeat(7000).trim()] },
  ]);
});

test("a changed page cancels both before and after the helper runs", async () => {
  for (const early of [true, false]) {
    const job = new AbortController();
    let ran = false;
    const result = await translatePage(
      "fr",
      job.signal,
      async () => {
        if (early) job.abort();
        return source;
      },
      async () => {
        ran = true;
        job.abort();
        return '["Actualités","Ouvert jusqu’à midi."]';
      },
    );
    expect(ran).toBe(!early);
    expect(result).toBeUndefined();
  }
});

test("invalid, incomplete and failed translations expose neither source nor diagnostics", async () => {
  for (const reply of ["secret", '["secret"]', '["secret",false]', '["secret"," "]', null]) {
    const result = await translatePage("de", signal, read, async () => {
      if (!reply) throw Error(`secret: ${source}`);
      return reply;
    });
    expect(result?.html).toBeUndefined();
    expect(result?.message).toBeTruthy();
    expect(result?.message).not.toContain("secret");
    expect(result?.message).not.toContain(source);
  }
});

test("only public web pages in regular windows can be translated", () => {
  for (const url of [
    "http://news.example/",
    "https://news.example/a",
    "https://172.15.1.2/",
    "http://172.32.1.2/",
    "https://[2606:4700:4700::1111]/",
  ]) {
    expect(canTranslate(url, false)).toBeTrue();
    expect(canTranslate(url, true)).toBeFalse();
  }
  const hosts = `localhost a.localhost. 127.0.0.1 127.1 [::1] 10.2.3.4 172.16.1.2 172.31.1.2
    192.168.0.1 169.254.2.3 100.64.1.1 0.0.0.0 224.0.0.1 [::] [fc00::2] [fe80::1] [ff02::1]
    [::ffff:192.168.1.1] [::ffff:127.0.0.1] printer.local printer.LOCAL. intranet intranet.`;
  for (const host of hosts.split(/\s+/))
    expect(canTranslate(`http://${host}/`, false), host).toBeFalse();
  for (const url of [
    "file:///tmp/x",
    "about:blank",
    "data:text/html,x",
    "blob:https://news.example/id",
    "browzer://new/",
    "view-source:https://news.example/",
    "https://user:pass@news.example/",
  ])
    expect(canTranslate(url, false), url).toBeFalse();
});
