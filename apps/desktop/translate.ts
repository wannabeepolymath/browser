import { BlockList, isIP } from "node:net";
import { isLocal } from "../../packages/browser-runtime/destinations";
import { web } from "./model";

// destinations() resolves names over DNS. Menu availability must stay entirely local.
const privateIPs = new BlockList();
for (const [ip, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["224.0.0.0", 3],
  ["::", 127],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const)
  privateIPs.addSubnet(ip, bits, ip.includes(":") ? "ipv6" : "ipv4");

export function canTranslate(address: string, privateMode: boolean) {
  if (privateMode || !web(address)) return false;
  const url = new URL(address);
  if (isLocal(url)) return false;
  const host = url.hostname.replace(/^\[|\]$|\.$/g, "");
  if (isIP(host)) return !privateIPs.check(host, host.includes(":") ? "ipv6" : "ipv4");
  return host.includes(".") && !host.endsWith(".local");
}

export function translationURL(address: string, locale: string) {
  let tl = "en";
  try {
    const target = new Intl.Locale(Intl.DateTimeFormat.supportedLocalesOf(locale)[0] ?? "en");
    tl = target.language;
    if (tl === "zh") tl = target.maximize().script === "Hant" ? "zh-TW" : "zh-CN";
  } catch {
    // Use English when the OS has no usable language tag.
  }
  return `https://translate.google.com/translate?sl=auto&tl=${tl}&u=${encodeURIComponent(address)}`;
}
