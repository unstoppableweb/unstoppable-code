import { z } from 'zod';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CoreWorkspaceErrorSchema } from './reads';

const id = z.string().min(1).max(512);
const count = z.number().int().nonnegative();

/**
 * One eligible workspace option for joining with a source workspace in an
 * ad-hoc multi-repo combination (CAN-9912). Wire DTO is path-free: single-repo
 * `repoPath` is projected locally by Electron main from its own workspace
 * state when building the legacy IPC response.
 */
export const CoreWorkspaceAdhocJoinOptionSchema = z.strictObject({
  id,
  name: z.string(),
  color: z.string().optional(),
  isMultiRepo: z.boolean(),
  repoCount: count,
  temporary: z.boolean(),
});
export type CoreWorkspaceAdhocJoinOption = z.output<
  typeof CoreWorkspaceAdhocJoinOptionSchema
>;

export const CoreWorkspaceAdhocJoinOptionsListParamsSchema = z.strictObject({
  sourceWorkspaceId: id,
});
export type CoreWorkspaceAdhocJoinOptionsListParams = z.output<
  typeof CoreWorkspaceAdhocJoinOptionsListParamsSchema
>;

export const CoreWorkspaceAdhocJoinOptionsListResultSchema = z.strictObject({
  options: z.array(CoreWorkspaceAdhocJoinOptionSchema),
});
export type CoreWorkspaceAdhocJoinOptionsListResult = z.output<
  typeof CoreWorkspaceAdhocJoinOptionsListResultSchema
>;

/**
 * Served by core-daemon only (CAN-9912): lists saved workspaces that add at
 * least one repository not already present in `sourceWorkspaceId`.
 */
export const CORE_WORKSPACE_ADHOC_JOIN_OPTIONS_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.workspace.adhocMultiRepoJoinOptions.list': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.workspace.read'],
      params: CoreWorkspaceAdhocJoinOptionsListParamsSchema,
      result: CoreWorkspaceAdhocJoinOptionsListResultSchema,
      error: CoreWorkspaceErrorSchema,
    }),
  });
