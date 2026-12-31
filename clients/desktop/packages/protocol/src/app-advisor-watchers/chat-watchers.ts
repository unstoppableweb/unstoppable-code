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

export type ChatWatcherEvidence = {
  sourceOwner: ProjectOwnerContext | null;
  accountEpoch?: number;
  resourceIncarnation?: string;
};
type CanonicalChatEventBase = {
  eventId: string;
  address: CanonicalChatAddress;
  sourceInputId: string;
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
export type ChatTerminalEndReason = 'unaccepted' | 'abandoned';
export type CanonicalChatTerminalEvent = CanonicalChatEventBase & {
  kind: 'terminal';
  disposition: ChatTerminalDisposition;
  sourceInputAcceptedAt: string;
  endReason?: ChatTerminalEndReason;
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

export type ChatWatcherAvailability =
  | 'owner_boundary'
  | 'advisor_access_disabled'
  | 'migration_required'
  | 'runtime_unavailable';
