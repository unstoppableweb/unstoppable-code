import { z } from 'zod';
import { AGENT_TURN_SOURCES } from '../../../observability';
import { CoreChatMessageSendAgentSendSchema } from '../chat/commands-messaging';

const id = z.string().min(1).max(256);
const inputId = z.string().min(1).max(512);
const timestamp = z.number().finite().nonnegative();
export const CoreTerminalClaudeRetainedInputSchema = z.strictObject({
  revision: z.number().int().nonnegative(),
  attempt: z.strictObject({
    id: inputId,
    provider: z.enum(['claude', 'codex']),
  }),
  nativeAutomation: z.boolean(),
  scheduleId: inputId.optional(),
  pickedUp: z.boolean(),
  remoteInput: z.boolean(),
  turnSource: z.enum(AGENT_TURN_SOURCES),
  agentSend: CoreChatMessageSendAgentSendSchema.optional(),
});
export type CoreTerminalClaudeRetainedInput = z.output<
  typeof CoreTerminalClaudeRetainedInputSchema
>;

export const CoreTerminalClaudeChatInputSchema = z.strictObject({
  status: z.enum(['retained', 'withdrawn', 'unretained']),
  retained: CoreTerminalClaudeRetainedInputSchema.optional(),
  watcherDeliveryId: inputId.optional(),
  sourceInputId: inputId,
  sourceAcceptedAt: timestamp.optional(),
});
export type CoreTerminalClaudeChatInput = z.output<
  typeof CoreTerminalClaudeChatInputSchema
>;

export const CoreTerminalClaudeOpenTurnSchema = z.strictObject({
  userMessageId: inputId,
  startedAt: timestamp,
});
export type CoreTerminalClaudeOpenTurn = z.output<
  typeof CoreTerminalClaudeOpenTurnSchema
>;

export const CoreTerminalClaudeChatFactsSchema = z.strictObject({
  sdkSessionId: id.optional(),
  interfaceMode: z.enum(['canopy', 'claude-code', 'auto']).optional(),
  hookTerminalPrompt: z
    .strictObject({
      messageId: id,
      sessionKey: id,
      handedOver: z.boolean(),
    })
    .optional(),
  chatStartedPending: z.boolean(),
  chatStartedFired: z.boolean(),
  openTurn: CoreTerminalClaudeOpenTurnSchema.optional(),
  input: CoreTerminalClaudeChatInputSchema.optional(),
  roots: z
    .strictObject({
      count: z.number().int().nonnegative(),
      lastId: inputId.optional(),
    })
    .optional(),
});
export type CoreTerminalClaudeChatFacts = z.output<
  typeof CoreTerminalClaudeChatFactsSchema
>;

export const CoreTerminalClaudeChatOutcomeSchema = z.strictObject({
  kind: z.literal('chat'),
  inputId: inputId.optional(),
  includeHookPrompt: z.boolean().optional(),
  includeRoots: z.boolean().optional(),
});

export const CoreTerminalClaudeInputOutcomeSchema = z.strictObject({
  kind: z.literal('input'),
  inputId,
  step: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('confirm'),
      revision: z.number().int().nonnegative().optional(),
    }),
    z.strictObject({
      kind: z.literal('withdraw'),
      revision: z.number().int().nonnegative(),
      reason: z
        .string()
        .max(128)
        .regex(/^agent_send:[a-z_]+$/),
    }),
    z.strictObject({
      kind: z.literal('pickedUp'),
      attemptId: inputId.optional(),
    }),
  ]),
});
export type CoreTerminalClaudeInputOutcome = z.output<
  typeof CoreTerminalClaudeInputOutcomeSchema
>;

export const CoreTerminalClaudeLostReasonSchema = z.enum(['lost', 'stopped']);
export type CoreTerminalClaudeLostReason = z.output<
  typeof CoreTerminalClaudeLostReasonSchema
>;

export const CORE_TERMINAL_CLAUDE_NO_SESSION_KEY = 'unfenced';

export const CORE_TERMINAL_CLAUDE_LOST_UNSUPPORTED_CODE =
  'core.terminal.claude.lostTurnUnsupported';

export const CoreTerminalClaudeLostOutcomeSchema = z.strictObject({
  kind: z.literal('lost'),
  turnStartedBefore: timestamp,
  reason: CoreTerminalClaudeLostReasonSchema,
  userMessageId: inputId.optional(),
});

export const CoreTerminalClaudeLostStatusSchema = z.enum([
  'ended',
  'none',
  'newer',
  'live',
]);
export type CoreTerminalClaudeLostStatus = z.output<
  typeof CoreTerminalClaudeLostStatusSchema
>;

export const CoreTerminalClaudeInputStatusSchema = z.enum([
  'allowed',
  'withdrawn',
  'changed',
]);
export type CoreTerminalClaudeInputStatus = z.output<
  typeof CoreTerminalClaudeInputStatusSchema
>;
