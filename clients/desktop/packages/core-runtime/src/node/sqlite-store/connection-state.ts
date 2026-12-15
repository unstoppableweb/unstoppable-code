import type { DatabaseSync } from 'node:sqlite';

const unavailableConnections = new WeakSet<DatabaseSync>();

export function isStoreConnectionUnavailable(db: DatabaseSync): boolean {
  return unavailableConnections.has(db);
}

export function markStoreConnectionUnavailable(db: DatabaseSync): void {
  unavailableConnections.add(db);
}
