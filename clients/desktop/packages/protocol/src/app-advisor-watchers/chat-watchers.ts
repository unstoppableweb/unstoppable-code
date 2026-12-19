import { z } from 'zod';
import type { ProjectOwnerContext } from '../preferences';

export const CANONICAL_CHAT_WATCHER_TRIGGERS = [
  'project_task_chat_completion',
  'project_new_chat_started',
  'bot_task_chat_completion',
  'bot_new_chat_started',
] as const;
export type CanonicalChatWatcherTrigger =
  (typeof CANONICAL_CHAT_WATCHER_TRIGGERS)[number];

/**
 * The chat triggers that address a worktree or Cowork chat directly. Where
 * canonical chat watchers are offered they are accepted compatibility
 * aliases, not advertised.
 */
export const LEGACY_CHAT_WATCHER_TRIGGERS = [
  'worktree_chat_completion',
  'standalone_chat_completion',
  'worktree_new_chat_started',
  'standalone_new_chat_started',
] as const;

export function isLegacyChatWatcherTrigger(
  value: unknown,
): value is (typeof LEGACY_CHAT_WATCHER_TRIGGERS)[number] {
  return LEGACY_CHAT_WATCHER_TRIGGERS.some((trigger) => trigger === value);
}

// Opaque public IDs, with no normalization before strict validation.
const idSchema = z.string().min(1).max(512).regex(/\S/);
const metadata = {
  label: z.string().max(160).optional(),
  followUpInstruction: z.string().max(8000).optional(),
  allowDuplicate: z.boolean().optional(),
};
export const projectChatWatcherAddressSchema = z
  .object({
    projectId: idSchema,
    taskId: idSchema,
    chatId: idSchema,
  })
  .strict();
export const projectChatWatcherScopeSchema = z
  .object({
    projectId: idSchema,
    taskId: idSchema.optional(),
  })
  .strict();
export const botChatWatcherAddressSchema = z
  .object({
    botId: idSchema,
    taskId: idSchema,
    chatId: idSchema,
  })
  .strict();
export const botChatWatcherScopeSchema = z
  .object({
    botId: idSchema,
    taskId: idSchema.optional(),
  })
  .strict();

export const projectTaskChatCompletionWatcherSchema = z
  .object({
    ...metadata,
    trigger: z.literal('project_task_chat_completion'),
    target: projectChatWatcherAddressSchema,
    armForNextCompletion: z.boolean().optional(),
  })
  .strict();
export const projectNewChatStartedWatcherSchema = z
  .object({
    ...metadata,
    trigger: z.literal('project_new_chat_started'),
    target: projectChatWatcherScopeSchema,
  })
  .strict();
export const botTaskChatCompletionWatcherSchema = z
  .object({
    ...metadata,
    trigger: z.literal('bot_task_chat_completion'),
    target: botChatWatcherAddressSchema,
    armForNextCompletion: z.boolean().optional(),
  })
  .strict();
export const botNewChatStartedWatcherSchema = z
  .object({
    ...metadata,
    trigger: z.literal('bot_new_chat_started'),
    target: botChatWatcherScopeSchema,
  })
  .strict();
export const canonicalChatWatcherEntrySchema = z.discriminatedUnion('trigger', [
  projectTaskChatCompletionWatcherSchema,
  projectNewChatStartedWatcherSchema,
  botTaskChatCompletionWatcherSchema,
  botNewChatStartedWatcherSchema,
]);
export type CanonicalChatWatcherEntry = z.infer<
  typeof canonicalChatWatcherEntrySchema
>;
export const canonicalChatWatcherEnvelopeSchema = z
  .object({
    watchers: z.array(canonicalChatWatcherEntrySchema).min(1).max(10),
  })
  .strict();

export function isCanonicalChatWatcherTrigger(
  value: unknown,
): value is CanonicalChatWatcherTrigger {
  return CANONICAL_CHAT_WATCHER_TRIGGERS.some((trigger) => trigger === value);
}

export type ProjectChatAddress = {
  projectId: string;
  taskId: string;
  chatId: string;
};

export type BotChatAddress = {
  botId: string;
  taskId: string;
  chatId: string;
};

export type CanonicalChatAddress = ProjectChatAddress | BotChatAddress;

/** Main-only acceptance evidence. Null owner means the ownerless Advisor. */
export type ChatWatcherEvidence = {
  sourceOwner: ProjectOwnerContext | null;
  /**
   * Legacy: an in-memory counter that resets per launch. Never persist it or
   * compare it across awaits; stored values are ignored.
   */
  accountEpoch?: number;
  resourceIncarnation?: string;
};
type CanonicalChatEventBase = {
  eventId: string;
  address: CanonicalChatAddress;
  sourceInputId: string;
  /** Original accepted/terminal ISO time, never a replay time. */
  occurredAt: string;
  observedAt: string;
  evidence: ChatWatcherEvidence;
};
export type CanonicalChatStartedEvent = CanonicalChatEventBase & {
  kind: 'started';
};
export type ChatTerminalDisposition =
  | 'completed'
  | 'interrupted'
  | 'error'
  | 'no_output';
/**
 * Why an input ended without a turn of its own: no provider accepted it
 * (`unaccepted`: a cancelled queued send, a failed setup, admission or
 * dispatch), or another turn superseded the turn an app restart interrupted
 * (`abandoned`).
 */
export type ChatTerminalEndReason = 'unaccepted' | 'abandoned';
export type CanonicalChatTerminalEvent = CanonicalChatEventBase & {
  kind: 'terminal';
  disposition: ChatTerminalDisposition;
  /**
   * Durable acceptance time of `sourceInputId`; binds `next` cursors. Empty
   * when the input was never accepted, which binds no `next` cursor.
   */
  sourceInputAcceptedAt: string;
  /**
   * Set when `sourceInputId` ended without a turn of its own. Such an end
   * satisfies only watchers bound to that input and carries no report.
   */
  endReason?: ChatTerminalEndReason;
  /**
   * Earlier roots, interrupted by app restarts, that this turn carried on.
   * A watcher bound to one of them is satisfied by this terminal.
   */
  resumesInputIds?: readonly string[];
};
export type CanonicalChatEvent =
  | CanonicalChatStartedEvent
  | CanonicalChatTerminalEvent;

export type ChatObservationCursor = {
  mode: 'current' | 'next';
  boundInputId?: string;
  armedAt: string;
};

/**
 * Renderer-facing projection of {@link AppAdvisorWatcher}. The summary omits
 * fields the renderer should not consume (e.g. `dedupeKey`, `updatedAt`,
 * `createdByToolUseId`) and is the payload of both
 * {@link AppAdvisorApi.listWatchers} and {@link AppAdvisorApi.onWatchersChanged}.
 *
 * Renderer code should treat the visible status set as `active | delivery_failed`;
 * the `firing` and `fired` variants of {@link AppAdvisorWatcherStatus} are
 * filtered out by the backend before broadcast.
 *
 * `failureKind` is the only piece of {@link AppAdvisorWatcher}'s backend-only
 * failure state that crosses to the renderer, and it surfaces solely as a
 * status label (see the frontend plan): `delivery` → `Delivery failed`,
 * `source` → `Source unavailable`. The runtime state (`runtimeState`) never
 * crosses this boundary.
 */
export type ChatWatcherAvailability =
  | 'owner_boundary'
  | 'advisor_access_disabled'
  | 'migration_required'
  | 'runtime_unavailable';
