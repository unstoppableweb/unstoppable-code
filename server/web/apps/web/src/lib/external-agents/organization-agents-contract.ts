import { z } from 'zod';
import { isCanonicalUuid } from '@/lib/uuid';

/**
 * Browser DTOs for an organization owner's view of members' outside-agent
 * connections that include the organization, and for removing the
 * organization from one connection. These are not MCP tools. Client-safe.
 */

const canonicalUuid = z.string().refine(isCanonicalUuid);
// Names are stored and capped in characters (code points), not UTF-16 units.
const displayName = z
  .string()
  .min(1)
  .refine((value) => Array.from(value).length <= 120);
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const ORGANIZATION_AGENT_CONNECTIONS_DEFAULT_LIMIT = 50;
export const ORGANIZATION_AGENT_CONNECTIONS_MAX_LIMIT = 100;

export const organizationAgentConnectionsQuerySchema = z.strictObject({
  cursor: canonicalUuid.nullable().optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(ORGANIZATION_AGENT_CONNECTIONS_MAX_LIMIT)
    .optional(),
});

export const organizationAgentConnectionRowSchema = z.strictObject({
  connectionId: canonicalUuid,
  server: z.enum(['account', 'tasks']),
  connectionRevision: revision,
  memberUserId: canonicalUuid,
  memberDisplayName: displayName,
  clientName: displayName,
  verified: z.boolean(),
  status: z.enum(['active', 'paused', 'revoked', 'expired']),
  inclusionMode: z.enum(['all', 'selected']),
  organizationToolAccess: z
    .array(
      z.strictObject({
        name: z.string().regex(/^[a-z][a-z0-9_]{0,45}$/),
        access: z.enum(['read', 'write', 'destructive']),
      }),
    )
    .max(110),
  externalAgentAccess: z.enum(['allowed', 'read_only', 'not_allowed']),
  firstIncludedAt: z.iso.datetime(),
  ownerRemovedAt: z.iso.datetime().nullable(),
});

export const organizationAgentConnectionsResultSchema = z.strictObject({
  organizationId: canonicalUuid,
  items: z
    .array(organizationAgentConnectionRowSchema)
    .max(ORGANIZATION_AGENT_CONNECTIONS_MAX_LIMIT),
  nextCursor: canonicalUuid.nullable(),
});

export const removeOrganizationFromAgentConnectionRequestSchema =
  z.strictObject({ expectedRevision: revision });

export const removeOrganizationFromAgentConnectionResultSchema = z.strictObject(
  {
    organizationId: canonicalUuid,
    connectionId: canonicalUuid,
    connectionRevision: revision,
    ownerRemovedAt: z.iso.datetime(),
  },
);

export type OrganizationAgentConnectionsQuery = z.infer<
  typeof organizationAgentConnectionsQuerySchema
>;
export type OrganizationAgentConnectionRow = z.infer<
  typeof organizationAgentConnectionRowSchema
>;
export type OrganizationAgentConnectionsResult = z.infer<
  typeof organizationAgentConnectionsResultSchema
>;
export type RemoveOrganizationFromAgentConnectionRequest = z.infer<
  typeof removeOrganizationFromAgentConnectionRequestSchema
>;
export type RemoveOrganizationFromAgentConnectionResult = z.infer<
  typeof removeOrganizationFromAgentConnectionResultSchema
>;
