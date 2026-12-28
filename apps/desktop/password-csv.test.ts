import { expect, test } from "bun:test";
import { inspect } from "node:util";
import { parsePasswordCsv } from "./password-csv";

const origin = "https://shop.example";
const header = "url,username,password";
const login = { row: 2, origin, username: "emi", password: "correct-horse" };

for (const columns of [
  "name,URL,UserName,PASSWORD,notes",
  "name,Origin,username,password,notes",
  "name,LOGIN_URI,login_username,Login_Password,notes",
]) {
  test(`CSV recognizes ${columns}`, () => {
    expect(
      parsePasswordCsv(`${columns}\nShop,${origin}/sign-in,emi,correct-horse,private`),
    ).toEqual([login]);
  });
}

test("CSV reads reordered columns, a BOM, CRLF, commas, doubled quotes and embedded newlines", () => {
  const text =
    '\uFEFFpassword,login_username,url\r\n"one, ""two""\r\nthree","emi, jr",https://SHOP.example:443/cart\r\n';
  expect(parsePasswordCsv(text)).toEqual([
    { ...login, username: "emi, jr", password: 'one, "two"\r\nthree' },
  ]);
});

for (const columns of ["username,password", "url,password", "url,username"]) {
  test(`CSV reports a missing column for ${columns}`, () => {
    expect(() => parsePasswordCsv(`${columns}\nemi,correct-horse`)).toThrow(
      expect.objectContaining({ code: "missing_column" }),
    );
  });
}

test("CSV numbers skipped records, omits secrets from reasons and ignores empty lines", () => {
  const text = [
    header,
    `${origin},emi,correct-horse`,
    "",
    "http://shop.example,emi,plain-http",
    "ftp://shop.example,emi,other-scheme",
    "https://a:b@shop.example,emi,embedded",
    "not a URL,emi,invalid",
    `${origin},emi,`,
    "",
  ].join("\n");
  expect(parsePasswordCsv(text)).toEqual([
    login,
    { row: 4, skipped: "invalid_origin" },
    { row: 5, skipped: "invalid_origin" },
    { row: 6, skipped: "invalid_origin" },
    { row: 7, skipped: "invalid_origin" },
    { row: 8, skipped: "empty_password" },
  ]);
});

for (const [problem, field] of [
  ["unterminated quote", '"blue-moon'],
  ["text after a closing quote", '"blue-moon"extra'],
]) {
  test(`CSV rejects ${problem} without returning or exposing earlier rows`, () => {
    let error: unknown;
    try {
      parsePasswordCsv(`${header}\n${origin},emi-user,correct-horse\n${origin},sam-user,${field}`);
    } catch (cause) {
      error = cause;
    }
    expect(error).toMatchObject({ code: "invalid_csv" });
    const details = inspect(error, { depth: null, showHidden: true, customInspect: false });
    expect(details).not.toMatch(/emi-user|correct-horse|sam-user|blue-moon/);
  });
}
