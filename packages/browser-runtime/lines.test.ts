import { expect, test } from "bun:test";
import { type Aria, describe } from "./isolated";

function capture(tree: (Aria | string)[]) {
  const layout = { lines: [] as string[], refLines: [] as number[] };
  const view = describe(tree, "about:blank", "Test", ["secret"], () => {}, layout);
  return { view, ...layout };
}

test("only formatter markers are excluded, even across embedded line breaks", () => {
  const { view, lines, refLines } = capture([
    "literal [ref=e2]",
    {
      role: "group",
      name: "茶 🌊",
      children: [{ role: "button", ref: "e1", name: "A\nB [ref=page] secret", disabled: true }],
    },
  ]);
  const ref = view.elements[0]?.ref;
  expect(ref).toMatch(/^[a-f0-9-]{12}-e1$/);
  expect(view.text).toBe(
    `text literal [ref=e2]\ngroup 茶 🌊\n button A\nB [ref=page] … disabled [ref=${ref}]\n`,
  );
  expect(lines).toEqual([
    "text literal [ref=e2]",
    "group 茶 🌊",
    " button A",
    "B [ref=page] … disabled",
  ]);
  expect(refLines).toEqual([3]);
  expect(view.truncated).toBe(false);
});

test("editable text is absent from both representations", () => {
  const roles = ["textbox", "searchbox", "combobox", "spinbutton"];
  const { view, lines } = capture(roles.map((role) => ({ role, name: "Label", text: "typed" })));
  expect(lines).toEqual(roles.map((role) => `${role} Label`));
  expect(view.text).toBe("textbox Label\nsearchbox Label\ncombobox Label\nspinbutton Label\n");
});

test("truncation preserves the old budget and emits no partial marker", () => {
  const { view, lines, refLines } = capture([
    "first",
    { role: "button", name: "z".repeat(16000), ref: "e1" },
  ]);
  const budget =
    16000 -
    JSON.stringify({ url: "about:blank", title: "Test", text: "", truncated: false, elements: [] })
      .length;
  expect(view.truncated).toBe(true);
  expect(view.text).toBe("text first\nbutton ".padEnd(budget, "z"));
  expect(lines.join("\n")).toBe(view.text);
  expect(view.elements).toEqual([]);
  expect(refLines).toEqual([]);
});
