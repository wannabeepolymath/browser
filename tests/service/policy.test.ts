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

for (const [input, expected, shared = expected] of [
  [{ link: true, name: "Book" }, "browse"],
  [{ link: true, name: "  LoG OUT!  " }, "browse", "submit"],
  [{ name: "Sign\u00a0out" }, "browse", "submit"],
  [{ link: true, name: "Switch account…" }, "browse", "submit"],
  [{ link: true, name: "Sign out of Work" }, "browse", "submit"],
  [{ link: true, name: "Log out: Work" }, "browse", "submit"],
  [{ link: true, name: "Account settings" }, "browse"],
  [{ link: true, name: "Sign in" }, "browse"],
  [{ link: true, name: "Help: how to log out" }, "browse"],
  [{ link: true, name: "How to sign out of old devices safely" }, "browse"],
  [{ link: true, name: "Sign outside" }, "browse"],
  [{ link: true, name: "Switch accounting" }, "browse"],
  [{ link: true, name: "Change accounts" }, "browse"],
  [{ link: true, name: "Logoff" }, "browse"],
  [{ link: true, name: "Signoff" }, "browse"],
  [{ ...post, name: "Sign out" }, "submit"],
  [{ ...post, payment: true, name: "Log out" }, "purchase"],
  [{ name: "Switch accounts to buy now" }, "purchase"],
  [{ name: "Sign out and delete data" }, "delete"],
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
      expect(classifyClick({ ...facts, site }, true)).toBe(shared);
    }
  });
}

function destinationReview(destination: string, ...privateValues: string[]) {
  return formatReview(
    { ...click, destination, url: click.site, testId: null, area: false, summary: "", payload: "" },
    click.name,
    privateValues,
    () => "digest",
  );
}

const shop = "https://shop.example";
const order = `${shop}/order/493`;
for (const value of [order, "shop.example/order"]) {
  test(`approval destination masks the path in a private value spanning the origin: ${value}`, () => {
    const facts = destinationReview(order, value);
    const shown = facts.maskedDestination ?? facts.destination;
    expect(new URL(shown).origin).toBe(shop);
    expect(shown).not.toContain("order");
    if (value === order) expect(shown).not.toContain("493");
    expect(facts.destination).toBe(order);
  });
}

test("approval destination keeps public paths and masks path-only values", () => {
  expect(destinationReview(order).maskedDestination).toBeUndefined();
  expect(destinationReview(order, "shop.example").maskedDestination ?? order).toBe(order);
  expect(destinationReview(order, "493").maskedDestination).toBe(`${shop}/order/…`);
});

for (const [suffix, value] of [
  ["/orders@other.example/confirm", "/orders"],
  ["/orders@other.example/confirm", "/"],
  ["/orders?name@other.example/confirm", "?"],
  ["/orders#name@other.example/confirm", "#"],
  [":8443/orders@other.example/confirm", "/orders"],
  [":8443/orders/confirm", "/orders"],
] as const) {
  test(`approval destination preserves the site when masking ${value} in ${suffix}`, () => {
    const destination = shop + suffix;
    const { maskedDestination } = destinationReview(destination, value);
    const shown = maskedDestination ?? destination;
    if (value === "/orders") expect(shown).not.toContain("orders");
    expect(new URL(shown).origin).toBe(new URL(destination).origin);
  });
}

test("approval destination keeps the port and public path around a private order number", () => {
  const site = `${shop}:8443`;
  const { maskedDestination } = destinationReview(`${site}/orders/493/confirm`, "493");
  expect(maskedDestination).toBe(`${site}/orders/…/confirm`);
  expect(new URL(String(maskedDestination)).origin).toBe(site);
});

function displayedDestination(destination: string, ...privateValues: string[]) {
  const facts = destinationReview(destination, ...privateValues);
  expect(facts.destination).toBe(destination);
  return facts.maskedDestination ?? facts.destination;
}

const orderWithCredentials = "https://user:password@shop.example/order/493";
for (const value of [order, orderWithCredentials]) {
  const form = value === order ? "without credentials" : "with credentials";
  test(`approval destination hides a private order address supplied ${form}`, () => {
    const shown = displayedDestination(orderWithCredentials, value);
    expect(new URL(shown).origin).toBe(shop);
    expect(shown).not.toContain("user");
    expect(shown).not.toContain("password");
    expect(shown).not.toContain("order/493");
  });
}

test("approval destination drops credentials but keeps a public order address readable", () => {
  expect(displayedDestination(orderWithCredentials)).toBe(order);
});

const confirmation = `${shop}/orders/493/confirm?step=2#pay`;
for (const value of ["/orders", "orders"]) {
  test(`approval destination keeps the public path, query and fragment after masking ${value}`, () => {
    const shown = displayedDestination(confirmation, value);
    expect(new URL(shown).origin).toBe(shop);
    expect(shown).not.toContain("orders");
    expect(shown).toContain("/493/confirm?step=2#pay");
  });
}

test("approval destinations distinguish two orders after masking the same leading path", () => {
  const first = displayedDestination(confirmation, "/orders");
  const second = displayedDestination(`${shop}/orders/827/confirm?step=2#pay`, "/orders");
  expect(first).not.toBe(second);
});
