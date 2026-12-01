import { z } from 'zod';
import { canonicalUuidSchema, organizationRoleWireSchema } from './common';

/** Count caps for org_get's lists; a byte budget in the tool can cut them sooner. */
export const ORGANIZATION_DETAIL_MEMBER_CAP = 200;
export const ORGANIZATION_DETAIL_SUBTEAM_CAP = 100;

export const organizationListInputSchema = z.strictObject({
  cursor: canonicalUuidSchema.nullable().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

const organizationListItemSchema = z.strictObject({
  organizationId: canonicalUuidSchema,
  name: z.string().max(512),
  role: organizationRoleWireSchema,
  personal: z.boolean(),
  lapsed: z.boolean(),
});

export const organizationListOutputSchema = z.strictObject({
  items: z.array(organizationListItemSchema).max(100),
  nextCursor: canonicalUuidSchema.nullable(),
});

export const organizationGetInputSchema = z.strictObject({
  organizationId: canonicalUuidSchema,
});

const organizationMemberSchema = z.strictObject({
  memberId: canonicalUuidSchema,
  name: z.string().max(512),
  email: z.string().max(320),
  role: organizationRoleWireSchema,
});

const organizationSubTeamSchema = z.strictObject({
  id: canonicalUuidSchema,
  name: z.string().max(512),
  memberCount: z.number().int().nonnegative(),
});

export const organizationGetOutputSchema = z.strictObject({
  id: canonicalUuidSchema,
  name: z.string().max(512),
  isPersonal: z.boolean(),
  viewerRole: organizationRoleWireSchema,
  members: z
    .array(organizationMemberSchema)
    .max(ORGANIZATION_DETAIL_MEMBER_CAP),
  membersTruncated: z.boolean(),
  subTeams: z
    .array(organizationSubTeamSchema)
    .max(ORGANIZATION_DETAIL_SUBTEAM_CAP),
  subTeamsTruncated: z.boolean(),
  usageStatsMinRole: organizationRoleWireSchema,
  canViewUsageStats: z.boolean(),
  logoUrl: z.string().max(2048).nullable(),
  githubConnection: z.strictObject({
    connected: z.boolean(),
    accountLogin: z.string().max(512).nullable(),
  }),
  enforcedSync: z.strictObject({
    transcripts: z.boolean().nullable(),
    plans: z.boolean().nullable(),
    metadata: z.boolean().nullable(),
    summaries: z.boolean().nullable(),
  }),
  enforceMemberDataSharing: z.boolean(),
  allowExternalContainerSharing: z.boolean(),
  allowPublicArtifactSharing: z.boolean(),
});

export type OrganizationListInput = z.infer<typeof organizationListInputSchema>;
export type OrganizationListOutput = z.infer<
  typeof organizationListOutputSchema
>;
export type OrganizationGetInput = z.infer<typeof organizationGetInputSchema>;
export type OrganizationGetOutput = z.infer<typeof organizationGetOutputSchema>;
