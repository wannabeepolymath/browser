import type { DatabaseSync } from "node:sqlite";
import type { SafeStorage } from "electron";

export type Login = { origin: string; username: string; password: string };

export type VaultCrypto = Pick<
  SafeStorage,
  "isAsyncEncryptionAvailable" | "encryptStringAsync" | "decryptStringAsync"
>;

export type VaultEntry = Omit<Login, "password"> & {
  id: string;
  createdAt: number;
  modifiedAt: number;
};

export type Vault = {
  save(login: Login): Promise<{ status: "saved" | "exists"; id: string }>;
  list(page?: string): Promise<VaultEntry[]>;
  password(id: string): Promise<string | undefined>;
  update(id: string, password: string): Promise<void>;
  remove(id: string): Promise<void>;
  neverSave(origin: string): Promise<boolean>;
  setNeverSave(origin: string, enabled: boolean): Promise<void>;
};

export function openVault(_db: DatabaseSync, _crypto: VaultCrypto, _now: () => number): Vault {
  throw new Error("not implemented");
}
