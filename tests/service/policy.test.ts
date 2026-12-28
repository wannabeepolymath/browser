import { expect, test } from "bun:test";
import { classifyClick } from "../../apps/service/policy";
import { formatReview } from "../../packages/browser-runtime/isolated";

const click = {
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

test("approval destinations always show the real site and mask private echoes after it", () => {
  const site = "https://shop.example:8443";
  for (const [destination, display] of [
    [`${site}/pay`, `${site}/pay`],
    [`${site}/shop?order=shop#shop`, `${site}/…?order=…#…`],
    ["https://user:secret@shop.example:8443/pay", `${site}/pay`],
  ] as const) {
    const facts = formatReview(
      { ...click, destination, url: site, testId: null, area: false, summary: "", payload: "" },
      click.name,
      ["https", "shop", "8443"],
      () => "digest",
    );
    expect(facts.destination).toBe(destination);
    const displayed = facts.maskedDestination ?? facts.destination;
    expect(displayed).toBe(display);
    expect(URL.parse(displayed)?.origin).toBe(site);
  }
});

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
  [{ ...post, payment: true, name: "Send" }, "purchase"],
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
    const { name, site, ...control } = { ...click, ...input };
    const target = { ...control, url: site, testId: null, area: false, summary: "", payload: "" };
    for (const secrets of [[], [name]]) {
      const facts = formatReview(target, name, secrets, () => "digest");
      expect(facts.name).toBe(secrets.length ? "…" : name);
      if (secrets.length) expect(JSON.stringify(facts)).not.toContain(name);
      expect(classifyClick({ ...facts, site })).toBe(expected);
    }
  });
}
