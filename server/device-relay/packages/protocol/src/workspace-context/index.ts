export const WORKSPACE_CONTEXT_ORGANIZATION_ROLES = [
  'OWNER',
  'ADMIN',
  'MEMBER',
] as const;

export type WorkspaceContextOrganizationRole =
  (typeof WORKSPACE_CONTEXT_ORGANIZATION_ROLES)[number];

export type WorkspaceContext =
  | { readonly kind: 'personal' }
  | {
      readonly kind: 'organization';
      readonly organizationId: string;
    };

export const PERSONAL_WORKSPACE_CONTEXT: WorkspaceContext = {
  kind: 'personal',
};

export interface WorkspaceContextOrganization {
  readonly id: string;
  readonly name: string;
  readonly logoUrl?: string | null;
  readonly role: WorkspaceContextOrganizationRole;
  readonly githubInstallationId?: string | null;
}

export interface WorkspaceContextState {
  readonly context: WorkspaceContext;
  readonly revision: number;
  readonly organizations: readonly WorkspaceContextOrganization[];
}

const PERSONAL_SERIALIZED = 'personal';
const ORGANIZATION_PREFIX = 'org:';
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function normalizeOrganizationId(value: string): string | null {
  const normalized = value.trim().toLowerCase();
  return UUID_PATTERN.test(normalized) ? normalized : null;
}

export function normalizePersonalOrganizationId(value: unknown): string | null {
  return typeof value === 'string' ? normalizeOrganizationId(value) : null;
}

export function serializeWorkspaceContext(context: WorkspaceContext): string {
  return context.kind === 'personal'
    ? PERSONAL_SERIALIZED
    : `${ORGANIZATION_PREFIX}${context.organizationId.toLowerCase()}`;
}

export function parseWorkspaceContext(value: string): WorkspaceContext | null {
  if (value === PERSONAL_SERIALIZED) {
    return PERSONAL_WORKSPACE_CONTEXT;
  }
  if (!value.startsWith(ORGANIZATION_PREFIX)) {
    return null;
  }
  const organizationId = normalizeOrganizationId(
    value.slice(ORGANIZATION_PREFIX.length),
  );
  return organizationId === null
    ? null
    : { kind: 'organization', organizationId };
}

export function isSameWorkspaceContext(
  left: WorkspaceContext,
  right: WorkspaceContext,
): boolean {
  if (left.kind === 'personal' || right.kind === 'personal') {
    return left.kind === right.kind;
  }
  return (
    left.organizationId.toLowerCase() === right.organizationId.toLowerCase()
  );
}

export function selectedContextOrganization(
  context: WorkspaceContext,
  organizations: readonly WorkspaceContextOrganization[],
): WorkspaceContextOrganization | null {
  if (context.kind !== 'organization') return null;
  const id = context.organizationId.toLowerCase();
  return (
    organizations.find(
      (organization) => organization.id.toLowerCase() === id,
    ) ?? null
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isWorkspaceContextOrganizationRole(
  value: unknown,
): value is WorkspaceContextOrganizationRole {
  return (
    typeof value === 'string' &&
    WORKSPACE_CONTEXT_ORGANIZATION_ROLES.some((role) => role === value)
  );
}

export function isWorkspaceContext(value: unknown): value is WorkspaceContext {
  if (!isRecord(value)) {
    return false;
  }
  if (value.kind === 'personal') {
    return true;
  }
  return (
    value.kind === 'organization' &&
    typeof value.organizationId === 'string' &&
    UUID_PATTERN.test(value.organizationId)
  );
}

export function isWorkspaceContextOrganization(
  value: unknown,
): value is WorkspaceContextOrganization {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.name === 'string' &&
    isWorkspaceContextOrganizationRole(value.role)
  );
}

export function isWorkspaceContextState(
  value: unknown,
): value is WorkspaceContextState {
  return (
    isRecord(value) &&
    isWorkspaceContext(value.context) &&
    typeof value.revision === 'number' &&
    Number.isInteger(value.revision) &&
    value.revision >= 0 &&
    Array.isArray(value.organizations) &&
    value.organizations.every(isWorkspaceContextOrganization)
  );
}

export function contextOrganizationId(
  context: WorkspaceContext,
  personalOrganizationId: string | null,
): string | null {
  return context.kind === 'personal'
    ? personalOrganizationId
    : context.organizationId;
}

export function isOwnerInContext(
  ownerContext: WorkspaceContext,
  context: WorkspaceContext,
  personalOrganizationId: string | null,
): boolean {
  if (ownerContext.kind === 'personal') return true;
  if (ownerContext.organizationId === personalOrganizationId)
    return context.kind === 'personal';
  return (
    context.kind === 'organization' &&
    ownerContext.organizationId === context.organizationId
  );
}
