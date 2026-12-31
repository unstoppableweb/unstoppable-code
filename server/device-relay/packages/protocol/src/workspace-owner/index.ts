const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function normalizeUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return UUID_PATTERN.test(normalized) ? normalized : null;
}

export interface PersistedWorkspaceOrganizationOwner {
  readonly type: 'organization';
  readonly organizationId: string;
  readonly projectId: string;
  readonly instanceId: string;
  readonly bindingGeneration: number;
}

export type PersistedWorkspaceOwnerClassification =
  | { readonly kind: 'personal' }
  | {
      readonly kind: 'organization';
      readonly owner: PersistedWorkspaceOrganizationOwner;
    }
  | { readonly kind: 'malformed' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function classifyPersistedWorkspaceOwner(
  value: unknown,
): PersistedWorkspaceOwnerClassification {
  if (value === undefined) return { kind: 'personal' };
  if (!isRecord(value) || value.type !== 'organization')
    return { kind: 'malformed' };
  const organizationId = normalizeUuid(value.organizationId);
  const projectId = normalizeUuid(value.projectId);
  const instanceId = normalizeUuid(value.instanceId);
  const bindingGeneration = value.bindingGeneration;
  if (
    organizationId === null ||
    projectId === null ||
    instanceId === null ||
    typeof bindingGeneration !== 'number' ||
    !Number.isInteger(bindingGeneration) ||
    bindingGeneration < 0
  )
    return { kind: 'malformed' };
  return {
    kind: 'organization',
    owner: {
      type: 'organization',
      organizationId,
      projectId,
      instanceId,
      bindingGeneration,
    },
  };
}
