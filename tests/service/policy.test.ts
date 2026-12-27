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
for (const [input, expected] of [
  [{ link: true, name: "Book" }, "browse"],
  [{ ...get, name: "Search" }, "browse"],
  [{ ...get, name: "Next page" }, "browse"],
  [{ name: "Previous page" }, "browse"],
  [{ name: "Postcode lookup" }, "browse"],
  [{ ...get, implicitWrite: true, name: "Save note" }, "submit"],
  [{ ...get, name: "Submit registration" }, "submit"],
  [post, "submit"],
  [{ ...post, name: "Send message" }, "send"],
  [{ ...post, name: "Post comment" }, "send"],
  [{ ...post, name: "Place order" }, "purchase"],
  [{ ...post, password: true }, "submit"],
  [{ ...get, payment: true }, "purchase"],
  // Hosted card fields can be in another frame. Only the button name is available.
  [{ name: "Pay", payment: false }, "purchase"],
  [{ name: "Buy" }, "purchase"],
  [{ name: "Book visit" }, "purchase"],
  [{ name: "Place order" }, "purchase"],
  [{ name: "Delete" }, "delete"],
  [{ name: "Send" }, "send"],
  [{ name: "Publish now" }, "send"],
  [{ name: "Transfer funds" }, "send"],
  [{ name: "Remove entry" }, "delete"],
  [{ name: "Checkout" }, "purchase"],
  [{ name: "Confirm" }, "submit"],
  [{ ambiguous: true, link: true }, "submit"],
] as const) {
  test(`click policy ${JSON.stringify(input)}`, () => {
    expect(classifyClick({ ...click, ...input })).toBe(expected);
  });
}
