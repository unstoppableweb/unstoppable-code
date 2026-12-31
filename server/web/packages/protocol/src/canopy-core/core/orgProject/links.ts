import { z } from 'zod';

import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';

export const CORE_ORG_PROJECT_LINKS_GRANTS = {
  read: 'core.orgProject.links.read',
  write: 'core.orgProject.links.write',
} as const;

export const CORE_ORG_PROJECT_LINKS_MAX_LINKS = 10_000;

const id = z.string().min(1).max(512);

export const CoreOrgProjectRelationshipSchema = z.strictObject({
  projectId: id,
  personalWorkspaceId: id,
});

export const CoreOrgProjectLinksUnknownReasonSchema = z.enum([
  'catalog-unavailable',
  'context-changed',
  'credentials-unavailable',
  'inventory-unavailable',
  'remote-unavailable',
]);

export const CoreOrgProjectLinksListParamsSchema = z.strictObject({
  organizationId: id.optional(),
  includeDismissed: z.boolean().optional(),
});

export const CoreOrgProjectLinksListResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('resolved'),
      links: z
        .array(CoreOrgProjectRelationshipSchema)
        .max(CORE_ORG_PROJECT_LINKS_MAX_LINKS),
    }),
    z.strictObject({
      status: z.literal('unknown'),
      reason: CoreOrgProjectLinksUnknownReasonSchema,
    }),
    z.strictObject({ status: z.literal('ineligible') }),
  ],
);
export type CoreOrgProjectLinksListResult = z.output<
  typeof CoreOrgProjectLinksListResultSchema
>;

export const CoreOrgProjectLinksDecideParamsSchema = z.strictObject({
  projectId: id,
  personalWorkspaceId: id,
  decision: z.enum(['dismiss', 'view']),
});

export const CoreOrgProjectLinksDecideResultSchema = z
  .strictObject({
    ok: z.literal(true),
    organizationId: id,
    projectId: id,
    workspaceId: id.nullable(),
  })
  .nullable();
export type CoreOrgProjectLinksDecideResult = z.output<
  typeof CoreOrgProjectLinksDecideResultSchema
>;

const CoreOrgProjectLinksErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.never().optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

const common = {
  plane: 'core',
  domain: 'orgProject',
  version: 1,
  placement: 'core-only',
  error: CoreOrgProjectLinksErrorSchema,
} as const;

export const CORE_ORG_PROJECT_LINKS_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.orgProject.links.list': defineCanopyQuery({
      ...common,
      idempotency: 'inherent',
      requiredGrants: [CORE_ORG_PROJECT_LINKS_GRANTS.read],
      params: CoreOrgProjectLinksListParamsSchema,
      result: CoreOrgProjectLinksListResultSchema,
    }),
  });

export const CORE_ORG_PROJECT_LINKS_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.orgProject.links.decide': defineCanopyInstruction({
      ...common,
      idempotency: 'inherent',
      requiredGrants: [CORE_ORG_PROJECT_LINKS_GRANTS.write],
      params: CoreOrgProjectLinksDecideParamsSchema,
      result: CoreOrgProjectLinksDecideResultSchema,
    }),
  });
