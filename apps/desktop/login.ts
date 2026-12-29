import type { Vault } from "./vault";

export { loginFields, loginOrigin, vaultOrigin } from "./login-fields";

type Tab = { windowId: number; tabId: string };
export type Binding = Tab & { origin: string; generation: number };
const tabKey = ({ windowId, tabId }: Tab) => `${windowId}:${tabId}`;

export function pendingLogins<T>(now: () => number) {
  const pending = new Map<
    string,
    { id: string; origin: string; generation: number; expires: number; value: T }
  >();
  return {
    put(binding: Binding, value: T) {
      const id = crypto.randomUUID();
      const { origin, generation } = binding;
      pending.set(tabKey(binding), { id, origin, generation, expires: now() + 30_000, value });
      return id;
    },
    take(id: string | ((value: T) => boolean), binding: Binding) {
      return this.claim(id, binding)?.value;
    },
    claim(id: string | ((value: T) => boolean), binding: Binding) {
      const key = tabKey(binding);
      const item = pending.get(key);
      if (
        !item ||
        (typeof id === "string" ? item.id !== id : !id(item.value)) ||
        item.origin !== binding.origin ||
        item.generation !== binding.generation
      )
        return;
      pending.delete(key);
      const valid = () => now() < item.expires;
      return valid() ? { value: item.value, valid } : undefined;
    },
    discard(tab: Tab) {
      pending.delete(tabKey(tab));
    },
  };
}

export type LoginOffer = { id: string; origin: string; username: string; op: "save" | "update" };
export type LoginChoice = LoginOffer["op"] | "dismiss" | "never";
export type LoginReply =
  | { ok: true }
  | { error: "not_found" | "auth_required" | "auth_unavailable" | "conflict" | "unavailable" };
export type PendingLogin = {
  username: string;
  password: string;
  account?: { id: string; previous: string };
};
type LoginDeps = {
  vault: Vault;
  pending: ReturnType<typeof pendingLogins<PendingLogin>>;
  canAuth?: () => boolean;
  auth(reason: string): Promise<boolean>;
};

export async function offerLogin(
  { vault, pending }: LoginDeps,
  binding: Binding,
  submitted: unknown,
): Promise<LoginOffer | undefined> {
  if (
    !submitted ||
    typeof submitted !== "object" ||
    !("username" in submitted) ||
    !("password" in submitted)
  )
    return;
  const { username, password } = submitted;
  if (
    typeof username !== "string" ||
    !username ||
    username.length > 256 ||
    typeof password !== "string" ||
    !password ||
    password.length > 1024
  )
    return;
  const { origin } = binding;
  try {
    if (await vault.neverSave(origin)) return;
    const match = (await vault.list(origin)).find((entry) => entry.username === username);
    const value: PendingLogin = { username, password };
    if (match) {
      const previous = await vault.password(match.id);
      if (previous === undefined || previous === password) return;
      value.account = { id: match.id, previous };
    }
    return { id: pending.put(binding, value), origin, username, op: match ? "update" : "save" };
  } catch {
    return;
  }
}

export async function answerLogin(
  { vault, pending, canAuth, auth }: LoginDeps,
  id: string,
  binding: Binding,
  choice: LoginChoice,
): Promise<LoginReply> {
  const item = pending.take(id, binding);
  if (!item) return { error: "not_found" };
  const { username, password, account } = item;
  const { origin } = binding;
  try {
    if (choice === "never") await vault.setNeverSave(origin, true);
    else if (choice === "save" && !account) {
      const saved = await vault.save({ origin, username, password });
      if (saved.status === "exists" && (await vault.password(saved.id)) !== password)
        return { error: "conflict" };
    } else if (choice === "update" && account) {
      if (canAuth?.() === false) return { error: "auth_unavailable" };
      if (!(await auth("Update a saved password in Browzer").catch(() => false)))
        return { error: "auth_required" };
      if ((await vault.password(account.id)) !== account.previous) return { error: "conflict" };
      await vault.update(account.id, password, account.previous);
    } else if (choice !== "dismiss") return { error: "not_found" };
    return { ok: true };
  } catch (error) {
    return {
      error: (error as { code?: unknown } | null)?.code === "conflict" ? "conflict" : "unavailable",
    };
  }
}

export type FillAccounts = Map<string, { id: string; username: string; otp: boolean }>;
type FillDeps = {
  vault: Vault;
  pending: ReturnType<typeof pendingLogins<FillAccounts>>;
};

export async function fillAccounts({ vault, pending }: FillDeps, binding: Binding, otp = false) {
  pending.discard(binding);
  const choices: FillAccounts = new Map();
  for (const { id, username } of await vault.list(binding.origin))
    if (!otp || vault.hasCode(id)) choices.set(crypto.randomUUID(), { id, username, otp });
  if (choices.size) pending.put(binding, choices);
  return Array.from(choices, ([id, { username }]) => ({ id, username, ...(otp && { otp }) }));
}

export async function fillLogin(
  { vault, pending }: FillDeps,
  id: string,
  binding: Binding,
  stillCurrent: () => boolean,
  touchID?: { enabled: boolean; auth: LoginDeps["auth"] },
) {
  const choice = pending.claim((choices) => choices.has(id), binding);
  const account = choice?.value.get(id);
  if (!choice || !account) return { error: "not_found" } as const;
  if (touchID?.enabled) {
    const approved = await touchID.auth("Fill a saved login in Browzer").catch(() => false);
    if (!approved || !choice.valid() || !stillCurrent()) return { error: "stale" } as const;
  }
  try {
    const password = account.otp
      ? (await vault.code(account.id))?.code
      : await vault.password(account.id);
    if (!stillCurrent()) return { error: "stale" } as const;
    if (password === undefined) return { error: "not_found" } as const;
    return account.otp ? { password } : { username: account.username, password };
  } catch {
    return { error: "unavailable" } as const;
  }
}
