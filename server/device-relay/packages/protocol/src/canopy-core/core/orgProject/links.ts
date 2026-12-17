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

/*
 * `core.orgProject.links.*` (CAN-10302): the device-private links between an
 * organization's catalog projects and the member's Personal checkouts of the
 * same repository, served by the core daemon. The daemon matches its catalog
 * against this device's Personal single-repository workspaces and owns
 * `org-project-links.json`, the member's dismissed links. Device-private:
 * never add these results to a cloud, Portal or telemetry contract.
 */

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

/**
 * Without `organizationId`, the selected context's organization. Dismissed
 * links are left out unless `includeDismissed`: setup keeps a fresh directory
 * for a project the member has a checkout of even after dismissing the notice.
 */
export const CoreOrgProjectLinksListParamsSchema = z.strictObject({
  organizationId: id.optional(),
  includeDismissed: z.boolean().optional(),
});

/**
 * `ineligible`: the organization isn't one of the member's, organization
 * projects are off, or the selected context is Personal.
 */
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

/** `dismiss` answers null; `view` selects the organization and answers its open event. */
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
  /** A link that isn't current is refused without a code. */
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
