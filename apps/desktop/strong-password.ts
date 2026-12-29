export const minimum = 12;
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@";

// Each character has exactly four byte preimages. Reject whole candidates so
// every string satisfying the four classes still has the same probability.
export const character = (byte: number) => alphabet[byte & 63];

export function strongPassword(length: number) {
  if (!Number.isInteger(length) || length < minimum || length > 20) return;
  for (;;) {
    const password = Array.from(crypto.getRandomValues(new Uint8Array(length)), character).join("");
    if ([/[A-Z]/, /[a-z]/, /\d/, /[!@]/].every((rule) => rule.test(password))) return password;
  }
}

export function limit(field: Pick<HTMLInputElement, "maxLength" | "pattern" | "getAttribute">) {
  const rules = field
    .getAttribute("passwordrules")
    ?.match(/(?:^|;)\s*maxlength\s*:\s*(\d+)\s*(?:;|$)/i);
  const pattern = field.pattern.match(/^\^?\.\{(?:\d+,)?(\d+)\}\$?$/);
  return Math.min(
    20,
    field.maxLength < 0 ? 20 : field.maxLength,
    Number(rules?.[1] ?? 20),
    Number(pattern?.[1] ?? 20),
  );
}
