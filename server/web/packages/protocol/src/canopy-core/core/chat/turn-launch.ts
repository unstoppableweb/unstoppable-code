import { z } from 'zod';
import { CODEX_SPEEDS } from '../../../automations';
import { THINKING_LEVELS } from '../../../thinking';
import { CanopyRequestMetadataSchema } from '../../common';
import {
  WORKER_AGENT_APPROVAL_MODES,
  WORKER_AGENT_CONTEXT_WINDOW_PRESETS,
  WORKER_AGENT_HARNESSES,
} from '../../worker/agent-turns';
import {
  CanopyErrorPayloadSchema,
  CanopyRetryDirectiveSchema,
  type CanopyErrorPayload,
  type CanopyOperationCode,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../shared-messaging';

/*
 * `core.chat.turn.launch` (CAN-9909 8-C S31b + D2): starts the daemon chat
 * turn that a `core.chat.message.send` admitted, by the single-use receipt
 * the send minted. Only the proven launching desktop peer may call it, and
 * its intent is value-free: no path, credential, env, settings document or
 * free text. The intent names a `worker.filesystem` root id, never a path.
 */

export const CORE_CHAT_TURN_LAUNCH_REVISION = 1 as const;

const Identifier = z.string().min(1).max(512);
const RevisionSchema = z.number().int().nonnegative();
const Generation = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positive = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

/**
 * The chat providers a launch intent may name: every worker harness, plus
 * Ollama, which runs on the Codex harness.
 */
export const CORE_CHAT_TURN_LAUNCH_PROVIDERS = [
  ...WORKER_AGENT_HARNESSES,
  'ollama',
] as const;

/**
 * CAN-9908: the `core.chat.message.send` commandId (and its idempotency key)
 * and the `core.chat.turn.launch` launchRequestId of one composer press.
 * Derived from the chat and message only, so a lost reply, a replay and a
 * restart reuse them; hashed, so they pass the daemon's id charset
 * (`^[a-z0-9][a-z0-9-]*$`) and two chat/message pairs never share one.
 */
export function chatSendCommandId(
  chatId: string,
  messageId: string,
  digest: (input: string) => string,
): string {
  return `chat-send-${digest(JSON.stringify(['chat-send', chatId, messageId]))}`;
}

export function chatTurnLaunchRequestId(
  chatId: string,
  messageId: string,
  digest: (input: string) => string,
): string {
  return `chat-turn-${digest(JSON.stringify(['chat-turn', chatId, messageId]))}`;
}

/**
 * The instruction a voice send's prompt starts with, on both the in-process
 * and the daemon launch, so the two prompts match.
 */
export const CHAT_VOICE_INPUT_SYSTEM_INSTRUCTION =
  "<system_instruction>This message was transcribed from speech; transcription errors may exist. Prioritize the user's intent. Silently fix obvious transcription errors before acting.</system_instruction>";

/** Value-free launch intent: no path, credential, env, settings document or free text. */
export const CoreChatTurnLaunchIntentSchema = z.strictObject({
  /** A `worker.filesystem` root id, never a path. */
  cwdRootId: Identifier,
  model: z.strictObject({
    selectedModelId: z.string().min(1).max(256).nullable(),
    thinkingLevel: z.enum(THINKING_LEVELS).nullable(),
    speed: z.enum(CODEX_SPEEDS).nullable(),
    contextWindow: z
      .union([z.enum(WORKER_AGENT_CONTEXT_WINDOW_PRESETS), positive])
      .nullable(),
  }),
  approval: z.strictObject({
    mode: z.enum(WORKER_AGENT_APPROVAL_MODES),
    policyRevision: count,
  }),
  /*
   * CAN-9908 L2 wire-field parity: the composer settings an ordinary send
   * carries, so the daemon launch honors them instead of fixed defaults.
   * Each is optional: an intent stored before they existed keeps its digest
   * and launches with the earlier defaults. None is a path, credential or
   * free text.
   */
  /** Plan mode and Codex plan proposals, as the composer chose them. */
  mode: z
    .strictObject({
      planMode: z.boolean().nullable(),
      codexProposalMode: z.enum(['optional', 'required']).nullable(),
    })
    .optional(),
  /** The chat's SearchDeferredTools / LoadDeferredTools permission. */
  capabilities: z
    .strictObject({ deferredToolsAllowed: z.boolean().nullable() })
    .optional(),
  /**
   * The provider and execution harness the composer sent for. The daemon
   * launches the chat's own harness and refuses a send naming another.
   */
  harness: z
    .strictObject({
      providerType: z.enum(CORE_CHAT_TURN_LAUNCH_PROVIDERS).nullable(),
      executionHarness: z.enum(WORKER_AGENT_HARNESSES).nullable(),
    })
    .optional(),
  /** 'voice' adds the transcription-tolerance instruction to the prompt. */
  inputMode: z.enum(['typed', 'voice']).optional(),
  /**
   * Whether the send resumes the chat's provider session (it named one). Only
   * the choice crosses, never a session id: the daemon resumes the session
   * its own chat store holds, and a send naming none starts fresh (CAN-9343).
   */
  resume: z.boolean().optional(),
  /**
   * Whether the send names a Codex reconstruction seed. Only the choice
   * crosses; the daemon uses the seed its own chat store holds. Separate from
   * `resume`, so a seed alone never resumes the stored session.
   */
  reseed: z.boolean().optional(),
});

/** The single-use receipt `core.chat.message.send` minted with the prompt. */
export const CoreChatTurnLaunchReceiptSchema = z.strictObject({
  attemptRef: Identifier,
  admissionGeneration: Generation,
});

export const CoreChatTurnLaunchParamsSchema = z.strictObject({
  scope: z.strictObject({ workspaceId: Identifier, worktreeId: Identifier }),
  chatId: Identifier,
  /** The committed user message. */
  messageId: Identifier,
  receipt: CoreChatTurnLaunchReceiptSchema,
  /** Stable per user press; the replay key. */
  launchRequestId: Identifier,
  intent: CoreChatTurnLaunchIntentSchema,
  revision: z.literal(CORE_CHAT_TURN_LAUNCH_REVISION),
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: Identifier }),
});

/**
 * CAN-10760: `daemon` custody runs no organization's work, and never falls
 * back to the computer's own login for it. Shown as is in the chat.
 */
export const ORGANIZATION_WORK_UNSERVED_MESSAGE =
  "This is an organization's work, so it can't run while the background service runs on its own, outside the app. The service can use only this computer's own Claude login.";

// Retrying the same receipt cannot recover a missing send-time owner.
export const UNKNOWN_SEND_OWNER_MESSAGE =
  "Couldn't verify who owned this work when the message was sent. Send the message again.";

/** Closed, value-free reasons (no paths, accounts, env, exception text). */
export const CORE_CHAT_TURN_LAUNCH_REFUSALS = [
  /** Not the proven launching desktop peer. */
  'peer_required',
  /** No matching admitted attempt for this message. */
  'not_admitted',
  /** The attempt was already claimed under another launchRequestId. */
  'receipt_spent',
  /** Same launchRequestId, different intent digest. */
  'intent_changed',
  /** A lower or foreign admissionGeneration. */
  'generation_superseded',
  /** The root is missing, ambiguous, stale or not an ordinary worktree of the scope. */
  'cwd_unbound',
  /** No trusted no-secrets fact (today: always). */
  'secret_guards_unavailable',
  'secrets_present',
  'approval_clients_without_ambient_fact',
  /** D4-cred: no owner-backed source proof. */
  'native_auth',
  /** S4-MP: blocked by the stored organization model policy. */
  'model_policy_blocked',
  /** S4-MP: organization model policy check refused, timed out or uncomposed. */
  'model_policy_unavailable',
  /** The worker refused (`hosted_session_unsupported` and the like). */
  'harness_unavailable',
  'stopped_before_handoff',
] as const;

export type CoreChatTurnLaunchRefusal =
  (typeof CORE_CHAT_TURN_LAUNCH_REFUSALS)[number];

const Binding = {
  attemptRef: Identifier,
  admissionGeneration: Generation,
  turnRunId: Identifier,
  durableRevision: RevisionSchema,
};

/**
 * A refusal is an error, not a `rejected` result, whenever nothing was
 * claimed: `rejected` and `stopped` exist only after a durable claim.
 */
export const CoreChatTurnLaunchResultSchema = z.discriminatedUnion(
  'disposition',
  [
    z.strictObject({ disposition: z.literal('pending'), ...Binding }),
    z.strictObject({
      disposition: z.literal('parked'),
      ...Binding,
      queueEntryId: Identifier,
      blockingTurnId: Identifier,
      queueRevision: RevisionSchema,
    }),
    z.strictObject({
      disposition: z.enum(['stopped', 'rejected']),
      ...Binding,
      reason: z.enum(CORE_CHAT_TURN_LAUNCH_REFUSALS),
    }),
    z.strictObject({
      disposition: z.enum(['accepted', 'accept_failed']),
      ...Binding,
    }),
    z.strictObject({ disposition: z.literal('outcome_unknown'), ...Binding }),
  ],
);

export const CORE_CHAT_TURN_LAUNCH_ERROR_CODES = [
  /** failed_precondition | permission_denied | conflict; retry never. */
  'core.chat.turn.launch.refused',
  /** unavailable; retry never (attempt store full, compaction unproved). */
  'core.chat.turn.launch.saturated',
  'core.chat.scope.storageUnresolved',
] as const satisfies readonly CanopyOperationCode[];

/**
 * The exact, attempt-bound Stop (D4-Stop): the third disjoint arm of
 * `core.chat.turn.cancel`. Only the proven desktop peer may send it.
 */
export const CoreChatTurnCancelAttemptSchema = z.strictObject({
  scope: z.strictObject({ workspaceId: Identifier, worktreeId: Identifier }),
  messageId: Identifier,
  eventNamespace: z.string().min(1).max(256),
  attemptRef: Identifier,
  admissionGeneration: Generation,
  turnRunId: Identifier,
  stopRequestId: Identifier,
});

/** What an attempt-bound Stop did: `core.chat.turn.cancel`'s `attemptStop`. */
export const CORE_CHAT_TURN_ATTEMPT_STOP_OUTCOMES = [
  'stopped',
  'already_settled',
  'not_found',
] as const;

/**
 * Row 34 (CAN-9909 Ruling 09:03 OQ-8): the send precondition. The daemon
 * refuses the send, before any write and inside the send's own transaction,
 * unless the queue's admitted user message ids for the target are exactly
 * these (order-insensitive).
 */
export const CoreChatMessageSendAdmittedSinceSchema = z.strictObject({
  userMessageIds: z.array(Identifier).max(256),
});

/** The refusal code of a send whose `admittedSince` no longer matches. */
export const CORE_CHAT_MESSAGE_ADMITTED_SINCE_CHANGED =
  'core.chat.message.admittedSinceChanged' as const;

const KeyedRetrySchema = z.discriminatedUnion('kind', [
  CanopyRetryDirectiveSchema.options[0],
  CanopyRetryDirectiveSchema.options[2],
  CanopyRetryDirectiveSchema.options[3],
]);

function keyedErrorSchema<
  const Codes extends [CanopyOperationCode, ...CanopyOperationCode[]],
>(codes: Codes): z.ZodType<CanopyErrorPayload> {
  return CanopyErrorPayloadSchema.extend({
    code: z.enum(codes).optional(),
    retry: KeyedRetrySchema,
  });
}

export const CORE_CHAT_TURN_LAUNCH_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.chat.turn.launch': defineCanopyInstruction({
      plane: 'core',
      domain: 'chat',
      version: 2,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: ['core.chat.write'],
      params: CoreChatTurnLaunchParamsSchema,
      result: CoreChatTurnLaunchResultSchema,
      error: keyedErrorSchema([...CORE_CHAT_TURN_LAUNCH_ERROR_CODES]),
    }),
  });

export type CoreChatTurnLaunchIntent = z.output<
  typeof CoreChatTurnLaunchIntentSchema
>;
export type CoreChatTurnLaunchReceipt = z.output<
  typeof CoreChatTurnLaunchReceiptSchema
>;
export type CoreChatTurnLaunchParams = z.output<
  typeof CoreChatTurnLaunchParamsSchema
>;
export type CoreChatTurnLaunchResult = z.output<
  typeof CoreChatTurnLaunchResultSchema
>;
export type CoreChatTurnCancelAttempt = z.output<
  typeof CoreChatTurnCancelAttemptSchema
>;
