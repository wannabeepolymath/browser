import { expect, test } from "bun:test";
import { classifyClick } from "../../apps/service/policy";
import type { ClickInfo } from "../../packages/browser-runtime";

const click: ClickInfo = {
  site: "https://example.org",
  destination: "https://example.org/order",
  name: "Next",
  ambiguous: false,
  password: false,
  payment: false,
  submits: false,
  method: "",
  link: false,
  implicitWrite: false,
};
const post = { submits: true, method: "post" };
const get = { submits: true, method: "get" };
for (const [input, anonymous, signedIn] of [
  [{ link: true, name: "Book" }, "browse", "browse"],
  [{ ...get, name: "Search" }, "browse", "browse"],
  [{ ...get, implicitWrite: true }, "browse", "submit"],
  [post, "browse", "submit"],
  [{ ...post, password: true }, "submit", "submit"],
  [{ ...get, payment: true }, "purchase", "purchase"],
  [{ name: "Publish now" }, "browse", "send"],
  [{ name: "Transfer funds" }, "browse", "send"],
  [{ name: "Remove entry" }, "browse", "delete"],
  [{ name: "Checkout" }, "browse", "purchase"],
  [{ name: "Confirm" }, "browse", "submit"],
  [{ name: "Postcode lookup" }, "browse", "browse"],
  [{ ambiguous: true, link: true }, "submit", "submit"],
] as const) {
  test(`click policy ${JSON.stringify(input)}`, () => {
    expect(classifyClick({ ...click, ...input }, false)).toBe(anonymous);
    expect(classifyClick({ ...click, ...input }, true)).toBe(signedIn);
  });
}
