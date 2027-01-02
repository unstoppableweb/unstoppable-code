import type { LedgerContainer } from '@canopy/protocol/canopy-core';
import { DELEGATION_STORAGE_RECORD_LIMIT } from '@canopy/protocol/delegation/discovery';

export interface LedgerLiveDelegate {
  readonly delegationId: string;
  readonly description: string;
  readonly runGeneration: number;
  readonly rootChatId: string;
  readonly createdAt: string | null;
}

export type LedgerDelegateLivenessSource = (
  container: LedgerContainer,
) => Promise<readonly LedgerLiveDelegate[]>;

let registeredSource: LedgerDelegateLivenessSource | undefined;

export function registerLedgerDelegateSource(
  source: LedgerDelegateLivenessSource | undefined,
): void {
  registeredSource = source;
}

export async function readLedgerContainerLiveDelegates(
  container: LedgerContainer,
): Promise<readonly LedgerLiveDelegate[]> {
  const source = registeredSource;
  if (source === undefined || container.kind === 'global') return [];
  try {
    return await source(container);
  } catch {
    return [];
  }
}

export type LedgerDelegateLineageOwner =
  | { readonly kind: 'chat'; readonly chatId: string }
  | { readonly kind: 'managed_delegation'; readonly delegationId: string };

export interface LedgerDelegateLink {
  readonly delegationId: string;
  readonly rootChatId: string;
  readonly parentDelegationId?: string;
}

export function ledgerDelegateDescendants(
  records: readonly LedgerDelegateLink[],
  owner: LedgerDelegateLineageOwner,
): readonly string[] {
  if (records.length > DELEGATION_STORAGE_RECORD_LIMIT)
    throw new Error('Retained delegation lineage exceeded its storage bound');

  const rootChatId =
    owner.kind === 'chat'
      ? owner.chatId
      : records.find((record) => record.delegationId === owner.delegationId)
          ?.rootChatId;
  if (rootChatId === undefined) return [];
  const rootRecords = records.filter(
    (record) => record.rootChatId === rootChatId,
  );
  const recordIds = new Set(rootRecords.map((record) => record.delegationId));
  const children = new Map<string, string[]>();
  const rootIds: string[] = [];
  for (const record of rootRecords) {
    if (record.parentDelegationId === undefined) {
      rootIds.push(record.delegationId);
      continue;
    }
    if (!recordIds.has(record.parentDelegationId))
      throw new Error('Retained delegation lineage has a missing parent');
    const siblings = children.get(record.parentDelegationId) ?? [];
    siblings.push(record.delegationId);
    children.set(record.parentDelegationId, siblings);
  }

  const allVisited = new Set<string>();
  const queue = [...rootIds];
  let offset = 0;
  while (offset < queue.length) {
    const delegationId = queue[offset];
    offset += 1;
    if (allVisited.has(delegationId))
      throw new Error('Retained delegation lineage contains a cycle');
    allVisited.add(delegationId);
    for (const childId of children.get(delegationId) ?? []) queue.push(childId);
  }
  if (allVisited.size !== rootRecords.length)
    throw new Error('Retained delegation lineage is not rooted');

  if (owner.kind === 'chat') return queue;
  if (!recordIds.has(owner.delegationId)) return [];
  const descendants: string[] = [];
  const visited = new Set<string>([owner.delegationId]);
  const childQueue = [owner.delegationId];
  offset = 0;
  while (offset < childQueue.length) {
    const delegationId = childQueue[offset];
    offset += 1;
    for (const childId of children.get(delegationId) ?? []) {
      if (visited.has(childId))
        throw new Error('Retained delegation lineage contains a cycle');
      visited.add(childId);
      descendants.push(childId);
      childQueue.push(childId);
    }
  }
  return descendants;
}

export type LedgerDelegateLineageSource = (
  container: LedgerContainer,
  owner: LedgerDelegateLineageOwner,
) => Promise<readonly string[]>;

let registeredLineageSource: LedgerDelegateLineageSource | undefined;

export function registerLedgerDelegateLineageSource(
  source: LedgerDelegateLineageSource | undefined,
): void {
  registeredLineageSource = source;
}

export async function readLedgerDelegateLineage(
  container: LedgerContainer,
  owner: LedgerDelegateLineageOwner,
): Promise<readonly string[] | null> {
  const source = registeredLineageSource;
  if (source === undefined) return null;
  try {
    return await source(container, owner);
  } catch {
    return null;
  }
}

export type LedgerNewDelegateSource = (
  container: LedgerContainer,
  owner: LedgerDelegateLineageOwner,
) => Promise<readonly LedgerLiveDelegate[]>;

let registeredNewDelegateSource: LedgerNewDelegateSource | undefined;

export function registerLedgerNewDelegateSource(
  source: LedgerNewDelegateSource | undefined,
): void {
  registeredNewDelegateSource = source;
}

export async function readLedgerNewDelegates(
  container: LedgerContainer,
  owner: LedgerDelegateLineageOwner,
): Promise<readonly LedgerLiveDelegate[]> {
  const source = registeredNewDelegateSource;
  if (source === undefined) return [];
  try {
    return await source(container, owner);
  } catch {
    return [];
  }
}
