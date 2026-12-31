import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyKeyedRetryDirectiveSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import { CoreWorkspacePluginSelectionsSchema } from './guarded-commands';

const WorkspaceIdSchema = z.string().min(1).max(512);

export const CORE_WORKSPACE_TEMPLATE_SHARE_AUDIENCES = [
  'PUBLIC',
  'TEAM',
  'ORGANIZATION',
] as const;

export const CoreWorkspaceTemplateShareSchema = z.strictObject({
  externalId: z.string().min(1),
  sharePath: z.string().min(1),
  pinnedContentHash: z.string().nullable(),
  upToDate: z.boolean(),
  audience: z.enum(CORE_WORKSPACE_TEMPLATE_SHARE_AUDIENCES),
  owner: z.strictObject({ id: z.string(), name: z.string() }).optional(),
  omitted: z.strictObject({
    mcpServers: z.boolean(),
    unresolvedRefs: z.array(z.string()),
  }),
});
export type CoreWorkspaceTemplateShare = z.output<
  typeof CoreWorkspaceTemplateShareSchema
>;

export const CoreWorkspaceTemplateShareGetParamsSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
});

export const CoreWorkspaceTemplateShareGetResultSchema = z.strictObject({
  share: CoreWorkspaceTemplateShareSchema.nullable(),
});

const keyedMeta = CanopyRequestMetadataSchema.extend({
  idempotencyKey: z.string().min(1).max(512),
});

export const CoreWorkspaceTemplateSharePublishParamsSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  draft: z
    .strictObject({
      name: z.string(),
      description: z.string().nullable(),
      color: z.string().nullable(),
      defaultAgentInstructions: z.string().nullable(),
      defaultPluginSelections: CoreWorkspacePluginSelectionsSchema.nullable(),
    })
    .optional(),
  audience: z.enum(CORE_WORKSPACE_TEMPLATE_SHARE_AUDIENCES),
  teamId: z.string().min(1).max(512).optional(),
  organizationId: z.string().min(1).max(512).optional(),
  _meta: keyedMeta,
});

export const CoreWorkspaceTemplateSharePublishResultSchema = z.strictObject({
  share: CoreWorkspaceTemplateShareSchema,
  created: z.boolean(),
});

export const CoreWorkspaceTemplateShareUnpublishParamsSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  _meta: keyedMeta,
});

export const CoreWorkspaceTemplateShareUnpublishResultSchema = z.strictObject({
  revoked: z.boolean(),
});

const QueryErrorSchema = CanopyErrorPayloadSchema.omit({ code: true }).extend({
  retry: CanopyQueryRetryDirectiveSchema,
});
const InstructionErrorSchema = CanopyErrorPayloadSchema.omit({
  code: true,
}).extend({ retry: CanopyKeyedRetryDirectiveSchema });

export const CORE_WORKSPACE_TEMPLATE_SHARE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.workspace.templateShare.get': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.workspace.read'],
      params: CoreWorkspaceTemplateShareGetParamsSchema,
      result: CoreWorkspaceTemplateShareGetResultSchema,
      error: QueryErrorSchema,
    }),
  });

export const CORE_WORKSPACE_TEMPLATE_SHARE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.workspace.templateShare.publish': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspaceTemplateSharePublishParamsSchema,
      result: CoreWorkspaceTemplateSharePublishResultSchema,
      error: InstructionErrorSchema,
    }),
    'core.workspace.templateShare.unpublish': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.workspace.write'],
      params: CoreWorkspaceTemplateShareUnpublishParamsSchema,
      result: CoreWorkspaceTemplateShareUnpublishResultSchema,
      error: InstructionErrorSchema,
    }),
  });
