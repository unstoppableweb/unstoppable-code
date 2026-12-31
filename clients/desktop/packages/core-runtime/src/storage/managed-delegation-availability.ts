import type { ManagedDelegationMode } from '@canopy/protocol/delegation/discovery';
import { STORAGE_OWNERSHIP } from './storage-ownership.generated';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from './writer-authority';

export function electronMainOwnsDelegationRecords(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): boolean {
  const decision = evaluateStorageWrite(
    'delegation_records',
    'electron_main',
    rows,
  );
  return decision.allowed || decision.reason === 'unknown_namespace';
}

export function isManagedDelegationAvailable(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): boolean {
  return electronMainOwnsDelegationRecords(rows);
}

export function isManagedDelegationOffered(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): boolean {
  return (
    isManagedDelegationAvailable(rows) ||
    evaluateStorageWrite('delegation_records', 'daemon', rows).allowed
  );
}

export function managedDelegationUnavailableInstruction(
  savedMode: ManagedDelegationMode | undefined,
  productName: string,
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): string | undefined {
  if (savedMode !== 'explicit-only' && savedMode !== 'proactive')
    return undefined;
  if (isManagedDelegationAvailable(rows)) return undefined;
  return `${productName} delegation is unavailable right now, so this chat has no ${productName} tools for starting helper agents. If the user asks you to delegate work, tell them that ${productName} delegation is unavailable right now. This is only about ${productName}'s own delegation: any subagents built into your own tools work as usual.`;
}
