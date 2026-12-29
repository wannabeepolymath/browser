import { expect, test } from "bun:test";
import { canTranslate, translationURL } from "./translate";

test("Google Translate receives one encoded page address and the app language", () => {
  expect(translationURL("https://news.example/a?q=x%20y&n=2#top", "en-GB")).toBe(
    "https://translate.google.com/translate?sl=auto&tl=en&u=https%3A%2F%2Fnews.example%2Fa%3Fq%3Dx%2520y%26n%3D2%23top",
  );
  for (const [locale, language] of [
    ["fr-CA", "fr"],
    ["pt-BR", "pt"],
    ["de", "de"],
    ["zh-CN", "zh-CN"],
    ["zh-TW", "zh-TW"],
    ["zh-Hant-HK", "zh-TW"],
    ["", "en"],
    ["bad locale", "en"],
    ["und", "en"],
  ] as const)
    expect(new URL(translationURL("http://news.example/", locale)).searchParams.get("tl")).toBe(
      language,
    );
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
