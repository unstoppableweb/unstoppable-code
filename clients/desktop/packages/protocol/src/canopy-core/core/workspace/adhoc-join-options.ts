import { z } from 'zod';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CoreWorkspaceErrorSchema } from './reads';

const id = z.string().min(1).max(512);
const count = z.number().int().nonnegative();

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
