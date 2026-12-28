import type { Login, Vault } from "./vault";

export type PasswordRow = { row: number } & (
  | Login
  | { skipped: "invalid_origin" | "empty_password" }
);

export function parsePasswordCsv(_text: string): PasswordRow[] {
  throw new Error("not implemented");
}

export async function importPasswords(
  _vault: Pick<Vault, "save">,
  _rows: readonly PasswordRow[],
): Promise<{ imported: number; duplicates: number; skipped: number }> {
  throw new Error("not implemented");
}
