import { z } from 'zod';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';

const ID = z.string().min(1).max(512);
const REVISION = z.number().int().min(0);
const RULE_SCOPE = z.enum(['project', 'global']);
const RULE_BEHAVIOR = z.enum(['allow', 'deny']);
const KEYED_META = CanopyRequestMetadataSchema.extend({ idempotencyKey: ID });

/** Grants for the approval policy rules and mode operations. */
export const CORE_APPROVAL_GRANTS = {
  read: 'core.approval.read',
  write: 'core.approval.write',
  respond: 'core.approval.respond',
} as const;

export const CORE_APPROVAL_RULE_ERROR_CODES = [
  'core.approval.invalidTarget',
  'core.approval.unreadableConfiguration',
  'core.approval.persistenceFailed',
  'core.approval.storageOutcomeUnknown',
] as const;
export type CoreApprovalRuleErrorCode =
  (typeof CORE_APPROVAL_RULE_ERROR_CODES)[number];

export const CoreApprovalModeSchema = z.enum(['ask', 'auto', 'full-access']);
export type CoreApprovalMode = z.output<typeof CoreApprovalModeSchema>;

export const CoreApprovalSurfaceSchema = z.enum([
  'worktree',
  'cowork',
  'app-advisor',
]);
export type CoreApprovalSurface = z.output<typeof CoreApprovalSurfaceSchema>;

export const CoreApprovalRuleOriginSchema = z.enum([
  'prompt',
  'settings',
  'canopy-json',
]);

/**
 * A worktree-relative path or glob: never absolute (POSIX root, drive letter,
 * UNC or home-relative) and never escaping upward through a `..` segment.
 */
export const CoreApprovalRelativePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) =>
      !/^(?:[\\/~]|[A-Za-z]:)/.test(value) &&
      !value.split(/[\\/]/).includes('..'),
    { message: 'Expected a worktree-relative path' },
  );

/**
 * An opaque reference to a host-local path. Only the trusted host adapter
 * (`@canopy/core-runtime/node/agent/approvals`) mints or resolves it; portable
 * consumers must treat it as an uninterpreted token.
 */
export const CORE_APPROVAL_HOST_PATH_REF_PREFIX = 'hostpath:v1:';
export const CoreApprovalHostPathRefSchema = z
  .string()
  .max(8192)
  .regex(/^hostpath:v1:[A-Za-z0-9_-]+$/);

/**
 * Portable rule target shape carried by the approval rules operations. Host
 * paths never cross the boundary: a `file-write` or `browser-upload` path is
 * either worktree-relative (`relativePath`) or an opaque host reference
 * (`hostPathRef`) that the trusted host adapter projects to and from the path
 * persisted in workspace `approvals.json`, repo `canopy.json` and global
 * preferences.
 */
export const CoreApprovalStoredRuleTargetSchema = z.union([
  z.strictObject({
    kind: z.literal('command'),
    pattern: z.string().max(16384),
  }),
  z.strictObject({
    kind: z.literal('file-write'),
    relativePath: CoreApprovalRelativePathSchema,
  }),
  z.strictObject({
    kind: z.literal('file-write'),
    hostPathRef: CoreApprovalHostPathRefSchema,
  }),
  z.strictObject({
    kind: z.literal('mcp'),
    server: z.string().max(512),
    tool: z.string().max(512).optional(),
  }),
  z.strictObject({
    kind: z.literal('network'),
    host: z.string().max(512),
  }),
  z.strictObject({
    kind: z.literal('tool'),
    toolName: z.string().max(512),
  }),
  z.strictObject({
    kind: z.literal('browser-upload'),
    origin: z.string().max(2048),
    relativePath: CoreApprovalRelativePathSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('browser-upload'),
    origin: z.string().max(2048),
    hostPathRef: CoreApprovalHostPathRefSchema,
  }),
]);
export type CoreApprovalStoredRuleTarget = z.output<
  typeof CoreApprovalStoredRuleTargetSchema
>;

export const CoreApprovalStoredRuleSchema = z.strictObject({
  id: z.string().max(512),
  behavior: RULE_BEHAVIOR,
  target: CoreApprovalStoredRuleTargetSchema,
  createdAt: z.string().max(128),
  origin: CoreApprovalRuleOriginSchema,
});
export type CoreApprovalStoredRule = z.output<
  typeof CoreApprovalStoredRuleSchema
>;

export const CoreApprovalRuleInputSchema = CoreApprovalStoredRuleSchema.extend({
  id: ID,
});
export type CoreApprovalRuleInput = z.output<
  typeof CoreApprovalRuleInputSchema
>;

export const CoreApprovalRulesListParamsSchema = z.strictObject({
  workspaceId: ID.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreApprovalRulesListParams = z.output<
  typeof CoreApprovalRulesListParamsSchema
>;

export const CoreApprovalRulesListResultSchema = z.strictObject({
  project: z.array(CoreApprovalStoredRuleSchema),
  global: z.array(CoreApprovalStoredRuleSchema),
});
export type CoreApprovalRulesListResult = z.output<
  typeof CoreApprovalRulesListResultSchema
>;

export const CoreApprovalResolvedDefaultParamsSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID.optional(),
  /**
   * Resolved owning workspace id when the caller mapped a sentinel chat target
   * (code-review, plan-explore, or legacy cowork). Ignored when `projectId` is
   * already a non-sentinel workspace id.
   */
  resolvedProjectId: ID.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CoreApprovalResolvedDefaultParams = z.output<
  typeof CoreApprovalResolvedDefaultParamsSchema
>;

export const CoreApprovalResolvedDefaultResultSchema = z.strictObject({
  mode: CoreApprovalModeSchema,
  resolvedProjectId: ID.nullable(),
  surface: CoreApprovalSurfaceSchema.nullable(),
});
export type CoreApprovalResolvedDefaultResult = z.output<
  typeof CoreApprovalResolvedDefaultResultSchema
>;

export const CoreApprovalRuleAddParamsSchema = z.strictObject({
  scope: RULE_SCOPE,
  workspaceId: ID.optional(),
  rule: CoreApprovalRuleInputSchema,
  _meta: KEYED_META,
});
export type CoreApprovalRuleAddParams = z.output<
  typeof CoreApprovalRuleAddParamsSchema
>;

export const CoreApprovalRuleRemoveParamsSchema = z.strictObject({
  scope: RULE_SCOPE,
  workspaceId: ID.optional(),
  ruleId: ID,
  _meta: KEYED_META,
});
export type CoreApprovalRuleRemoveParams = z.output<
  typeof CoreApprovalRuleRemoveParamsSchema
>;

export const CoreApprovalRuleMutationResultSchema = z.strictObject({
  scope: RULE_SCOPE,
  workspaceId: ID.nullable(),
  ruleId: ID,
  policyRevision: REVISION,
});
export type CoreApprovalRuleMutationResult = z.output<
  typeof CoreApprovalRuleMutationResultSchema
>;

export const CoreApprovalModeSetParamsSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  chatId: ID,
  mode: CoreApprovalModeSchema,
  previousMode: CoreApprovalModeSchema.optional(),
  _meta: KEYED_META,
});
export type CoreApprovalModeSetParams = z.output<
  typeof CoreApprovalModeSetParamsSchema
>;

export const CoreApprovalModeSetResultSchema = z.strictObject({
  projectId: ID,
  worktreeId: ID,
  chatId: ID,
  mode: CoreApprovalModeSchema,
  isDowngrade: z.boolean(),
  revokesFullAccess: z.boolean(),
  policyRevision: REVISION,
});
export type CoreApprovalModeSetResult = z.output<
  typeof CoreApprovalModeSetResultSchema
>;

const BASE = {
  plane: 'core',
  domain: 'approval',
  version: 1,
  placement: 'core-only',
} as const;

const INHERENT_ERROR = inherentOperationErrorSchema(
  CORE_APPROVAL_RULE_ERROR_CODES,
);
const KEYED_ERROR = keyedOperationErrorSchema(CORE_APPROVAL_RULE_ERROR_CODES);

/**
 * Approval rule reads and default-mode resolution served by the core daemon to
 * the launching desktop's proven peer (CAN-3166).
 */
export const CORE_APPROVAL_RULES_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.approval.rules.list': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_APPROVAL_GRANTS.read],
      params: CoreApprovalRulesListParamsSchema,
      result: CoreApprovalRulesListResultSchema,
      error: INHERENT_ERROR,
    }),
    'core.approval.defaultMode.resolve': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [CORE_APPROVAL_GRANTS.read],
      params: CoreApprovalResolvedDefaultParamsSchema,
      result: CoreApprovalResolvedDefaultResultSchema,
      error: INHERENT_ERROR,
    }),
  },
);

/**
 * Approval rule mutations and chat approval mode transitions served by the
 * core daemon to the launching desktop's proven peer (CAN-3166).
 */
export const CORE_APPROVAL_RULES_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.approval.rule.add': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      requiredGrants: [CORE_APPROVAL_GRANTS.write],
      params: CoreApprovalRuleAddParamsSchema,
      result: CoreApprovalRuleMutationResultSchema,
      error: KEYED_ERROR,
    }),
    'core.approval.rule.remove': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      requiredGrants: [CORE_APPROVAL_GRANTS.write],
      params: CoreApprovalRuleRemoveParamsSchema,
      result: CoreApprovalRuleMutationResultSchema,
      error: KEYED_ERROR,
    }),
    'core.approval.mode.set': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      requiredGrants: [CORE_APPROVAL_GRANTS.write],
      params: CoreApprovalModeSetParamsSchema,
      result: CoreApprovalModeSetResultSchema,
      error: KEYED_ERROR,
    }),
  });
