import { z } from "zod";
import type { Centre, Status } from "./agent-model";

export function canRunTask(
  quitting: boolean,
  hasClient: boolean,
  status: Status,
  centre: Pick<Centre, "stale" | "emergencyStopped" | "engine">,
) {
  return (
    !quitting &&
    hasClient &&
    status === "connected" &&
    !centre.stale &&
    !centre.emergencyStopped &&
    centre.engine !== "failed"
  );
}

export const schedule = z.union([
  z.literal("hourly"),
  z.strictObject({ time: z.iso.time({ precision: -1 }), day: z.int().min(0).max(6).optional() }),
]);

export function nextRun(slot: z.infer<typeof schedule>, timeNow: number, last = timeNow) {
  // No slot is more than a week away. A later start means the clock was wrong then.
  const now = last - timeNow > 7 * 864e5 ? timeNow : Math.max(timeNow, last);
  const date = new Date(now);
  // Hourly includes both fall-back hours. Calendar times use the first occurrence.
  if (slot === "hourly") return now - (now % 60_000) + (60 - date.getMinutes()) * 60_000;
  const { time, day } = slot;
  const offset = day === undefined ? 0 : (day + 7 - date.getDay()) % 7;
  const at = (days: number) =>
    +new Date(
      date.getFullYear(),
      date.getMonth(),
      date.getDate() + days,
      Number(time.slice(0, 2)),
      Number(time.slice(3)),
    );
  const today = at(offset);
  return today > now ? today : at(offset + (day === undefined ? 1 : 7));
}

export const clock = {
  now: Date.now,
  after(fire: () => void, ms: number) {
    const timer = setTimeout(fire, ms);
    return () => clearTimeout(timer);
  },
};
