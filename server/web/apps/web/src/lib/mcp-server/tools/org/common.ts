import { z } from 'zod';
import { resolveOrganizationTarget } from '../../organization-target';
import { toolError, type ToolError } from '../../tool-errors';
import { safeDisplayName } from '../../display-name';
import type {
  OrganizationRole,
  ResolvedConfirmationTarget,
  ServerAuthorizedToolContext,
  ServerTargetResolver,
} from '../../types';

const CANONICAL_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Canonical lowercase external UUID (organization, member, project, cursor). */
export const canonicalUuidSchema = z.string().regex(CANONICAL_UUID_PATTERN);

/** An explicit organization target; never inferred from membership order. */
export const organizationIdSchema = canonicalUuidSchema;

export const organizationRoleWireSchema = z.enum(['owner', 'admin', 'member']);
export type OrganizationRoleWire = z.infer<typeof organizationRoleWireSchema>;

const ROLE_WIRE = {
  OWNER: 'owner',
  ADMIN: 'admin',
  MEMBER: 'member',
} as const satisfies Record<OrganizationRole, OrganizationRoleWire>;

export function organizationRoleWire(
  role: OrganizationRole,
): OrganizationRoleWire {
  return ROLE_WIRE[role];
}

export type ResolvedOrganization = Extract<
  Awaited<ReturnType<typeof resolveOrganizationTarget>>,
  { ok: true }
>['organization'];

/**
 * Resolves an organization for a read tool through the live MCP policy:
 * membership, connection selection, role floor, the owner's organization
 * policy. Personal is refused unless allowed.
 */
export async function resolveOrgRead(
  context: ServerAuthorizedToolContext,
  organizationId: string,
  options: {
    minRole: OrganizationRole | null;
    allowPersonal?: boolean;
  },
): Promise<
  | { ok: true; organization: ResolvedOrganization }
  | { ok: false; error: ToolError }
> {
  const resolved = await resolveOrganizationTarget(context, organizationId, {
    access: 'read',
    minRole: options.minRole,
  });
  if (!resolved.ok) return resolved;
  if (resolved.organization.personal && options.allowPersonal !== true) {
    return {
      ok: false,
      error: toolError('not_found', 'This organization was not found.'),
    };
  }
  return resolved;
}

/** A client-chosen replay key: 1–128 printable ASCII characters, no spaces. */
export const idempotencyKeySchema = z.string().regex(/^[\x21-\x7e]{1,128}$/);

/** The confirmation-page resolver every organization-targeted write declares. */
export const ORGANIZATION_TARGET_RESOLVER = {
  argument: 'organizationId',
  resourceKind: 'organization',
  resolution: 'server_authoritative',
} as const satisfies ServerTargetResolver;

/**
 * Resolves an ordinary organization for a write tool through the live MCP
 * policy, including the owner's policy for writes (read only refuses).
 * Personal is never a write target here.
 */
export async function resolveOrgWrite(
  context: ServerAuthorizedToolContext,
  organizationId: string,
  options: {
    minRole: OrganizationRole | null;
  },
): Promise<
  | { ok: true; organization: ResolvedOrganization }
  | { ok: false; error: ToolError }
> {
  const resolved = await resolveOrganizationTarget(context, organizationId, {
    access: 'write',
    minRole: options.minRole,
  });
  if (!resolved.ok) return resolved;
  if (resolved.organization.personal) {
    return {
      ok: false,
      error: toolError('not_found', 'This organization was not found.'),
    };
  }
  return resolved;
}

/** Resolves an ordinary organization for a destructive organization action. */
export async function resolveOrgDestructive(
  context: ServerAuthorizedToolContext,
  organizationId: string,
  options: {
    minRole: OrganizationRole | null;
  },
): Promise<
  | { ok: true; organization: ResolvedOrganization }
  | { ok: false; error: ToolError }
> {
  const resolved = await resolveOrganizationTarget(context, organizationId, {
    access: 'destructive',
    minRole: options.minRole,
  });
  if (!resolved.ok) return resolved;
  if (resolved.organization.personal) {
    return {
      ok: false,
      error: toolError('not_found', 'This organization was not found.'),
    };
  }
  return resolved;
}

/** The confirmation target for a resolved organization. */
export function organizationConfirmationTarget(
  organization: ResolvedOrganization,
): ResolvedConfirmationTarget {
  return {
    resourceKind: 'organization',
    displayName: safeDisplayName(organization.name),
  };
}
