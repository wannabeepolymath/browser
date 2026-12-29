import { expect, test } from "bun:test";
import { parseSetup, totp } from "./totp";

const key = "GEZDGNBVGY3TQOJQ".repeat(2);
const address = `otpauth://totp/Example:ada%40example.test?issuer=Example&secret=${key}`;

test("RFC 6238 Appendix B, all algorithms and rollover", () => {
  const vectors = [
    [59, "94287082", "46119246", "90693936"],
    [1111111109, "07081804", "68084774", "25091201"],
    [1111111111, "14050471", "67062674", "99943326"],
    [1234567890, "89005924", "91819424", "93441116"],
    [2000000000, "69279037", "90698825", "38618901"],
    [20000000000, "65353130", "77737706", "47863826"],
  ] as const;
  for (const [i, algorithm] of ["SHA1", "SHA256", "SHA512"].entries()) {
    const bytes = Buffer.from("1234567890".repeat(7).slice(0, [20, 32, 64][i]));
    const setup = { key: bytes.toString("base64"), algorithm, digits: 8, period: 30 };
    for (const row of vectors) expect(totp(setup, row[0] * 1000).code).toBe(String(row[i + 1]));
  }
  const setup = parseSetup("gezdgnbv gy3tqojq ".repeat(2));
  if (typeof setup === "string") throw Error(setup);
  expect(parseSetup(address)).toEqual(setup);
  expect(totp(setup, 29999)).toEqual({ code: "755224", remaining: 1 });
  expect(totp(setup, 30000)).toEqual({ code: "287082", remaining: 30000 });
  const full = parseSetup(`${address}&algorithm=SHA256&digits=8&period=300`);
  expect(full).toEqual({ ...setup, algorithm: "SHA256", digits: 8, period: 300 });
  expect(parseSetup("MZXW6YTBOI======")).toEqual(parseSetup("MZXW6YTBOI"));
});

test("rejects malformed keys and unsupported setup addresses without echoing them", () => {
  const extras =
    "algorithm=MD5 period=0 period=1.5 period=301 digits=7 secret=MY counter=1 extra=x";
  const invalid = ["", "A", "AB", "M0", "MY=", "MY==============", "MY======A"];
  const authorities = ["hotp", "user@totp", "totp:42"];
  for (const value of [
    ...invalid,
    "otpauth://totp/a?issuer=b",
    address.replace("Example&", "&"),
    ...authorities.map((host) => address.replace("totp/", `${host}/`)),
    address.replace("Example&", "Example#x&"),
    address.replace("Example:", "%xx:"),
    ...extras.split(" ").map((p) => `${address}&${p}`),
  ]) {
    const error = parseSetup(value);
    expect(typeof error).toBe("string");
    expect(error).not.toContain(key);
  }
});
