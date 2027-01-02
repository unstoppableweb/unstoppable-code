import type { WorkOwner } from '@canopy/protocol/llm-gateway';

export type SkillSuggestionPartitionKey = string;

export interface SkillSuggestionPartition {
  key: SkillSuggestionPartitionKey;
  owner: WorkOwner;
  privateWorkspaceId: string | null;
}

const PRIVATE_SEPARATOR = '/private:';

function ownerKey(owner: WorkOwner): string {
  return owner.kind === 'organization'
    ? `org:${owner.organizationId}`
    : 'personal';
}

export function partitionKeyFor(
  owner: WorkOwner,
  privateWorkspaceId: string | null,
): SkillSuggestionPartitionKey {
  const base = ownerKey(owner);
  return privateWorkspaceId === null
    ? base
    : `${base}${PRIVATE_SEPARATOR}${privateWorkspaceId}`;
}

function parseOwnerKey(key: string): WorkOwner | null {
  if (key === 'personal') return { kind: 'personal' };
  if (key.startsWith('org:') && key.length > 'org:'.length) {
    return { kind: 'organization', organizationId: key.slice('org:'.length) };
  }
  return null;
}

export function parsePartitionKey(
  key: SkillSuggestionPartitionKey,
): SkillSuggestionPartition | null {
  const index = key.indexOf(PRIVATE_SEPARATOR);
  const owner = parseOwnerKey(index === -1 ? key : key.slice(0, index));
  if (!owner) return null;
  if (index === -1) return { key, owner, privateWorkspaceId: null };
  const workspaceId = key.slice(index + PRIVATE_SEPARATOR.length);
  return workspaceId ? { key, owner, privateWorkspaceId: workspaceId } : null;
}

export function isPrivatePartition(key: SkillSuggestionPartitionKey): boolean {
  return key.includes(PRIVATE_SEPARATOR);
}

export function isPrivatePartitionOfWorkspace(
  key: SkillSuggestionPartitionKey,
  workspaceId: string,
): boolean {
  return key.endsWith(`${PRIVATE_SEPARATOR}${workspaceId}`);
}
