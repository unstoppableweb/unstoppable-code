import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import {
  CloudNotFoundError,
  getOwnedWorkspace,
  type OwnedWorkspace,
} from '@/lib/cloud/cloud-service';
import type { CloudWorkspaceExecutionKind } from '@/lib/cloud/cloud-repository-contracts';
import { prisma } from '@/lib/prisma';
import { MANAGED_HOST } from '@/lib/oauth-server/contract';
import { listOrganizationsForUserIncludingPersonal } from '@/lib/teams/team-service';
import {
  resolveOrganizationTarget,
  type OrganizationTarget,
} from '../../organization-target';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';

const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/u;
const CONTROL_CHARACTERS_PATTERN = /[\u0000-\u001f\u007f-\u009f]/gu;
const DERIVED_CLOUD_ID_NAMESPACE = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
const DERIVED_CLOUD_ID_NAMESPACE_BYTES = Buffer.from(
  DERIVED_CLOUD_ID_NAMESPACE.replace(/-/g, ''),
  'hex',
);
const NETWORK_ERROR_CODES = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
]);

/** A managed project's kind, from how its workspace runs; null when unknown. */
export function cloudProjectKind(
  executionKind: CloudWorkspaceExecutionKind | undefined,
): 'repository' | 'no_repository' | null {
  if (executionKind === 'REPOSITORY') return 'repository';
  return executionKind === 'COWORK' ? 'no_repository' : null;
}

export function isSandboxRelativePath(path: string): boolean {
  if (
    path.length === 0 ||
    path.startsWith('/') ||
    path.includes('\\') ||
    CONTROL_CHARACTER_PATTERN.test(path) ||
    Buffer.byteLength(path, 'utf8') > 1024
  ) {
    return false;
  }

  return path
    .split('/')
    .every(
      (segment) => segment.length > 0 && segment !== '.' && segment !== '..',
    );
}

export function cloudSafeName(
  name: string,
  fallback: string,
  max: number,
): string {
  // `max` counts UTF-16 units, as zod's string bounds do; never split a surrogate pair.
  let sanitized = '';
  for (const character of name.replace(CONTROL_CHARACTERS_PATTERN, '').trim()) {
    if (sanitized.length + character.length > max) break;
    sanitized += character;
  }
  sanitized = sanitized.trim();
  return sanitized.length > 0 ? sanitized : fallback;
}

export function derivedCloudId(
  kind: 'turn' | 'message',
  chatExternalId: string,
  coreId: string,
): string {
  const hash = createHash('sha1')
    .update(DERIVED_CLOUD_ID_NAMESPACE_BYTES)
    .update(`${kind}:${chatExternalId}:${coreId}`, 'utf8')
    .digest();
  hash.writeUInt8((hash.readUInt8(6) & 0x0f) | 0x50, 6);
  hash.writeUInt8((hash.readUInt8(8) & 0x3f) | 0x80, 8);

  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function authorityReadMetadata(observedAt: Date): {
  readonly source: 'live';
  readonly observationKind: 'authority';
  readonly observedAt: string;
  readonly repliedAt: null;
} {
  return {
    source: 'live',
    observationKind: 'authority',
    observedAt: observedAt.toISOString(),
    repliedAt: null,
  } as const;
}

export function resolveCloudOrganization(
  context: ServerAuthorizedToolContext,
  organizationId: string,
  access: 'read' | 'write' = 'read',
): ReturnType<typeof resolveOrganizationTarget> {
  return resolveOrganizationTarget(context, organizationId, {
    access,
    minRole: null,
  });
}

type CloudProjectOwner = {
  id: number;
  externalId: string;
  deletedAt?: Date | null;
};

export async function cloudProjectOrganizationId(
  context: ServerAuthorizedToolContext,
  owner: CloudProjectOwner | null,
): Promise<string | null> {
  const db = context.db ?? prisma;
  const userId = context.user.id;

  if (
    owner !== null &&
    (owner.deletedAt === undefined || owner.deletedAt === null)
  ) {
    const membership = await db.organizationUser.findFirst({
      where: {
        userId,
        organizationId: owner.id,
        organization: { deletedAt: null },
      },
      select: { organization: { select: { externalId: true } } },
    });
    if (
      membership !== null &&
      membership.organization.externalId === owner.externalId
    ) {
      return membership.organization.externalId;
    }
    // Work an organization still owns stays under its policy after the user leaves.
    const organization = await db.organization.findUnique({
      where: { id: owner.id },
      select: { deletedAt: true },
    });
    if (organization !== null && organization.deletedAt === null) return null;
  }

  const personalMembership = await db.organizationUser.findFirst({
    where: {
      userId,
      organization: {
        personalOwnerUserId: userId,
        deletedAt: null,
      },
    },
    select: { organization: { select: { externalId: true } } },
  });
  return personalMembership?.organization.externalId ?? null;
}

function notFound(message: string): { ok: false; error: ToolError } {
  return { ok: false, error: toolError('not_found', message) };
}

/** The cloud projects a selected-projects connection covers, or null when it covers all. */
export function selectedCloudProjectIds(
  context: ServerAuthorizedToolContext,
): ReadonlySet<string> | null {
  const { projects } = context.policy;
  if (projects.mode === 'all') return null;
  return new Set(
    projects.targets
      .filter((target) => target.host === MANAGED_HOST)
      .map((target) => target.projectId),
  );
}

function isCloudProjectSelected(
  context: ServerAuthorizedToolContext,
  projectId: string,
): boolean {
  return selectedCloudProjectIds(context)?.has(projectId) ?? true;
}

export function projectNotSelected(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError(
      'project_not_selected',
      'This connection does not include this project.',
    ),
  };
}

async function resolveCloudProjectWithAccess(
  context: ServerAuthorizedToolContext,
  input: { organizationId: string; projectId: string },
  access: 'read' | 'write',
): Promise<
  | { ok: true; organization: OrganizationTarget; workspace: OwnedWorkspace }
  | { ok: false; error: ToolError }
> {
  const organization = await resolveCloudOrganization(
    context,
    input.organizationId,
    access,
  );
  if (!organization.ok) return organization;

  let workspace: OwnedWorkspace;
  try {
    workspace = await getOwnedWorkspace(context.user.id, input.projectId);
  } catch (error) {
    if (error instanceof CloudNotFoundError) {
      return notFound('This project was not found.');
    }
    throw error;
  }

  const projectOrganizationId = await cloudProjectOrganizationId(
    context,
    workspace.ownerOrganization,
  );
  if (projectOrganizationId !== organization.organization.externalId) {
    return notFound('This project was not found.');
  }
  if (!isCloudProjectSelected(context, workspace.externalId)) {
    return projectNotSelected();
  }

  return { ok: true, organization: organization.organization, workspace };
}

export async function resolveCloudProject(
  context: ServerAuthorizedToolContext,
  input: { organizationId: string; projectId: string },
): ReturnType<typeof resolveCloudProjectWithAccess> {
  return resolveCloudProjectWithAccess(context, input, 'read');
}

export async function resolveCloudProjectForWrite(
  context: ServerAuthorizedToolContext,
  input: { organizationId: string; projectId: string },
): ReturnType<typeof resolveCloudProjectWithAccess> {
  return resolveCloudProjectWithAccess(context, input, 'write');
}

/** `organizationId` when this connection may read in that organization, otherwise null. */
async function readableOrganizationId(
  context: ServerAuthorizedToolContext,
  organizationId: string | null,
): Promise<string | null> {
  if (organizationId === null) return null;
  const organization = await resolveCloudOrganization(context, organizationId);
  return organization.ok ? organizationId : null;
}

/**
 * The organization a call on this project acts in, for a caller that omits
 * one. Null keeps an unknown or unreadable project indistinguishable; the
 * project resolvers still authorize the organization this returns.
 */
export async function derivedCloudProjectOrganizationId(
  context: ServerAuthorizedToolContext,
  projectId: string,
): Promise<string | null> {
  let workspace: OwnedWorkspace;
  try {
    workspace = await getOwnedWorkspace(context.user.id, projectId);
  } catch (error) {
    if (error instanceof CloudNotFoundError) return null;
    throw error;
  }
  return readableOrganizationId(
    context,
    await cloudProjectOrganizationId(context, workspace.ownerOrganization),
  );
}

/** Read access to a project named without its organization. */
export async function resolveCloudProjectById(
  context: ServerAuthorizedToolContext,
  projectId: string,
): ReturnType<typeof resolveCloudProject> {
  const organizationId = await derivedCloudProjectOrganizationId(
    context,
    projectId,
  );
  if (organizationId === null) return notFound('This project was not found.');
  return resolveCloudProject(context, { projectId, organizationId });
}

export async function coveredCloudOrganizations(
  context: ServerAuthorizedToolContext,
): Promise<ReadonlyMap<string, OrganizationTarget>> {
  const candidates = await listOrganizationsForUserIncludingPersonal({
    id: context.user.id,
  });
  const covered = new Map<string, OrganizationTarget>();

  for (const candidate of candidates) {
    if (
      context.policy.organizations.mode === 'selected' &&
      !context.policy.organizations.organizationIds.includes(candidate.id)
    ) {
      continue;
    }

    const resolved = await resolveCloudOrganization(context, candidate.id);
    if (resolved.ok) {
      covered.set(resolved.organization.externalId, resolved.organization);
    }
  }

  return covered;
}

function hasNetworkErrorCode(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    'code' in value &&
    typeof value.code === 'string' &&
    NETWORK_ERROR_CODES.has(value.code)
  );
}

function isNetworkFailure(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current = error;

  while (
    typeof current === 'object' &&
    current !== null &&
    !visited.has(current)
  ) {
    visited.add(current);

    if (
      typeof DOMException !== 'undefined' &&
      current instanceof DOMException &&
      (current.name === 'AbortError' || current.name === 'TimeoutError')
    ) {
      return true;
    }
    if (
      current instanceof TypeError &&
      (current.message === 'fetch failed' ||
        current.message === 'Failed to fetch')
    ) {
      return true;
    }
    if (hasNetworkErrorCode(current)) return true;
    if (!(current instanceof Error) || !('cause' in current)) return false;
    current = current.cause;
  }

  return false;
}

export function mapCloudReadError(
  error: unknown,
  messages: { notFound: string; unavailable: string },
): ToolError {
  if (error instanceof CloudNotFoundError) {
    return toolError('not_found', messages.notFound);
  }
  if (error instanceof CoreApiError || isNetworkFailure(error)) {
    return toolError('unavailable', messages.unavailable);
  }
  throw error;
}
