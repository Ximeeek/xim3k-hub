import { sortAiClients } from "./model";
import type { ClientScan } from "./model";

/** Keep mounted cards in place when a background scan updates their state. */
export function reconcileClientScan(
  previous: ClientScan | null,
  next: ClientScan,
): ClientScan {
  const ordered = sortAiClients(next.clients);
  if (!previous) return { ...next, clients: ordered };
  const positions = new Map(
    previous.clients.map((client, index) => [client.id, index]),
  );
  return {
    ...next,
    clients: ordered.sort(
      (a, b) =>
        (positions.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
        (positions.get(b.id) ?? Number.MAX_SAFE_INTEGER),
    ),
  };
}

/** Identity, rather than count, determines whether an export needs refreshing. */
export function connectionScopeKey(ids: string[]): string {
  return [...ids].sort().join(",");
}
