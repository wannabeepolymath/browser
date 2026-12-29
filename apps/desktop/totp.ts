import { createHmac } from "node:crypto";

export type Setup = { key: string; algorithm: string; digits: number; period: number };

export function parseSetup(input: string): Setup | string {
  let key = input.trim();
  let algorithm = "SHA1";
  let digits = 6;
  let period = 30;
  if (key.includes(":")) {
    const address = /^otpauth:\/\/totp\/([^/?#\s]+)\?([^#\s]+)$/i.exec(key);
    if (!address) return "Use a TOTP setup address. HOTP isn’t supported.";
    const query = address[2] ?? "";
    try {
      decodeURIComponent(key);
    } catch {
      return "Check the encoding of the setup address.";
    }
    const params = new URLSearchParams(query);
    const allowed = ["secret", "algorithm", "digits", "period", "issuer"];
    for (const name of params.keys())
      if (!allowed.includes(name) || params.getAll(name).length !== 1 || !params.get(name)?.trim())
        return "Remove empty, repeated or unsupported setup parameters.";
    key = params.get("secret") ?? "";
    algorithm = (params.get("algorithm") ?? algorithm).toUpperCase();
    if (!["SHA1", "SHA256", "SHA512"].includes(algorithm)) return "Use SHA1, SHA256 or SHA512.";
    const size = params.get("digits") ?? "6";
    if (!/^[68]$/.test(size)) return "Choose a 6- or 8-digit code.";
    digits = Number(size);
    const seconds = params.get("period") ?? "30";
    if (!/^[1-9]\d{0,2}$/.test(seconds) || Number(seconds) > 300)
      return "Use a period of 1 to 300 seconds.";
    period = Number(seconds);
  }
  key = key.replaceAll(" ", "");
  const invalid = "Check the Base32 setup key and its padding.";
  if (!/^[a-zA-Z2-7]+=*$/.test(key) || (key.includes("=") && key.length % 8)) return invalid;
  const raw = key.replace(/=+$/, "").toUpperCase();
  if (key.length - raw.length > 6) return invalid;
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of raw) {
    value = (value << 5) | "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >> bits) & 255);
    }
  }
  if (bits >= 5 || value & ((1 << bits) - 1)) return invalid;
  return { key: Buffer.from(bytes).toString("base64"), algorithm, digits, period };
}

export function totp({ key, algorithm, digits, period }: Setup, now: number) {
  const step = period * 1000;
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / step)));
  const hash = createHmac(algorithm, Buffer.from(key, "base64")).update(counter).digest();
  const n = hash.readUInt32BE(hash.readUInt8(hash.length - 1) & 15) & 0x7fffffff;
  return { code: String(n % 10 ** digits).padStart(digits, "0"), remaining: step - (now % step) };
}
