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

/**
 * A personal code project eligible for preview before upgrading a Personal
 * account to a Team (CAN-9912). Carries only portable project metadata — no
 * host paths, checkout URLs, or credentials cross the wire.
 */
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

/**
 * Served by core-daemon only (CAN-9912): lists personal single-repo and
 * multi-repo workspaces eligible for Team upgrade preview from the daemon's
 * W5 workspace index, manifests, worktree lists, and archived container roots.
 */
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
