import assert from "node:assert/strict";
import type { Observation } from "@browzer/protocol";
import type { HostedAction } from "./actions";

export async function exercise(
  url: string,
  snapshot: () => Promise<Observation>,
  run: (action: HostedAction) => Promise<unknown>,
  read: (code: string) => Promise<unknown>,
  review: () => unknown,
) {
  const act = async (action: HostedAction) => assert.equal(await run(action), undefined);
  async function ref(id: string) {
    const target = (await snapshot()).elements.find((el) => el.testId === id);
    assert(target, id);
    return target.ref;
  }
  const stale = { code: "stale" };
  await assert.rejects(run({ kind: "goto", url: url.replace("127.0.0.1", "127.0.0.2") }), {
    code: "denied",
  });
  await act({ kind: "goto", url: `${url}/shop` });
  await act({ kind: "click", ref: await ref("add-book") });
  await act({ kind: "click", ref: await ref("checkout") });
  // Remove the printed example so even a repeated copy of the valid value would fail.
  await read(`get('payment').querySelector('p').remove();
    window.attempts = 0;
    for (const event of ['invalid', 'submit'])
      get('payment').addEventListener(event, () => attempts++, true);`);
  const spaced = "4242 4242 4242 4242";
  const correct = spaced.replaceAll(" ", "");
  await act({ kind: "fill", ref: await ref("card"), value: spaced });
  const invalid = await snapshot();
  assert.match(invalid.text, /textbox Test card number invalid:format /);
  assert(!invalid.text.includes("invalid:missing"));
  assert(!JSON.stringify(invalid).includes(spaced));
  assert(!JSON.stringify(invalid).includes(correct));
  assert.match((await snapshot()).text, /textbox Test card number invalid:format /);
  await read("get('payment').reset()");
  const reset = await snapshot();
  assert(reset.text.includes("textbox Test card number"));
  assert(!reset.text.includes("invalid:"));
  await act({ kind: "fill", ref: await ref("card"), value: "" });
  assert.match((await snapshot()).text, /textbox Test card number invalid:missing /);
  await act({ kind: "fill", ref: await ref("card"), value: correct });
  const fixed = await snapshot();
  assert(!fixed.text.includes("invalid:"));
  assert(!JSON.stringify(fixed).includes(correct));
  assert.equal(await read("attempts"), 0);
  console.log("PASS card format marked then cleared on correction, no submit or invalid events");

  await act({ kind: "goto", url: url + "/form" });
  const old = await ref("name");
  const name = await ref("name");
  await assert.rejects(run({ kind: "fill", ref: old, value: "obsolete" }), stale);
  await act({ kind: "fill", ref: name, value: "Ada" });
  await act({ kind: "type", ref: name, text: " Lovelace" });
  await act({ kind: "press", ref: name, key: "!" });
  assert.equal(await read("get('name').value"), "Ada Lovelace!");
  await act({ kind: "press", ref: name, key: "Backspace" });
  assert.equal(await read("get('name').value"), "Ada Lovelace");
  await act({ kind: "fill", ref: await ref("email"), value: "incomplete" });
  assert(!(await snapshot()).text.includes("invalid:"));
  await act({ kind: "fill", ref: await ref("email"), value: "ada@example.test" });
  const next = await ref("next");
  await read("get('next').replaceWith(get('next').cloneNode(true))");
  await assert.rejects(run({ kind: "click", ref: next }), stale);
  await act({ kind: "click", ref: await ref("next") });
  const common = {
    site: url,
    area: false,
    implicit: false,
    ambiguous: false,
    implicitWrite: false,
    nameConsequence: null,
    nameMasked: false,
    password: false,
    payment: false,
  };
  const { details, ...form } = review() as Record<string, unknown>;
  assert.deepEqual(form, {
    ...common,
    name: "Next",
    url: url + "/form",
    testId: "next",
    destination: url + "/form",
    submits: true,
    method: "get",
    link: false,
  });
  assert.match(JSON.parse(String(details))[1], /^[0-9a-f]{64}$/);
  await read("get('registration').noValidate = false");
  await act({ kind: "select", ref: await ref("workshop"), value: "" });
  assert.match((await snapshot()).text, /combobox Workshop invalid:missing /);
  await act({ kind: "select", ref: await ref("workshop"), value: "birds" });
  assert(!(await snapshot()).text.includes("invalid:"));
  assert.equal(await read("get('workshop').value"), "birds");
  const select = await ref("workshop");
  await act({ kind: "back" });
  assert.equal(await read("location.pathname+location.search"), "/form");
  await assert.rejects(run({ kind: "select", ref: select, value: "plants" }), stale);
  await act({ kind: "forward" });
  assert.equal(await read("location.search"), "?step=2");
  await act({ kind: "goto", url: url + "/article" });
  await act({ kind: "reload" });
  await act({ kind: "scroll", x: 0, y: 120 });
  assert.equal(await read("scrollY"), 120);
  await read("get('field-note').style.cssText='overflow:auto;width:80px;height:16px'");
  await act({ kind: "scroll", ref: await ref("field-note"), x: 0, y: 20 });
  assert.equal(await read("get('field-note').scrollTop"), 20);
  const link = await ref("findings-link");
  await act({ kind: "hover", ref: link });
  assert(await read("get('findings-link').matches(':hover')"));
  await act({ kind: "click", ref: link });
  assert.equal(await read("location.hash"), "#findings");
  const { details: linkDetails, ...target } = review() as Record<string, unknown>;
  assert.deepEqual(target, {
    ...common,
    name: "Findings",
    url: url + "/article",
    testId: "findings-link",
    destination: url + "/article#findings",
    submits: false,
    method: "",
    link: true,
  });
  assert.equal(JSON.parse(String(linkDetails))[0], "Findings");
  await assert.rejects(run({ kind: "click", ref: link }), stale);
  console.log("PASS actions, link and form facts, stale and current references");
}
