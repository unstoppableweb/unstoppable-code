import { z } from 'zod';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';

const workspaceId = z.string().min(1).max(512);

export const CoreWorkspacePersonalUpgradeProjectSchema = z.strictObject({
  workspaceId,
  name: z.string(),
  kind: z.enum(['single-repo', 'multi-repo']),
});
export type CoreWorkspacePersonalUpgradeProject = z.output<
  typeof CoreWorkspacePersonalUpgradeProjectSchema
>;

export const CoreWorkspacePersonalUpgradeListParamsSchema = z.strictObject({});
export type CoreWorkspacePersonalUpgradeListParams = z.output<
  typeof CoreWorkspacePersonalUpgradeListParamsSchema
>;

export const CoreWorkspacePersonalUpgradeListResultSchema = z.strictObject({
  projects: z.array(CoreWorkspacePersonalUpgradeProjectSchema),
});
export type CoreWorkspacePersonalUpgradeListResult = z.output<
  typeof CoreWorkspacePersonalUpgradeListResultSchema
>;

export const CoreWorkspacePersonalUpgradeErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(['core.workspace.invalidState']).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const CORE_WORKSPACE_PERSONAL_UPGRADE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.workspace.personalUpgrade.list': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.workspace.read'],
      params: CoreWorkspacePersonalUpgradeListParamsSchema,
      result: CoreWorkspacePersonalUpgradeListResultSchema,
      error: CoreWorkspacePersonalUpgradeErrorSchema,
    }),
  });
