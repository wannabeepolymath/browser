import assert from "node:assert/strict";
import type { Observation } from "@browzer/protocol";

export const actions = {
  form: ["textbox Full name", "textbox Email", "button Next"],
  shop: ["button Add notebook", "button Add pen", "button Clear cart", "button Checkout"],
  article: [
    "link Findings",
    "link Observation table",
    "link register for the bird workshop",
    "searchbox Search reports",
  ],
};

export const search =
  'get("observations").remove();document.body.insertAdjacentHTML("afterbegin",\'<input type="search" aria-label="Search reports">\')';

export function checkActions(snapshot: Observation, fixture: keyof typeof actions) {
  assert(!snapshot.truncated);
  const actual = [];
  for (const { ref, label } of snapshot.elements) {
    const line = snapshot.text.split("\n").find((line) => line.endsWith(`[ref=${ref}]`));
    const role = line?.trim().split(" ")[0];
    if (role && ["button", "link", "textbox", "searchbox", "combobox"].includes(role))
      actual.push(`${role} ${label}`);
  }
  assert.deepEqual(actual.sort(), ["link All test sites", ...actions[fixture]].sort());
}
