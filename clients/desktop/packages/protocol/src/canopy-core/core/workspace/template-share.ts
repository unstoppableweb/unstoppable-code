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

/*
 * A cloud project's template share (CAN-6924): the settings dialog's Share
 * tab reads, publishes and stops sharing the project's setup as a template,
 * as `/api/cloud/workspaces/:workspaceId/template-share` does. Served by the
 * web core only and kept out of the composed registries, so the desktop core
 * answers `capability_unavailable`: a desktop project shares through its own
 * hosted route.
 */

const WorkspaceIdSchema = z.string().min(1).max(512);

export const CORE_WORKSPACE_TEMPLATE_SHARE_AUDIENCES = [
  'PUBLIC',
  'TEAM',
  'ORGANIZATION',
] as const;

export const CoreWorkspaceTemplateShareSchema = z.strictObject({
  externalId: z.string().min(1),
  /** The share page's path, without the origin. */
  sharePath: z.string().min(1),
  /** The hash of the document the link serves. */
  pinnedContentHash: z.string().nullable(),
  /** Whether the project's current setup still hashes to the pin. */
  upToDate: z.boolean(),
  audience: z.enum(CORE_WORKSPACE_TEMPLATE_SHARE_AUDIENCES),
  owner: z.strictObject({ id: z.string(), name: z.string() }).optional(),
  /** What the template leaves out of the project's setup. */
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
  /** Null when the project is not shared, or its link is gone. */
  share: CoreWorkspaceTemplateShareSchema.nullable(),
});

const keyedMeta = CanopyRequestMetadataSchema.extend({
  idempotencyKey: z.string().min(1).max(512),
});

export const CoreWorkspaceTemplateSharePublishParamsSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  /**
   * The settings dialog's unsaved setup, which the template is built from
   * instead of the saved one. Absent publishes the saved setup.
   */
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
  /** False when an existing link was republished in place. */
  created: z.boolean(),
});

export const CoreWorkspaceTemplateShareUnpublishParamsSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  _meta: keyedMeta,
});

export const CoreWorkspaceTemplateShareUnpublishResultSchema = z.strictObject({
  /** False when nothing was shared. */
  revoked: z.boolean(),
});

const QueryErrorSchema = CanopyErrorPayloadSchema.omit({ code: true }).extend({
  retry: CanopyQueryRetryDirectiveSchema,
});
const InstructionErrorSchema = CanopyErrorPayloadSchema.omit({
  code: true,
}).extend({ retry: CanopyKeyedRetryDirectiveSchema });

/** Served by the web core only, so kept out of the composed registries. */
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
