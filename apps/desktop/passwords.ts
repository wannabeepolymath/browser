import { constants, createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { exportPasswordCsv, importPasswords, parsePasswordCsv } from "./password-csv";
import type { Store } from "./store";
import { parseSetup } from "./totp";
import { type Login, type Vault, type VaultCrypto, type VaultEntry, vaultOrigin } from "./vault";

const request = z.union([
  z.strictObject({ op: z.literal("list-notes") }),
  z.strictObject({ op: z.enum(["open-note", "delete-note"]), id: z.uuid() }),
  z.strictObject({
    op: z.literal("save-note"),
    id: z.uuid().optional(),
    title: z.string().trim(),
    body: z.string(),
  }),
  z.strictObject({ op: z.literal("fill-touch-id"), enabled: z.boolean() }),
  z.strictObject({ op: z.literal("never-saved") }),
  z.strictObject({
    op: z.literal("allow-saving"),
    origin: z.string().refine((origin) => vaultOrigin(origin) === origin),
  }),
  z.strictObject({ op: z.literal("list"), q: z.string().optional() }),
  z.strictObject({ op: z.enum(["reveal", "remove", "code"]), id: z.uuid() }),
  z.strictObject({ op: z.literal("setup"), id: z.uuid(), key: z.string().max(4096).nullable() }),
  z.strictObject({ op: z.literal("update"), id: z.uuid(), password: z.string().min(1) }),
  z.strictObject({ op: z.enum(["import", "export"]) }),
]);
export type PasswordRequest = z.infer<typeof request>;
export type PasswordEntry = Omit<VaultEntry, "createdAt"> & { hasCode?: boolean };
type PasswordResult =
  | { notes: Awaited<ReturnType<Vault["notes"]>> }
  | { note: { title: string; body: string } }
  | { entries: PasswordEntry[] }
  | { origins: string[] }
  | { code: string; remaining: number }
  | { invalidSetup: string }
  | { password: string }
  | { ok: true }
  | { cancelled: true }
  | { imported: number; duplicates: number; skipped: number }
  | { imported: number; stopped: true; code: "unavailable" }
  | {
      error:
        | "note_title"
        | "note_body"
        | "note_missing"
        | "note_limit"
        | "invalid_request"
        | "auth_required"
        | "auth_unavailable"
        | "not_found"
        | "unavailable"
        | "invalid_csv"
        | "file_error";
    };
export type PasswordReply = PasswordResult | { ok: true; omitted: number; exported: number };

type Options = {
  store: Pick<Store, "fillTouchID">;
  vault: Vault;
  canAuth?: () => boolean;
  auth(reason: string): Promise<boolean>;
  pickCsv(): Promise<string | undefined>;
  saveCsv(text: string, count: number): Promise<boolean>;
};

export function passwordsHandler({ store, vault, canAuth, auth, pickCsv, saveCsv }: Options) {
  return async (input: unknown): Promise<PasswordResult | { ok: true; omitted: number }> => {
    const parsed = request.safeParse(input);
    if (!parsed.success) return { error: "invalid_request" };
    const action = parsed.data;
    if (action.op === "fill-touch-id") {
      if (canAuth?.() === false) return { error: "auth_unavailable" };
      if (
        !action.enabled &&
        !(await auth("Turn off Touch ID for filling in Browzer").catch(() => false))
      )
        return { error: "auth_required" };
      store.fillTouchID = action.enabled;
      return { ok: true };
    }
    if (action.op === "save-note") {
      if (!action.title || [...action.title].length > 120) return { error: "note_title" };
      if (Buffer.byteLength(action.body) > 65536) return { error: "note_body" };
    }
    const protectedLogin = action.op === "remove" && vault.hasCode(action.id);
    const setup = action.op === "setup" && action.key !== null ? parseSetup(action.key) : null;
    if (typeof setup === "string") return { invalidSetup: setup };
    if (
      action.op === "open-note" ||
      action.op === "delete-note" ||
      (action.op === "save-note" && action.id) ||
      action.op === "reveal" ||
      action.op === "update" ||
      action.op === "export" ||
      action.op === "setup" ||
      action.op === "code" ||
      (action.op === "remove" && protectedLogin)
    ) {
      if (canAuth?.() === false) return { error: "auth_unavailable" };
      const reasons = {
        "open-note": "Open a secure note in Browzer",
        "save-note": "Change a secure note in Browzer",
        "delete-note": "Delete a secure note in Browzer",
        setup: "Change a one-time code in Browzer",
        code: "Show a one-time code in Browzer",
        remove: "Delete a login and its one-time code in Browzer",
        reveal: "Show a saved password in Browzer",
        update: "Change a saved password in Browzer",
        export: "Export all saved passwords from Browzer",
      };
      if (!(await auth(reasons[action.op]).catch(() => false))) return { error: "auth_required" };
    }
    try {
      switch (action.op) {
        case "list-notes":
          return { notes: await vault.notes() };
        case "open-note": {
          const note = await vault.openNote(action.id);
          return note ? { note } : { error: "note_missing" };
        }
        case "save-note": {
          const error = await vault.saveNote(action.title, action.body, action.id);
          return error ? { error } : { ok: true };
        }
        case "delete-note":
          return (await vault.deleteNote(action.id)) ? { ok: true } : { error: "note_missing" };
        case "never-saved":
          return { origins: await vault.neverSaved() };
        case "allow-saving":
          await vault.setNeverSave(action.origin, false);
          return { ok: true };
        case "list": {
          const q = action.q?.toLowerCase() ?? "";
          const entries = (await vault.list())
            .filter(
              ({ origin, username }) =>
                origin.toLowerCase().includes(q) || username.toLowerCase().includes(q),
            )
            .map(({ id, origin, username, modifiedAt }) => {
              const entry = { id, origin, username, modifiedAt };
              return vault.hasCode(id) ? { ...entry, hasCode: true } : entry;
            });
          return { entries };
        }
        case "code":
          return (await vault.code(action.id)) ?? { error: "not_found" };
        case "reveal": {
          const password = await vault.password(action.id);
          return password === undefined ? { error: "not_found" } : { password };
        }
        case "setup":
        case "update":
        case "remove":
          if (!(await vault.list()).some(({ id }) => id === action.id))
            return { error: "not_found" };
          if (action.op === "update") await vault.update(action.id, action.password);
          else if (action.op === "setup") await vault.setCode(action.id, setup);
          else await vault.remove(action.id, protectedLogin);
          return { ok: true };
        case "import": {
          const text = await pickCsv().catch(() => null);
          if (text === null) return { error: "file_error" };
          if (text === undefined) return { cancelled: true };
          let rows: ReturnType<typeof parsePasswordCsv>;
          try {
            rows = parsePasswordCsv(text);
          } catch {
            return { error: "invalid_csv" };
          }
          return await importPasswords(vault, rows);
        }
        case "export": {
          const logins: Login[] = [];
          let omitted = 0;
          const entries = await vault.list(undefined, () => {
            omitted++;
          });
          for (const { id, origin, username } of entries) {
            try {
              const password = await vault.password(id);
              if (password === undefined) return { error: "not_found" };
              logins.push({ origin, username, password });
            } catch (error) {
              if ((error as { code?: unknown } | null)?.code !== "undecryptable") throw error;
              omitted++;
            }
          }
          const saved = await saveCsv(exportPasswordCsv(logins), logins.length).catch(() => null);
          if (saved === null) return { error: "file_error" };
          if (!saved) return { cancelled: true };
          return omitted ? { ok: true, omitted } : { ok: true };
        }
      }
    } catch (error) {
      if (
        error instanceof Error &&
        "stopped" in error &&
        error.stopped === true &&
        "imported" in error &&
        typeof error.imported === "number"
      )
        return { code: "unavailable", stopped: true, imported: error.imported };
      return { error: "unavailable" };
    }
  };
}

export function passwordSmoke(hidden: string | undefined, data: string, provider?: VaultCrypto) {
  if (
    !hidden ||
    hidden !== data ||
    dirname(hidden) !== tmpdir() ||
    !/^browzer-hidden-\w+$/.test(basename(hidden)) ||
    !provider
  )
    return;
  const path = (name?: string) => name && join(hidden, basename(name));
  return {
    provider,
    approved: process.env.BROWZER_PASSWORD_AUTH === "yes",
    input: path(process.env.BROWZER_PASSWORD_IMPORT),
    output: path(process.env.BROWZER_PASSWORD_EXPORT),
  };
}

export async function readPasswordFile(path: string) {
  const limit = 5 * 1024 * 1024;
  const chunks: Buffer[] = [];
  // end is inclusive. Read one extra byte to detect oversized or growing files.
  for await (const chunk of createReadStream(path, { end: limit })) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  if (bytes.length > limit) throw new Error("file_error");
  return bytes.toString("utf8");
}

export async function writePasswordFile(path: string, text: string) {
  const file = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    // Opening an existing file ignores the requested creation mode.
    await file.chmod(0o600);
    await file.truncate();
    await file.writeFile(text);
  } finally {
    await file.close();
  }
}
