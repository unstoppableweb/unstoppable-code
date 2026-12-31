import { z } from 'zod';
import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  isBotProjectId,
  isReservedProjectId,
} from '../../../chat-targets';
import { CanopyUnkeyedInstructionRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { canopyJsonValueSchemaWithin } from '../../errors';
import { CLAUDE_HOOK_EVENT_NAMES } from '../../worker/agent-claude-worker';
import { CORE_CLAUDE_TERMINAL_GRANT } from '../agent/claude-terminal';
import {
  CoreApprovalModeSchema,
  CoreApprovalStoredRuleSchema,
} from '../approval/rules';
import { inherentOperationErrorSchema } from '../shared';
import { CORE_TERMINAL_CLAUDE_LAUNCH_MAX_SESSION_RULES } from './claude-launch';

export const CORE_TERMINAL_CLAUDE_HOOK_PAYLOAD_MAX_BYTES = 2 * 1024 * 1024;
export const CORE_TERMINAL_CLAUDE_HOOK_OUTPUT_MAX_BYTES = 256 * 1024;
export const CORE_TERMINAL_CLAUDE_BOT_MEMORY_MAX_CHARS = 65_536;
export const CORE_TERMINAL_CLAUDE_SESSION_FILES_MAX = 32;
export const CORE_TERMINAL_CLAUDE_SESSION_FILE_MAX_CHARS = 4 * 1024 * 1024;
export const CORE_TERMINAL_CLAUDE_PROTECTED_PATHS_MAX = 1024;

export const CORE_TERMINAL_CLAUDE_HOOK_ERROR_CODES = [
  'core.terminal.claude.unsupportedScope',
  'core.terminal.claude.sessionNotFound',
  'core.terminal.claude.credentialsUnavailable',
] as const;

export function isClaudeTerminalDaemonHookScope(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): boolean {
  return (
    isDirectPolicyScope(scope) ||
    isClaudeTerminalBotScope(scope) ||
    claudeTerminalIndirectPolicyKind(scope) !== undefined
  );
}

export function isClaudeTerminalBotScope(scope: {
  readonly projectId: string;
}): boolean {
  return isBotProjectId(scope.projectId);
}

export const CLAUDE_TERMINAL_BOT_HOME_ROOT_ID = 'bot-home';

function isDirectPolicyScope(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): boolean {
  return (
    isOrdinaryProjectId(scope.projectId) &&
    scope.worktreeId !== COWORK_HOME_WORKTREE_ID
  );
}

function isOrdinaryProjectId(projectId: string): boolean {
  return (
    !SENTINEL_POLICY_PROJECT_IDS.has(projectId) &&
    !isReservedProjectId(projectId)
  );
}

const SENTINEL_POLICY_PROJECT_IDS: ReadonlySet<string> = new Set([
  STANDALONE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  APP_ADVISOR_PROJECT_ID,
]);

export type ClaudeTerminalIndirectPolicyKind =
  | 'standalone'
  | 'code_review'
  | 'cowork_home';

export function claudeTerminalIndirectPolicyKind(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): ClaudeTerminalIndirectPolicyKind | undefined {
  if (scope.worktreeId === COWORK_HOME_WORKTREE_ID)
    return isOrdinaryProjectId(scope.projectId) ? 'cowork_home' : undefined;
  if (scope.projectId === STANDALONE_CHAT_PROJECT_ID) return 'standalone';
  if (scope.projectId === CODE_REVIEW_CHAT_PROJECT_ID) return 'code_review';
  return undefined;
}

export interface ClaudeTerminalIndirectPolicyFacts {
  coworkWorkspaceId(legacyOrWorkspaceId: string): Promise<string | undefined>;
  codeReviewTarget(scopeKey: string): Promise<
    | {
        readonly projectId: string;
        readonly worktreeId: string;
      }
    | undefined
  >;
}

export interface ClaudeTerminalIndirectPolicyBinding {
  readonly kind: ClaudeTerminalIndirectPolicyKind;
  readonly storedScope: {
    readonly projectId: string;
    readonly worktreeId: string;
  };
  readonly policyWorkspaceId: string;
  readonly targetWorktreeId: string;
  readonly bindingRevision: string;
}

export async function resolveIndirectPolicyBinding(
  scope: { readonly projectId: string; readonly worktreeId: string },
  facts: ClaudeTerminalIndirectPolicyFacts,
): Promise<ClaudeTerminalIndirectPolicyBinding | undefined> {
  const kind = claudeTerminalIndirectPolicyKind(scope);
  if (kind === undefined) return undefined;
  let target:
    | { readonly projectId: string; readonly worktreeId: string }
    | undefined;
  try {
    if (kind === 'standalone') {
      const workspaceId = await facts.coworkWorkspaceId(scope.worktreeId);
      target =
        workspaceId === undefined
          ? undefined
          : { projectId: workspaceId, worktreeId: COWORK_HOME_WORKTREE_ID };
    } else if (kind === 'cowork_home') {
      target =
        (await facts.coworkWorkspaceId(scope.projectId)) === scope.projectId
          ? { projectId: scope.projectId, worktreeId: scope.worktreeId }
          : undefined;
    } else {
      target = await facts.codeReviewTarget(scope.worktreeId);
    }
  } catch {
    return undefined;
  }
  if (
    target === undefined ||
    target.projectId.length === 0 ||
    target.worktreeId.length === 0 ||
    !isOrdinaryProjectId(target.projectId)
  )
    return undefined;
  return {
    kind,
    storedScope: { projectId: scope.projectId, worktreeId: scope.worktreeId },
    policyWorkspaceId: target.projectId,
    targetWorktreeId: target.worktreeId,
    bindingRevision: JSON.stringify([
      kind,
      scope.worktreeId,
      target.projectId,
      target.worktreeId,
    ]),
  };
}

const id = z.string().min(1).max(256);
const hostPath = z.string().min(1).max(4096);

export const CoreTerminalClaudeHookScopeSchema = z.strictObject({
  projectId: id,
  worktreeId: id,
  chatId: id,
});
export type CoreTerminalClaudeHookScope = z.output<
  typeof CoreTerminalClaudeHookScopeSchema
>;

export const CoreTerminalClaudeSessionFileSchema = z.strictObject({
  path: z
    .string()
    .min(1)
    .max(512)
    .refine(
      (value) =>
        !value.startsWith('/') &&
        !value.includes('\\') &&
        !value.includes('\0') &&
        value.split('/').every((part) => part !== '' && part !== '..'),
      'A staged file path stays inside the runtime folder.',
    ),
  content: z.string().max(CORE_TERMINAL_CLAUDE_SESSION_FILE_MAX_CHARS),
  mode: z.enum(['private', 'executable']).optional(),
});
export type CoreTerminalClaudeSessionFile = z.output<
  typeof CoreTerminalClaudeSessionFileSchema
>;

const protectedPaths = z
  .array(hostPath)
  .max(CORE_TERMINAL_CLAUDE_PROTECTED_PATHS_MAX);

export const CoreTerminalClaudeSessionApprovalSchema = z.strictObject({
  mode: CoreApprovalModeSchema,
  planMode: z.boolean(),
  sessionRules: z
    .array(CoreApprovalStoredRuleSchema)
    .max(CORE_TERMINAL_CLAUDE_LAUNCH_MAX_SESSION_RULES),
  workspaceRoot: hostPath,
  protectedPaths: z.strictObject({
    fileWrite: protectedPaths,
    writeOnly: protectedPaths,
  }),
});
export type CoreTerminalClaudeSessionApproval = z.output<
  typeof CoreTerminalClaudeSessionApprovalSchema
>;

export const CoreTerminalClaudeSessionOpenParamsSchema = z.strictObject({
  scope: CoreTerminalClaudeHookScopeSchema,
  sessionKey: id,
  launchId: id,
  runtimeDir: hostPath,
  files: z
    .array(CoreTerminalClaudeSessionFileSchema)
    .max(CORE_TERMINAL_CLAUDE_SESSION_FILES_MAX),
  approval: CoreTerminalClaudeSessionApprovalSchema,
  advisories: z.strictObject({
    codeGraph: z.boolean(),
    ledger: z.boolean(),
  }),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CoreTerminalClaudeSessionOpenParams = z.output<
  typeof CoreTerminalClaudeSessionOpenParamsSchema
>;

export const CoreTerminalClaudeSessionOpenResultSchema = z.strictObject({
  injectedEnv: z.array(z.string().min(1).max(256)).max(8),
});
export type CoreTerminalClaudeSessionOpenResult = z.output<
  typeof CoreTerminalClaudeSessionOpenResultSchema
>;

export const CoreTerminalClaudeSessionUpdateParamsSchema = z.strictObject({
  scope: CoreTerminalClaudeHookScopeSchema,
  sessionKey: id,
  approvalMode: CoreApprovalModeSchema.optional(),
  planMode: z.boolean().optional(),
  sessionRules: z
    .array(CoreApprovalStoredRuleSchema)
    .max(CORE_TERMINAL_CLAUDE_LAUNCH_MAX_SESSION_RULES)
    .optional(),
  turnCancelled: z.literal(true).optional(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CoreTerminalClaudeSessionUpdateParams = z.output<
  typeof CoreTerminalClaudeSessionUpdateParamsSchema
>;

export const CoreTerminalClaudeSessionCloseParamsSchema = z.strictObject({
  scope: CoreTerminalClaudeHookScopeSchema,
  sessionKey: id,
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CoreTerminalClaudeSessionCloseParams = z.output<
  typeof CoreTerminalClaudeSessionCloseParamsSchema
>;

export const CoreTerminalClaudeSessionAckSchema = z.strictObject({
  applied: z.boolean(),
});

export const CoreTerminalClaudePromptOriginSchema = z.enum([
  'none',
  'main',
  'local',
  'remote',
]);
export type CoreTerminalClaudePromptOrigin = z.output<
  typeof CoreTerminalClaudePromptOriginSchema
>;

export const CoreTerminalClaudeHookParamsSchema = z.strictObject({
  scope: CoreTerminalClaudeHookScopeSchema,
  sessionKey: id,
  hookEventName: z.enum(CLAUDE_HOOK_EVENT_NAMES),
  hookPayload: canopyJsonValueSchemaWithin(
    CORE_TERMINAL_CLAUDE_HOOK_PAYLOAD_MAX_BYTES,
  ),
  origin: CoreTerminalClaudePromptOriginSchema.optional(),
  botMemoryContext: z
    .string()
    .min(1)
    .max(CORE_TERMINAL_CLAUDE_BOT_MEMORY_MAX_CHARS)
    .optional(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CoreTerminalClaudeHookParams = z.output<
  typeof CoreTerminalClaudeHookParamsSchema
>;

export const CoreTerminalClaudeHookResultSchema = z.strictObject({
  output: canopyJsonValueSchemaWithin(
    CORE_TERMINAL_CLAUDE_HOOK_OUTPUT_MAX_BYTES,
  ).nullable(),
});
export type CoreTerminalClaudeHookResult = z.output<
  typeof CoreTerminalClaudeHookResultSchema
>;

const base = {
  plane: 'core',
  domain: 'terminal',
  placement: 'core-only',
  version: 1,
  idempotency: 'inherent',
  requiredGrants: [CORE_CLAUDE_TERMINAL_GRANT],
  error: inherentOperationErrorSchema(CORE_TERMINAL_CLAUDE_HOOK_ERROR_CODES),
} as const;

export const CORE_TERMINAL_CLAUDE_HOOK_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.terminal.claude.session.open': defineCanopyInstruction({
      ...base,
      params: CoreTerminalClaudeSessionOpenParamsSchema,
      result: CoreTerminalClaudeSessionOpenResultSchema,
    }),
    'core.terminal.claude.session.update': defineCanopyInstruction({
      ...base,
      params: CoreTerminalClaudeSessionUpdateParamsSchema,
      result: CoreTerminalClaudeSessionAckSchema,
    }),
    'core.terminal.claude.session.close': defineCanopyInstruction({
      ...base,
      params: CoreTerminalClaudeSessionCloseParamsSchema,
      result: CoreTerminalClaudeSessionAckSchema,
    }),
    'core.terminal.claude.hook': defineCanopyInstruction({
      ...base,
      params: CoreTerminalClaudeHookParamsSchema,
      result: CoreTerminalClaudeHookResultSchema,
    }),
  });

export const CORE_TERMINAL_CLAUDE_HOOK_OPERATIONS = Object.freeze(
  Object.keys(CORE_TERMINAL_CLAUDE_HOOK_INSTRUCTION_DEFINITIONS),
);
