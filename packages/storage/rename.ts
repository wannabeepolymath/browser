import { lstatSync, renameSync } from "node:fs";

export class MigrationError extends Error {}

export function moveData(previous: string, next: string, sqlite = false) {
  const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false });
  try {
    if (exists(next) || !exists(previous)) return;
    // Move recovery files first under the service lock. A retry can resume until the DB moves.
    if (sqlite) {
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        if (!exists(previous + suffix)) continue;
        if (exists(next + suffix)) throw new Error("Conflicting SQLite recovery files");
        renameSync(previous + suffix, next + suffix);
      }
    }
    renameSync(previous, next);
  } catch (cause) {
    throw new MigrationError(
      `Browzer could not move data from ${previous} to ${next}. Check permissions and retry.`,
      { cause },
    );
  }
}
