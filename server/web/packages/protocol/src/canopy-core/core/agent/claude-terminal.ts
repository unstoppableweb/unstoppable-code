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

// Only lifecycle facts cross this boundary. In particular a hook never
// forwards its payload, a transcript path or the integration server token.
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

/** Why a window asked for a terminal to be torn down; mirrors the desktop IPC. */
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

/*
 * Cleanup and interrupt are admissions. The daemon checks a request against
 * the live session record and its owner and answers what the desktop peer,
 * which still hosts the PTY, may do. An admission is spent once: a repeat
 * for the same session or turn is dropped, never replayed.
 *
 * - release: tear down the named session.
 * - removeArtifacts: no session is live; remove the chat's runtime folder.
 * - none: nothing is live and the reason keeps the folder.
 * - dropped: another generation or turn is live, or the request was
 *   admitted already.
 */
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
    // A window's transcript sync is admitted against the live session: the
    // same generation, at or after its last committed observation (a host
    // ahead of it resyncs the sequence), and not cleaning up. The transcript
    // itself stays on the host that runs the terminal; no path or content
    // crosses here. An admission is never queued or replayed.
    'core.agent.claudeTerminal.syncTranscript': defineCanopyInstruction({
      ...base,
      params: scope.extend({
        sessionKey: z.uuid(),
        sequence: z.number().int().positive(),
        requestId: z.uuid(),
        // Only a peer still hosting this generation may restore a lost
        // record. The turn and its PTY are installed in the same admission.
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
        // The generation the desktop peer hosts, or null when it hosts none.
        sessionKey: z.uuid().nullable(),
        reason: z.enum(CORE_CLAUDE_TERMINAL_CLEANUP_REASONS),
        _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({ decision: cleanupDecision }),
    }),
    'core.agent.claudeTerminal.interrupt': defineCanopyInstruction({
      ...base,
      params: scope.extend({
        // The running turn the desktop peer hosts.
        sessionKey: z.uuid(),
        startedAt: time,
        _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({ decision: interruptDecision }),
    }),
  });
