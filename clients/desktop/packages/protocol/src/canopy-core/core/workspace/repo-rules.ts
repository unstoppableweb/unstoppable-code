import { z } from 'zod';

import {
  CANOPY_NOT_ADMITTED_CODE,
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
  CanopyRetryDirectiveSchema,
} from '../../errors';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';

export const CORE_WORKSPACE_REPO_RULES_GRANTS = {
  read: 'core.workspace.read',
  write: 'core.workspace.write',
} as const;

export const CORE_WORKSPACE_REPO_RULES_ERROR_CODES = [
  'core.workspace.repoRules.localOnly',
  'core.workspace.repoRules.checkoutUnavailable',
  'core.workspace.repoRules.reviewExpired',
  'core.workspace.repoRules.ruleNotInReview',
  'core.workspace.repoRules.selectionInvalid',
  'core.workspace.repoRules.policyChanged',
  'core.workspace.repoRules.checkoutChanged',
  'core.workspace.repoRules.policyTooLarge',
  'core.workspace.repoRules.saveFailed',
  'core.workspace.repoRules.outcomeUnknown',
] as const;

export type CoreWorkspaceRepoRulesErrorCode =
  (typeof CORE_WORKSPACE_REPO_RULES_ERROR_CODES)[number];

// The params mirror the desktop request schemas (`@canopy/protocol/repo-rules`)
// exactly, so a request the IPC projection accepted is never refused here; a
// parity test pins them together.
const workspaceId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9][a-z0-9-]*$/);
export const CoreWorkspaceRepoRulesScanParamsSchema = z.strictObject({
  workspaceId,
  worktreeId: workspaceId.optional(),
});
export const CoreWorkspaceRepoRulesStatusParamsSchema =
  CoreWorkspaceRepoRulesScanParamsSchema.pick({ workspaceId: true });
export const CoreWorkspaceRepoRulesCheckParamsSchema =
  CoreWorkspaceRepoRulesStatusParamsSchema;
export const CoreWorkspaceRepoRulesPreviewParamsSchema = z.strictObject({
  workspaceId,
  scanId: z.string().uuid(),
  ruleId: z.string().max(4096),
});
// A new chat's session read (CAN-9912): the checkout it runs in and, in a
// multi-repository workspace, the member it opened in. Identifiers only; the
// core resolves the paths from its own workspace records.
export const CoreWorkspaceRepoRulesComposeParamsSchema = z.strictObject({
  workspaceId,
  worktreeId: workspaceId,
  selectedRepoId: workspaceId.optional(),
});
// The editor setup hint (CAN-9912): the same workspace and optional checkout
// a scan names.
export const CoreWorkspaceRepoRulesPresenceParamsSchema =
  CoreWorkspaceRepoRulesScanParamsSchema;
export const CoreWorkspaceRepoRulesApplyParamsSchema = z.strictObject({
  workspaceId,
  enabled: z.boolean(),
  scanId: z.string().uuid().optional(),
  disabledRuleIds: z.array(z.string().max(4096)).max(200).optional(),
});

const diagnostic = z.enum([
  'missing',
  'invalid',
  'unsupported-version',
  'unavailable',
]);

// Results bound nothing the desktop service does not bound: a valid scan must
// never fail result validation, which would replace its legacy result.
const proposal = z.strictObject({
  id: z.string(),
  repoId: z.string(),
  path: z.string(),
  kind: z.enum([
    'always',
    'auto',
    'agent-requested',
    'manual',
    'legacy-cursorrules',
  ]),
  description: z.string(),
  globs: z.array(z.string()),
  scope: z.string(),
  hash: z.string(),
  bytes: z.number().int().nonnegative(),
  selected: z.boolean(),
  flags: z.array(
    z.enum([
      'duplicate',
      'unsupported-frontmatter',
      'malformed-frontmatter',
      'missing-file-reference',
      'unsupported-glob',
    ]),
  ),
});

const skipped = z.strictObject({
  repoId: z.string(),
  path: z.string(),
  reason: z.enum([
    'unavailable',
    'unsafe-path',
    'too-large',
    'changed',
    'limit',
    'unsupported-git',
  ]),
});

export const CoreWorkspaceRepoRulesStatusResultSchema = z.strictObject({
  enabled: z.boolean(),
  disabledRuleIds: z.array(z.string()),
  revision: z.number().int().nonnegative(),
  reviewedAt: z.string().optional(),
  diagnostic: diagnostic.optional(),
});

export const CoreWorkspaceRepoRulesApplyResultSchema =
  CoreWorkspaceRepoRulesStatusResultSchema;

export const CoreWorkspaceRepoRulesScanResultSchema = z.strictObject({
  scanId: z.string().uuid(),
  enabled: z.boolean(),
  revision: z.number().int().nonnegative(),
  worktreeId: z.string().optional(),
  proposals: z.array(proposal),
  nestedDirectories: z.record(z.string(), z.array(z.string())),
  skipped: z.array(skipped),
  diagnostic: diagnostic.optional(),
});

// What a session read of the workspace's source checkouts can't use right
// now: each blocked repository once, with the read's skip reason or
// missing-checkout (CAN-6368).
export const CoreWorkspaceRepoRulesCheckResultSchema = z.strictObject({
  blocked: z
    .array(
      z.strictObject({
        repoId: z.string(),
        reason: z.enum([...skipped.shape.reason.options, 'missing-checkout']),
      }),
    )
    .max(32),
});

export const CoreWorkspaceRepoRulesPreviewResultSchema = z.strictObject({
  body: z.string(),
});

// The session prompt block: empty when the policy is disabled, otherwise the
// selected rules rendered within the session read's inline and total budgets.
export const CoreWorkspaceRepoRulesComposeResultSchema = z.strictObject({
  block: z.string(),
});

// Whether the checkouts hold Cursor rule files, from file metadata only: no
// rule is opened and no review is allocated.
export const CoreWorkspaceRepoRulesPresenceResultSchema = z.strictObject({
  cursorRulesPresent: z.boolean(),
});

export const CoreWorkspaceRepoRulesQueryErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CORE_WORKSPACE_REPO_RULES_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

// Apply takes no idempotency key and is never replayed by the runtime. A
// refusal before admission says so in the runtime's code, so a client can
// tell "nothing ran" from a lost answer without reading the message.
export const CoreWorkspaceRepoRulesApplyErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        ...CORE_WORKSPACE_REPO_RULES_ERROR_CODES,
        CANOPY_NOT_ADMITTED_CODE,
      ])
      .optional(),
    retry: z.discriminatedUnion('kind', [
      CanopyRetryDirectiveSchema.options[0],
      CanopyRetryDirectiveSchema.options[3],
    ]),
  });

export type CoreWorkspaceRepoRulesScanParams = z.output<
  typeof CoreWorkspaceRepoRulesScanParamsSchema
>;
export type CoreWorkspaceRepoRulesStatusParams = z.output<
  typeof CoreWorkspaceRepoRulesStatusParamsSchema
>;
export type CoreWorkspaceRepoRulesCheckParams = z.output<
  typeof CoreWorkspaceRepoRulesCheckParamsSchema
>;
export type CoreWorkspaceRepoRulesPreviewParams = z.output<
  typeof CoreWorkspaceRepoRulesPreviewParamsSchema
>;
export type CoreWorkspaceRepoRulesComposeParams = z.output<
  typeof CoreWorkspaceRepoRulesComposeParamsSchema
>;
export type CoreWorkspaceRepoRulesComposeResult = z.output<
  typeof CoreWorkspaceRepoRulesComposeResultSchema
>;
export type CoreWorkspaceRepoRulesPresenceParams = z.output<
  typeof CoreWorkspaceRepoRulesPresenceParamsSchema
>;
export type CoreWorkspaceRepoRulesPresenceResult = z.output<
  typeof CoreWorkspaceRepoRulesPresenceResultSchema
>;
export type CoreWorkspaceRepoRulesApplyParams = z.output<
  typeof CoreWorkspaceRepoRulesApplyParamsSchema
>;

export const CORE_WORKSPACE_REPO_RULES_QUERIES = defineCanopyQueryRegistry(
  'core',
  {
    // Allocates a short-lived review bound to the calling session; repeating
    // the call allocates another review and never changes durable state.
    'core.workspace.repoRules.scan': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_REPO_RULES_GRANTS.read],
      params: CoreWorkspaceRepoRulesScanParamsSchema,
      result: CoreWorkspaceRepoRulesScanResultSchema,
      error: CoreWorkspaceRepoRulesQueryErrorSchema,
    }),
    'core.workspace.repoRules.preview': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_REPO_RULES_GRANTS.read],
      params: CoreWorkspaceRepoRulesPreviewParamsSchema,
      result: CoreWorkspaceRepoRulesPreviewResultSchema,
      error: CoreWorkspaceRepoRulesQueryErrorSchema,
    }),
    'core.workspace.repoRules.status': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_REPO_RULES_GRANTS.read],
      params: CoreWorkspaceRepoRulesStatusParamsSchema,
      result: CoreWorkspaceRepoRulesStatusResultSchema,
      error: CoreWorkspaceRepoRulesQueryErrorSchema,
    }),
    // One bounded session read of the source checkouts, with a session
    // read's caps; it writes nothing and never fails for a missing checkout.
    'core.workspace.repoRules.check': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_REPO_RULES_GRANTS.read],
      params: CoreWorkspaceRepoRulesCheckParamsSchema,
      result: CoreWorkspaceRepoRulesCheckResultSchema,
      error: CoreWorkspaceRepoRulesQueryErrorSchema,
    }),
    // The block a new chat's session starts with (CAN-9912): one bounded
    // session read of the chat's checkout under the saved policy. It writes
    // nothing, opens no review, and reads no checkout while the policy is off.
    'core.workspace.repoRules.compose': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_REPO_RULES_GRANTS.read],
      params: CoreWorkspaceRepoRulesComposeParamsSchema,
      result: CoreWorkspaceRepoRulesComposeResultSchema,
      error: CoreWorkspaceRepoRulesQueryErrorSchema,
    }),
    // Settings' editor setup hint (CAN-9912): lists rule files' metadata in
    // the checkouts a scan would read. It opens no rule, allocates no review
    // and writes nothing.
    'core.workspace.repoRules.presence': defineCanopyQuery({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_WORKSPACE_REPO_RULES_GRANTS.read],
      params: CoreWorkspaceRepoRulesPresenceParamsSchema,
      result: CoreWorkspaceRepoRulesPresenceResultSchema,
      error: CoreWorkspaceRepoRulesQueryErrorSchema,
    }),
  },
);

export const CORE_WORKSPACE_REPO_RULES_INSTRUCTIONS =
  defineCanopyInstructionRegistry('core', {
    // A reviewed apply consumes its review, so a replay fails as an expired
    // review; a disable without a review bumps the revision again.
    'core.workspace.repoRules.apply': defineCanopyInstruction({
      plane: 'core',
      domain: 'workspace',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CORE_WORKSPACE_REPO_RULES_GRANTS.write],
      params: CoreWorkspaceRepoRulesApplyParamsSchema,
      result: CoreWorkspaceRepoRulesApplyResultSchema,
      error: CoreWorkspaceRepoRulesApplyErrorSchema,
    }),
  });
