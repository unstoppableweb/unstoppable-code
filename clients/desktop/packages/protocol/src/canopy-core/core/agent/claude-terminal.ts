import { z } from 'zod';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyUnkeyedInstructionRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CLAUDE_HOOK_EVENT_NAMES } from '../../worker/agent-claude-worker';
import { inherentOperationErrorSchema } from '../shared';

export const CORE_CLAUDE_TERMINAL_GRANT = 'core.agent.claudeTerminal.host';

const id = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\0]+$/);
const scope = z.strictObject({ projectId: id, worktreeId: id, chatId: id });
const time = z.number().int().nonnegative();
const state = z.strictObject({
  sessionKey: z.uuid(),
  sdkSessionId: id,
  terminalId: id.optional(),
  turnState: z.enum([
    'starting',
    'idle',
    'running',
    'cleaning_up',
    'exited',
    'error',
  ]),
  startedAt: time,
  lastHookAt: time.optional(),
  firstOutputAt: time.optional(),
  lastSyncAt: time.optional(),
  readyForInput: z.boolean().optional(),
});

const event = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('open'), sdkSessionId: id, at: time }),
  z.strictObject({ kind: z.literal('spawn'), terminalId: id, at: time }),
  z.strictObject({ kind: z.literal('firstOutput'), at: time }),
  z.strictObject({
    kind: z.literal('hook'),
    name: z.enum(CLAUDE_HOOK_EVENT_NAMES),
    at: time,
  }),
  z.strictObject({
    kind: z.literal('sync'),
    name: z.enum(CLAUDE_HOOK_EVENT_NAMES),
    at: time,
  }),
  z.strictObject({ kind: z.literal('interrupt'), startedAt: time, at: time }),
  z.strictObject({ kind: z.literal('failed') }),
  z.strictObject({ kind: z.literal('cleanup') }),
  z.strictObject({ kind: z.literal('exit') }),
]);

export const CORE_CLAUDE_TERMINAL_CLEANUP_REASONS = [
  'switch-to-native-send',
  'provider-switch',
  'chat-closed',
  'worktree-deletion',
  'app-shutdown',
  'auto-idle-ttl',
  'settings-change',
  'deferred-tools-reload',
  'manual',
] as const;

export const CORE_CLAUDE_TERMINAL_INTERRUPT_SETTLES_REVISION = 2;

const cleanupDecision = z.enum([
  'release',
  'removeArtifacts',
  'none',
  'dropped',
]);
const interruptDecision = z.enum(['interrupt', 'dropped']);

export type CoreClaudeTerminalCleanupDecision = z.output<
  typeof cleanupDecision
>;
export type CoreClaudeTerminalInterruptDecision = z.output<
  typeof interruptDecision
>;
export type CoreClaudeTerminalCleanupReason =
  (typeof CORE_CLAUDE_TERMINAL_CLEANUP_REASONS)[number];

export type CoreClaudeTerminalEvent = z.output<typeof event>;
export type CoreClaudeTerminalState = z.output<typeof state>;
export type CoreClaudeTerminalScope = z.output<typeof scope>;

const base = {
  plane: 'core',
  domain: 'agent',
  placement: 'core-only',
  version: 1,
  idempotency: 'inherent',
  requiredGrants: [CORE_CLAUDE_TERMINAL_GRANT],
  error: inherentOperationErrorSchema(['core.agent.claudeTerminal.stale']),
} as const;

export const CORE_CLAUDE_TERMINAL_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.agent.claudeTerminal.getState': defineCanopyQuery({
      ...base,
      params: scope.extend({
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({ state: state.nullable() }),
    }),
  },
);

export const CORE_CLAUDE_TERMINAL_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.agent.claudeTerminal.transition': defineCanopyInstruction({
      ...base,
      params: scope.extend({
        sessionKey: z.uuid(),
        sequence: z.number().int().positive(),
        event,
        _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({ state }),
    }),
    'core.agent.claudeTerminal.syncTranscript': defineCanopyInstruction({
      ...base,
      params: scope.extend({
        sessionKey: z.uuid(),
        sequence: z.number().int().positive(),
        requestId: z.uuid(),
        recovery: state
          .omit({ sessionKey: true })
          .extend({
            turnState: z.enum(['starting', 'idle', 'running']),
          })
          .optional(),
        _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({ state }),
    }),
    'core.agent.claudeTerminal.cleanup': defineCanopyInstruction({
      ...base,
      params: scope.extend({
        sessionKey: z.uuid().nullable(),
        reason: z.enum(CORE_CLAUDE_TERMINAL_CLEANUP_REASONS),
        _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({ decision: cleanupDecision }),
    }),
    'core.agent.claudeTerminal.interrupt': defineCanopyInstruction({
      ...base,
      params: scope.extend({
        sessionKey: z.uuid(),
        startedAt: time,
        planImplementationUserMessageId: id.optional(),
        _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({ decision: interruptDecision }),
    }),
  });
