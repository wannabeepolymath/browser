import { expect, test } from "bun:test";
import { canPeek, newWindow, snapshot, Tabs, tab } from "./model";

test("only a current owner web page can peek at web links", () => {
  const page = tab("https://journal.example/");
  const link = "https://journal.example/notes";
  expect(canPeek(page, page, link)).toBeTrue();
  expect(canPeek(page, page, "http://library.example/")).toBeTrue();
  for (const url of ["browzer://agents/", "browzer://new/", "view-source:https://example.org"]) {
    const internal = tab(url);
    expect(canPeek(internal, internal, link)).toBeFalse();
  }
  for (const url of ["javascript:void(0)", "file:///notes", "browzer://history/", "mailto:a@b"])
    expect(canPeek(page, page, url)).toBeFalse();
  // Hosted and takeover views have no identity in the current owner view.
  const agent = tab(page.url);
  expect(canPeek(agent, page, link)).toBeFalse();
  expect(canPeek({ ...agent, id: page.id }, page, link)).toBeFalse();
});

test("a detached page joins the workspace beside its opener only on promotion", () => {
  for (const split of [false, true]) {
    const tabs = new Tabs(newWindow("https://journal.example/"));
    const owner = tabs.active;
    const other = tabs.open("https://library.example/", true);
    const before = snapshot(tabs.state);
    const peek = tab("https://journal.example/notes");
    peek.url += "/next";
    expect(tabs.promote(peek, 787, true)).toBeFalse();
    expect(snapshot(tabs.state)).toEqual(before);
    expect(tabs.closed).toEqual([]);
    expect(tabs.promote(peek, 788, split)).toBeTrue();
    expect(tabs.all).toEqual([owner, peek, other]);
    expect(tabs.active).toBe(peek);
    expect(tabs.active.url).toBe("https://journal.example/notes/next");
    expect(tabs.partner).toBe(split ? owner : undefined);
    expect(tabs.closed).toEqual([]);
  }
});
