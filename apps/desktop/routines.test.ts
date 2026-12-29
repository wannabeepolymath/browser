import { expect, test } from "bun:test";
import { nextRun } from "./routines";

test("hourly, daily and weekly slots are strictly future local times", () => {
  const sunday = +new Date(2026, 11, 27, 23, 53);
  const monday = +new Date(2026, 11, 28);
  expect(nextRun("hourly", sunday)).toBe(monday);
  expect(nextRun("hourly", monday)).toBe(monday + 3600000);
  expect(nextRun({ time: "00:00" }, sunday)).toBe(monday);
  expect(nextRun({ time: "00:00" }, monday)).toBe(+new Date(2026, 11, 29));
  expect(nextRun({ time: "00:00", day: 1 }, sunday)).toBe(monday);
  expect(nextRun({ time: "00:00", day: 1 }, monday)).toBe(+new Date(2027, 0, 4));
  expect(nextRun({ time: "23:54", day: 0 }, sunday)).toBe(sunday + 60_000);
  expect(nextRun({ time: "23:52", day: 0 }, sunday)).toBe(+new Date(2027, 0, 3, 23, 52));
});

test("local hours survive short and long days and a repeated clock time runs once", () => {
  const before = process.env.TZ;
  try {
    process.env.TZ = "America/New_York";
    for (const [month, date, hours] of [
      [2, 8, 23],
      [10, 1, 25],
    ] as const) {
      const yesterday = +new Date(2026, month, date - 1, 9);
      const morning = yesterday + hours * 3600000;
      expect(nextRun({ time: "09:00" }, yesterday)).toBe(morning);
      expect(nextRun({ time: "09:00", day: 0 }, yesterday)).toBe(morning);
    }
    const spring = +new Date(2026, 2, 8);
    expect(nextRun({ time: "02:30" }, spring)).toBe(+new Date(2026, 2, 8, 3, 30));
    expect(nextRun({ time: "02:30" }, spring + 4 * 3600000)).toBe(+new Date(2026, 2, 9, 2, 30));
    const first = +new Date(2026, 10, 1, 1, 30);
    expect(nextRun("hourly", first)).toBe(first + 30 * 60_000);
    expect(nextRun({ time: "01:30" }, first)).toBe(+new Date(2026, 10, 2, 1, 30));
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});

test("admission requires the live desktop service and a recoverable engine", async () => {
  const { canRunTask } = await import("./routines");
  const ready = { stale: false, emergencyStopped: false };
  expect(canRunTask(false, true, "connected", ready)).toBeTrue();
  for (const engine of ["stopped", "running", "starting"] as const)
    expect(canRunTask(false, true, "connected", { ...ready, engine })).toBeTrue();
  expect(canRunTask(true, true, "connected", ready)).toBeFalse();
  expect(canRunTask(false, false, "connected", ready)).toBeFalse();
  expect(canRunTask(false, true, "external", ready)).toBeFalse();
  expect(canRunTask(false, true, "connected", { ...ready, stale: true })).toBeFalse();
  expect(canRunTask(false, true, "connected", { ...ready, emergencyStopped: true })).toBeFalse();
  expect(canRunTask(false, true, "connected", { ...ready, engine: "failed" })).toBeFalse();
});

test("admission closes as soon as release drops the client, before cleanup resolves", async () => {
  const { Control } = await import("./control");
  const control = new Control("", () => {}, "/unused");
  const closing = Promise.withResolvers<void>();
  Object.assign(control, {
    status: "connected",
    client: { close() {} },
    endpoint: { close: () => closing.promise },
  });
  expect(control.canRunTask(false)).toBeTrue();
  const pending = control.close();
  try {
    expect(control.state(true).status).toBe("connected");
    expect(control.canRunTask(false)).toBeFalse();
  } finally {
    closing.resolve();
    await pending;
  }
});

test("a start recorded under a far-future clock does not hold later slots back", () => {
  const now = +new Date(2026, 5, 1, 8, 59);
  const slot = +new Date(2026, 5, 1, 9);
  const week = 7 * 864e5;
  expect(nextRun("hourly", now, slot)).toBe(slot + 3_600_000);
  expect(nextRun({ time: "09:00", day: 1 }, now, slot)).toBe(slot + week);
  expect(nextRun({ time: "09:00" }, now, now + week)).toBe(+new Date(2026, 5, 8, 9));
  expect(nextRun({ time: "09:00" }, now, now + week + 1)).toBe(slot);
});
