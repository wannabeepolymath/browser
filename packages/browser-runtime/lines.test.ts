import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { type Aria, describe, isolated, type Marker, markFields } from "./isolated";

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

test("native user-invalid and agent-filled controls expose a fixed reason, never field data", () => {
  class Node {
    isConnected = true;
    localName = "input";
    value = "private-entry";
    pattern = "private-pattern";
    validationMessage = "private-message";
    validity = {};
    willValidate = true;
    form: { noValidate: boolean } | null = { noValidate: false };
    touched = false;
    matches = (selector: string) => selector === ":user-invalid" && this.touched;
    getAttribute = () => null;
  }
  class Input extends Node {}
  const field = new Input();
  const document = { createElement: () => ({}), activeElement: field, hasFocus: () => true };
  const { query } = runInNewContext(`(${isolated.toString()})()`, {
    document,
    Element: Node,
    HTMLElement: Node,
    HTMLSelectElement: class {},
    HTMLTextAreaElement: class {},
    HTMLInputElement: Input,
    HTMLCanvasElement: class {},
    HTMLMediaElement: class {},
  });
  const info = (el = field) => JSON.parse(query(el, "info").textContent);
  expect(info(Object.assign(new Node(), { touched: true })).invalid).toBeUndefined();
  const node = { role: "textbox", name: "Card", ref: "e1", text: field.value };
  const fake = "Card invalid:other [ref=e1]";
  const tree = [node, fake, { ...node, ref: "e2", name: "Name" }];
  expect(info().invalid).toBeUndefined();
  field.validity = { valid: false, valueMissing: true };
  expect(info().invalid).toBeUndefined();
  const filled = new Input();
  filled.validity = { valid: false, patternMismatch: true };
  query(filled, "filled");
  expect(info(filled).invalid).toBe("format");
  expect(info().invalid).toBeUndefined();
  expect(JSON.parse(query(field, "private").textContent)).toEqual([]);
  filled.willValidate = false;
  expect(info(filled).invalid).toBeUndefined();
  filled.willValidate = true;
  filled.form = { noValidate: true };
  expect(info(filled).invalid).toBeUndefined();
  filled.form = null;
  expect(info(filled).invalid).toBe("format");
  filled.validity = { valid: true };
  expect(info(filled).invalid).toBeUndefined();
  filled.value = "page-rewrite";
  filled.validity = { valid: false, patternMismatch: true };
  expect(info(filled).invalid).toBeUndefined();
  filled.touched = true;
  expect(info(filled).invalid).toBe("format");
  filled.touched = false;
  filled.value = "";
  filled.validity = { valid: false, valueMissing: true };
  expect(info(filled).invalid).toBeUndefined();
  query(filled, "filled");
  expect(info(filled).invalid).toBe("missing");
  field.form = { noValidate: true };
  field.touched = true;
  for (const [why, flags] of Object.entries({
    missing: ["valueMissing"],
    format: ["patternMismatch", "typeMismatch"],
    range: ["tooLong", "tooShort", "rangeUnderflow", "rangeOverflow", "stepMismatch"],
    other: ["customError"],
  })) {
    for (const flag of flags) {
      field.validity = { [flag]: true };
      const data = info();
      const markers: Marker[] = [];
      const view = describe(tree, "", "", [], (_ref, _key, _el, at, line) =>
        markers.push({ at, line, reason: data.invalid }),
      );
      markFields(view, markers);
      const [a, b] = view.elements;
      expect(view.text).toBe(
        `textbox Card invalid:${why} [ref=${a?.ref}]\ntext ${fake}\ntextbox Name invalid:${why} [ref=${b?.ref}]\n`,
      );
      expect(JSON.stringify([data, view])).not.toContain("private-");
    }
  }
  query(field, "mark");
  expect(JSON.parse(query(field, "private").textContent)).toEqual([field.value]);
});

test("snapshot state uses only field presence and the media element's playback flags", () => {
  class Node {
    isConnected = true;
    getAttribute = () => null;
    matches = () => false;
  }
  class Input extends Node {
    type = "text";
    value = "Ω雪";
  }
  class TextArea extends Node {
    value = " ";
  }
  class Media extends Node {
    paused = true;
    muted = false;
    currentTime = 123.45;
    src = "/private.wav";
  }
  const { query } = runInNewContext(`(${isolated.toString()})()`, {
    document: { createElement: () => ({}) },
    Element: Node,
    HTMLInputElement: Input,
    HTMLTextAreaElement: TextArea,
    HTMLSelectElement: class {},
    HTMLCanvasElement: class {},
    HTMLMediaElement: Media,
  });
  const info = (el: Node) => JSON.parse(query(el, "info").textContent);
  const field = new Input();
  const prefilled = info(field);
  expect(prefilled.state).toBe("filled");
  field.type = "password";
  field.value = "雪".repeat(30);
  query(field, "filled");
  expect(info(field)).toEqual(prefilled);
  expect(JSON.stringify(prefilled)).not.toMatch(/[Ω雪]/);
  field.value = "";
  expect(info(field).state).toBeUndefined();
  expect(info(new TextArea()).state).toBe("filled");
  for (const type of ["checkbox", "radio", "range", "file"])
    expect(info(Object.assign(field, { type, value: "on" })).state).toBeUndefined();

  const media = new Media();
  expect(info(media).state).toBe("paused");
  media.muted = true;
  expect(info(media).state).toBe("paused muted");
  media.paused = false;
  expect(info(media).state).toBe("playing muted");
  media.muted = false;
  expect(info(media).state).toBe("playing");
  expect(JSON.stringify(info(media))).not.toMatch(/123|private/);
});

test("the isolated snapshot predicate reads sensitivity without changing human masking", () => {
  class Input {
    type = "text";
    value = "Ada";
  }
  const field = new Input();
  const document = { querySelectorAll: () => [field], createElement: () => ({}) };
  const { query }: ReturnType<typeof isolated> = runInNewContext(`(${isolated.toString()})()`, {
    document,
    HTMLInputElement: Input,
    HTMLCanvasElement: class {},
    HTMLSelectElement: class {},
    HTMLTextAreaElement: class {},
  });
  const read = (key: string) => query(field, key)?.textContent;
  expect(read("populated")).toBe("false");
  expect(read("sensitive")).toBe("false");
  field.type = "password";
  expect(read("populated")).toBe("true");
  expect(read("sensitive")).toBe("true");
  expect(read("private")).toBe("[]");
  field.value = "";
  expect(read("populated")).toBe("false");
});
