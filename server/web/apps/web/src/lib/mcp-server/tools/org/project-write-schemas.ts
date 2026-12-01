import { ORG_PROJECT_LIMITS } from '@canopy/protocol/org-projects';
import { z } from 'zod';
import { canonicalUuidSchema, organizationIdSchema } from './common';
import { orgProjectDetailSchema } from './project-schemas';

const projectIdSchema = canonicalUuidSchema;

const projectGrantPrincipalSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('user'), userId: canonicalUuidSchema }),
  z.strictObject({ type: z.literal('team'), teamId: canonicalUuidSchema }),
  z.strictObject({ type: z.literal('organization') }),
]);

const projectGrantSchema = z.strictObject({
  principal: projectGrantPrincipalSchema,
  defaultListed: z.boolean(),
});

export const orgProjectUpdateInputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  projectId: projectIdSchema,
  expectedRevision: z.number().int().min(1),
  name: z.string().optional(),
  description: z.string().nullable().optional(),
  privateMemory: z.boolean().optional(),
});

export const orgProjectAccessSetInputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  projectId: projectIdSchema,
  authorizationVersion: z.number().int().min(1),
  grants: z.array(projectGrantSchema).max(ORG_PROJECT_LIMITS.grantsPerProject),
});

// Delete intentionally remains outside this partial tool. Archive is recovery;
// restore makes a definition available again and is checked against rollout.
export const orgProjectLifecycleSetInputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  projectId: projectIdSchema,
  expectedRevision: z.number().int().min(1),
  action: z.enum(['archive', 'restore']),
});

export const orgProjectWriteOutputSchema = orgProjectDetailSchema;

export type OrgProjectWriteOutput = z.infer<typeof orgProjectWriteOutputSchema>;
export type OrgProjectUpdateInput = z.infer<typeof orgProjectUpdateInputSchema>;
export type OrgProjectAccessSetInput = z.infer<
  typeof orgProjectAccessSetInputSchema
>;
export type OrgProjectLifecycleSetInput = z.infer<
  typeof orgProjectLifecycleSetInputSchema
>;
