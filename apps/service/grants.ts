import type { Permission, ServiceEvent } from "@browzer/protocol";
import type { Store, StoredGrant } from "@browzer/storage";

export function grants(store: Store, notify: (e: ServiceEvent) => void) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  function announce(g: StoredGrant, operation: "created" | "revoked" | "expired" | "consumed") {
    notify({ type: "grant", at: Date.now(), agentId: g.agentId, grantId: g.id, operation });
  }
  function watch(g: StoredGrant) {
    const delay = g.expiresAt - Date.now();
    if (delay <= 0) {
      timers.delete(g.id);
      announce(g, "expired");
    } else
      timers.set(
        g.id,
        setTimeout(() => watch(g), Math.min(delay, 2147483647)),
      );
  }
  function revoke(g: StoredGrant, reason: "revoked" | "consumed" = "revoked") {
    clearTimeout(timers.get(g.id));
    timers.delete(g.id);
    store.grants.update({ ...g, expiresAt: 0 });
    announce(g, reason);
  }
  for (const g of store.grants.list()) if (g.expiresAt > Date.now()) watch(g);
  return {
    create(g: StoredGrant) {
      store.grants.create(g);
      announce(g, "created");
      watch(g);
    },
    revoke,
    use(agentId: string, operation: Permission, resource: string) {
      const [g] = store.grants.lookup(agentId, operation, resource);
      if (!g) return false;
      if (!g.reusable) revoke(g, "consumed");
      return true;
    },
    close() {
      for (const timer of timers.values()) clearTimeout(timer);
    },
  };
}
