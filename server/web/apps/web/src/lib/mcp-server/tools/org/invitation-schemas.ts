import { z } from 'zod';
import {
  canonicalUuidSchema,
  organizationIdSchema,
  organizationRoleWireSchema,
} from './common';

export const ORGANIZATION_INVITATIONS_DEFAULT_LIMIT = 50;
export const ORGANIZATION_INVITATIONS_MAX_LIMIT = 100;

export const organizationInvitationsListInputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  cursor: canonicalUuidSchema.nullable().optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(ORGANIZATION_INVITATIONS_MAX_LIMIT)
    .default(ORGANIZATION_INVITATIONS_DEFAULT_LIMIT),
});

const organizationInvitationItemSchema = z.strictObject({
  externalId: canonicalUuidSchema,
  status: z.enum(['ACTIVE', 'REDEEMED', 'REVOKED', 'DECLINED', 'EXPIRED']),
  organizationId: canonicalUuidSchema.nullable(),
  organizationName: z.string().nullable(),
  organizationTeamName: z.string().nullable(),
  role: organizationRoleWireSchema.nullable(),
  invitedEmail: z.string().nullable(),
  seatPaymentState: z.enum(['READY', 'PROCESSING', 'FAILED']),
  redeemedByName: z.string().nullable(),
  redeemedByEmail: z.string().nullable(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  redeemedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
  declinedAt: z.iso.datetime().nullable(),
});

export const organizationInvitationsListOutputSchema = z.strictObject({
  items: z
    .array(organizationInvitationItemSchema)
    .max(ORGANIZATION_INVITATIONS_MAX_LIMIT),
  nextCursor: canonicalUuidSchema.nullable(),
});

export type OrganizationInvitationsListInput = z.infer<
  typeof organizationInvitationsListInputSchema
>;
export type OrganizationInvitationsListOutput = z.infer<
  typeof organizationInvitationsListOutputSchema
>;
