import { type Login, type Vault, vaultOrigin } from "./vault";

export type PasswordRow = { row: number } & (
  | Login
  | { skipped: "invalid_origin" | "empty_password" }
);

function invalidCsv() {
  return Object.assign(new Error("invalid_csv"), { code: "invalid_csv" });
}

function* records(text: string) {
  let row = 1;
  let fields: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = text.startsWith("\uFEFF") ? 1 : 0; i <= text.length; i++) {
    const char = text[i];
    if (char === '"') {
      const next = text[i + 1];
      if (!quoted) {
        if (field) throw invalidCsv();
        quoted = true;
      } else if (next === '"') {
        field += '"';
        i++;
      } else {
        if (next && !",\r\n".includes(next)) throw invalidCsv();
        quoted = false;
      }
    } else if (quoted && char !== undefined) {
      field += char;
    } else if (char === ",") {
      fields.push(field);
      field = "";
    } else if (char === "\n" || char === "\r" || char === undefined) {
      if (quoted) throw invalidCsv();
      if (char === "\r" && text[i + 1] === "\n") i++;
      if (fields.length || field) yield { row, fields: [...fields, field] };
      row++;
      fields = [];
      field = "";
    } else field += char;
  }
}

export function parsePasswordCsv(text: string): PasswordRow[] {
  const input = records(text);
  const headers = input.next().value?.fields.map((name) => name.trim().toLowerCase()) ?? [];
  function column(...names: string[]) {
    const index = headers.findIndex((name) => names.includes(name));
    if (index < 0) throw Object.assign(new Error("missing_column"), { code: "missing_column" });
    return index;
  }
  const url = column("url", "origin", "login_uri");
  const user = column("username", "login_username");
  const pass = column("password", "login_password");
  const rows: PasswordRow[] = [];
  for (const { row, fields } of input) {
    const origin = vaultOrigin(fields[url] ?? "");
    const password = fields[pass];
    if (!origin) rows.push({ row, skipped: "invalid_origin" });
    else if (!password) rows.push({ row, skipped: "empty_password" });
    else rows.push({ row, origin, username: fields[user] ?? "", password });
  }
  return rows;
}

export async function importPasswords(
  vault: Pick<Vault, "save">,
  rows: readonly PasswordRow[],
): Promise<{ imported: number; duplicates: number; skipped: number }> {
  const counts = { imported: 0, duplicates: 0, skipped: 0 };
  for (const row of rows) {
    try {
      if ("skipped" in row) counts.skipped++;
      else if ((await vault.save(row)).status === "exists") counts.duplicates++;
      else counts.imported++;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "undecryptable") {
        counts.skipped++;
        continue;
      }
      if (code !== "unavailable") throw error;
      throw Object.assign(new Error(code), { code, imported: counts.imported, stopped: true });
    }
  }
  return counts;
}

export function exportPasswordCsv(logins: readonly Login[]) {
  const quote = (text: string) => `"${text.replaceAll('"', '""')}"`;
  const rows = logins.map(({ origin, username, password }) =>
    [new URL(origin).host, origin, username, password].map(quote).join(","),
  );
  return ["name,url,username,password", ...rows].join("\r\n");
}
