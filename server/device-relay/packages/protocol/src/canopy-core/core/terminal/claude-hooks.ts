import { z } from 'zod';
import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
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

/*
 * CAN-9905 (stacked on #15164): a daemon-owned interactive Claude Code
 * terminal session. Electron main keeps the loopback hook listener (CAN-9911)
 * but only forwards: each hook the CLI posts there reaches core-daemon as one
 * `core.terminal.claude.hook`, and core-daemon composes the answer. It checks
 * tool calls against its own approval rules; only a real ask goes back to
 * main, as a card to show. core-daemon also creates the CLI's runtime folder,
 * writes its staged files, and puts the per-launch route token into that
 * CLI's environment, which it asks main for once per launch
 * (`claudeTerminal.launch.credentials` on `worker.agent.hostRequests`). It keeps
 * the token in memory only and never writes or logs it.
 *
 * Only ordinary project worktree chats take this path
 * ({@link isClaudeTerminalDaemonHookScope}). Bot, App Advisor and other
 * app-scope terminals keep Electron main's own hook handling, because their
 * Bot modes, App Advisor tools and Bot memory are main services.
 *
 * Only Electron main's trusted desktop peer may call these operations.
 */

/** Most bytes a forwarded hook payload carries: the listener's body cap. */
export const CORE_TERMINAL_CLAUDE_HOOK_PAYLOAD_MAX_BYTES = 2 * 1024 * 1024;
/** Most bytes of the hook answer the CLI receives. */
export const CORE_TERMINAL_CLAUDE_HOOK_OUTPUT_MAX_BYTES = 256 * 1024;
/** Files a launch stages: settings, MCP config, hook stubs and shims. */
export const CORE_TERMINAL_CLAUDE_SESSION_FILES_MAX = 32;
/** Most characters in one staged file. */
export const CORE_TERMINAL_CLAUDE_SESSION_FILE_MAX_CHARS = 4 * 1024 * 1024;
/** Protected policy paths a session evaluates writes against. */
export const CORE_TERMINAL_CLAUDE_PROTECTED_PATHS_MAX = 1024;

export const CORE_TERMINAL_CLAUDE_HOOK_ERROR_CODES = [
  'core.terminal.claude.unsupportedScope',
  'core.terminal.claude.sessionNotFound',
  'core.terminal.claude.credentialsUnavailable',
] as const;

/**
 * Whether a chat's Claude terminal hooks and launch belong to core-daemon:
 * an ordinary project worktree. Bot, App Advisor, app-scope sentinel and
 * cowork home chats take their policy from Electron main.
 */
export function isClaudeTerminalDaemonHookScope(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): boolean {
  return (
    !INDIRECT_POLICY_PROJECT_IDS.has(scope.projectId) &&
    !isReservedProjectId(scope.projectId) &&
    scope.worktreeId !== COWORK_HOME_WORKTREE_ID
  );
}

/** Sentinel chats whose approval policy and surface main resolves. */
const INDIRECT_POLICY_PROJECT_IDS: ReadonlySet<string> = new Set([
  STANDALONE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  APP_ADVISOR_PROJECT_ID,
]);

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

/** A launch's staged file: a relative path inside the runtime folder. */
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
  /** `private`: 0600. `executable`: 0755 (ignored on Windows). */
  mode: z.enum(['private', 'executable']).optional(),
});
export type CoreTerminalClaudeSessionFile = z.output<
  typeof CoreTerminalClaudeSessionFileSchema
>;

const protectedPaths = z
  .array(hostPath)
  .max(CORE_TERMINAL_CLAUDE_PROTECTED_PATHS_MAX);

/** What the daemon evaluates the session's tool calls with. */
export const CoreTerminalClaudeSessionApprovalSchema = z.strictObject({
  mode: CoreApprovalModeSchema,
  planMode: z.boolean(),
  /** The chat's session rules; deny rules first (see the launch seed). */
  sessionRules: z
    .array(CoreApprovalStoredRuleSchema)
    .max(CORE_TERMINAL_CLAUDE_LAUNCH_MAX_SESSION_RULES),
  /** The terminal's working folder, the workspace root rules resolve in. */
  workspaceRoot: hostPath,
  /**
   * The approval policy files main keeps (rule files, preferences and their
   * recovery copies): a write asks. Data only; the daemon canonicalizes them.
   */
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
  /** Main's id for this launch; the credentials request names it. */
  launchId: id,
  runtimeDir: hostPath,
  files: z
    .array(CoreTerminalClaudeSessionFileSchema)
    .max(CORE_TERMINAL_CLAUDE_SESSION_FILES_MAX),
  approval: CoreTerminalClaudeSessionApprovalSchema,
  /** Advisory hook context main can supply (read-only data requests). */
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
  /** The env names the daemon fills in at spawn; main sends none of them. */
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
  /**
   * The person interrupted the running turn: deny its tool calls and
   * withdraw its open cards until the next prompt.
   */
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

/**
 * Who wrote a submitted prompt (CAN-8335), read by main's listener from its
 * own input record and carried on the forwarded hook. Main keeps the record.
 */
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
  /** The CLI's hook JSON, verbatim. */
  hookPayload: canopyJsonValueSchemaWithin(
    CORE_TERMINAL_CLAUDE_HOOK_PAYLOAD_MAX_BYTES,
  ),
  /** UserPromptSubmit only: who wrote the prompt. */
  origin: CoreTerminalClaudePromptOriginSchema.optional(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});
export type CoreTerminalClaudeHookParams = z.output<
  typeof CoreTerminalClaudeHookParamsSchema
>;

export const CoreTerminalClaudeHookResultSchema = z.strictObject({
  /** The hook's JSON answer, or null for an empty 200. */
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
