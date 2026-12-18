import type { DatabaseSync } from 'node:sqlite';

const unavailableConnections = new WeakSet<DatabaseSync>();

export function isStoreConnectionUnavailable(db: DatabaseSync): boolean {
  return unavailableConnections.has(db);
}

export function markStoreConnectionUnavailable(db: DatabaseSync): void {
  unavailableConnections.add(db);
}

// An open refusal whose protected handle failed to close. Only the worker reads it.
const ownershipUncertainRefusals = new WeakSet<object>();

export function isOwnershipUncertain(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    ownershipUncertainRefusals.has(error)
  );
}

export function markOwnershipUncertain(refusal: object): void {
  ownershipUncertainRefusals.add(refusal);
}
