import { z } from 'zod';

export const McpRefRewriteResultSchema = z.strictObject({
  globalDefaults: z.boolean(),
  workspaces: z.number().int().nonnegative(),
  chats: z.number().int().nonnegative(),
  retired: z.enum(['removed', 'changed']).optional(),
});
export type McpRefRewriteResult = z.output<typeof McpRefRewriteResultSchema>;

export const McpServerDeleteResultSchema = z.strictObject({
  deleted: z.literal(true),
});
export type McpServerDeleteResult = z.output<
  typeof McpServerDeleteResultSchema
>;

export type McpRefRewritePhase =
  | 'rewrite'
  | 'delete'
  | 'validation'
  | 'retirementGuard'
  | 'globalDefaults'
  | 'workspaceEnumeration'
  | 'workspaceRead'
  | 'workspaceDefaults'
  | 'normalization'
  | 'manifestCommit'
  | 'scopeEnumeration'
  | 'chatRewrite'
  | 'removalPreflight'
  | 'removalRevalidation'
  | 'retirementRead'
  | 'tokenClear'
  | 'serverUnlink'
  | 'indexUpdate'
  | 'result';

export type McpRefRewriteCode =
  | 'invalidRef'
  | 'retireNotRewritten'
  | 'rewriteIncomplete'
  | 'rewriteFailed'
  | 'retirementFailed'
  | 'removalRefused'
  | 'deleteIncomplete'
  | 'signInNotCleared';
