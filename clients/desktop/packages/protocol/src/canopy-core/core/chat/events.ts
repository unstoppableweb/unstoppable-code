import { approvalSafetyDeniedInfoSchema } from '../../approval-safety';
import { z } from 'zod';
import {
  CoreChatBackgroundWorkSchema,
  CoreChatWakeParkedSchema,
} from './agent-tasks';
import {
  CardStateV2Schema,
  CORE_CHAT_EVENTS_AGENT_WORK_REVISION,
  CORE_CHAT_EVENTS_CHAT_SCOPE_REVISION,
  CORE_CHAT_EVENTS_INITIATED_REVISION,
  CORE_CHAT_EVENTS_SANDBOX_REVISION,
  CORE_CHAT_EVENTS_SCHEMA_REVISION,
  CoreChatMessageMeterSchema,
} from './transcript';
import { mcpActivationRecordSchema } from '../../mcp-availability';
import { CoreChatSandboxSchema } from './snapshot';
import { OperationOriginSchema } from '../operation/schemas';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../shared';

const id = z.string().min(1).max(512);
const extension = z.unknown();
const portableBlock = z.discriminatedUnion('type', [
  approvalSafetyDeniedInfoSchema,
  z.strictObject({
    type: z.literal('mcp_activation'),
    record: mcpActivationRecordSchema,
  }),
  z
    .object({
      type: z.literal('image'),
      path: z.never().optional(),
    })
    .catchall(extension),
  z
    .object({
      type: z.literal('file_references'),
      references: z.array(
        z
          .object({
            absolutePath: z.never().optional(),
          })
          .catchall(extension),
      ),
    })
    .catchall(extension),
  z
    .object({
      type: z.literal('compaction_info'),
      transcriptPath: z.never().optional(),
    })
    .catchall(extension),
  z
    .object({
      type: z.literal('revert_info'),
      attachmentPath: z.never().optional(),
    })
    .catchall(extension),
  z
    .object({
      type: z.enum([
        'text',
        'thinking',
        'tool_use',
        'tool_result',
        'turn_timer',
        'hook_info',
        'automation_info',
        'voice_turn',
        'claude_terminal_sync_warning',
        'account_proxy_switch',
        'claude_mods_skipped',
        'rebase_resolution_info',
        'builtin_gh_chat_info',
        'pending_setup_info',
        'approval_resolution_info',
        'codex_agent_call',
        'delegated_agent_call',
      ]),
    })
    .catchall(extension),
]);
const message = z
  .strictObject({
    id,
    role: z.enum(['user', 'assistant', 'system']),
    blocks: z.array(portableBlock),
    timestamp: z.number(),
    meter: CoreChatMessageMeterSchema.optional(),
  })
  .catchall(extension);
const tab = z
  .strictObject({
    id,
    title: z.string(),
    messages: z.array(message),
    createdAt: z.string(),
  })
  .catchall(extension);

export const CORE_CHAT_EVENT_PORTABLE_TAB_FIELDS = [
  'title',
  'customTitle',
  'description',
  'fileViewMode',
  'pinned',
  'planMode',
  'approvalMode',
  'thinkingLevel',
  'thinkingLevelExplicit',
  'model',
  'modelSelectionMode',
  'modelExplicitlyChosen',
  'providerType',
  'executionHarness',
  'executionHarnessExplicitlyChosen',
  'codexFastModeEnabled',
  'modelConfig',
  'interfaceMode',
  'unread',
  'hasOutstandingProposal',
  'latestRevisionNumber',
  'proposalMode',
  'trackedPlanId',
  'trackedPlanReviewStatus',
  'autoArchive',
  'lastAcceptedUserMessageId',
] as const;

export const CORE_CHAT_EVENT_UNREAD_TAB_FIELDS_KEY = 'unreadTabFields';

export const CORE_CHAT_HOST_ONLY_TAB_FIELDS: ReadonlySet<string> = new Set([
  'remoteTurnLatch',
  'remoteTurnPendingBind',
  'guessedSdkSessionId',
]);

export function coreChatEventUnreadTabFields(
  storedTab: object,
): readonly string[] {
  const carried = new Set<string>([
    ...CORE_CHAT_EVENT_PORTABLE_TAB_FIELDS,
    ...CORE_CHAT_EVENT_TAB_IDENTITY_FIELDS,
  ]);
  return Object.entries(storedTab)
    .filter(
      ([key, value]) =>
        !carried.has(key) &&
        !CORE_CHAT_HOST_ONLY_TAB_FIELDS.has(key) &&
        value !== undefined,
    )
    .map(([key]) => key)
    .sort();
}

export function withCoreChatEventUnreadTabFields(
  committed: { readonly changes: readonly unknown[] },
  item: object,
): object {
  const unreadByTabId = new Map<string, readonly string[]>();
  for (const change of committed.changes) {
    if (typeof change !== 'object' || change === null) continue;
    if (Reflect.get(change, 'type') !== 'tab.upserted') continue;
    const tab: unknown = Reflect.get(change, 'tab');
    if (typeof tab !== 'object' || tab === null) continue;
    const tabId: unknown = Reflect.get(tab, 'id');
    if (typeof tabId !== 'string') continue;
    unreadByTabId.set(tabId, coreChatEventUnreadTabFields(tab));
  }
  if (unreadByTabId.size === 0) return item;
  const changes: unknown = Reflect.get(item, 'changes');
  if (!Array.isArray(changes)) return item;
  return {
    ...item,
    changes: changes.map((change: unknown) => {
      if (
        typeof change !== 'object' ||
        change === null ||
        Reflect.get(change, 'type') !== 'tab.upserted'
      )
        return change;
      const changeTab: unknown = Reflect.get(change, 'tab');
      const tabId: unknown =
        typeof changeTab === 'object' && changeTab !== null
          ? Reflect.get(changeTab, 'id')
          : undefined;
      const unread =
        typeof tabId === 'string' ? unreadByTabId.get(tabId) : undefined;
      return unread === undefined
        ? change
        : { ...change, [CORE_CHAT_EVENT_UNREAD_TAB_FIELDS_KEY]: unread };
    }),
  };
}

export const CORE_CHAT_EVENT_TAB_IDENTITY_FIELDS = [
  'id',
  'createdAt',
  'kind',
  'messages',
  'transcript',
  'transcriptLoaded',
  'transcriptWindow',
] as const;
export const CoreChatInitiatedChangeSchema = z
  .strictObject({
    type: z.literal('chat.initiated'),
    chatId: id,
    userMessageId: id,
    origin: OperationOriginSchema,
    presentation: z.enum(['focus', 'open', 'none']),
    acceptedAt: z.iso.datetime({ offset: true }),
  })
  .catchall(extension);
export type CoreChatInitiatedChange = z.output<
  typeof CoreChatInitiatedChangeSchema
>;

export function chatInitiatedIsLive(
  change: Pick<CoreChatInitiatedChange, 'acceptedAt'>,
  attachedAt: string,
): boolean {
  const accepted = Date.parse(change.acceptedAt);
  const attached = Date.parse(attachedAt);
  return (
    Number.isFinite(accepted) &&
    Number.isFinite(attached) &&
    accepted >= attached
  );
}

const chatChange = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('delegation.card_state_updated'),
    chatId: id,
    delegationId: id,
    runGeneration: z.number().int().nonnegative().safe(),
    cardRevision: z.number().int().nonnegative().safe(),
    streamRevision: z.number().int().nonnegative().safe(),
    cardState: CardStateV2Schema,
  }),
  z
    .strictObject({
      type: z.literal('transcript.updated'),
      chatId: id,
      transcript: z.object({}).catchall(extension),
      reset: z.boolean(),
    })
    .catchall(extension),
  z.strictObject({ type: z.literal('tab.upserted'), tab }).catchall(extension),
  z
    .strictObject({ type: z.literal('tab.removed'), tabId: id })
    .catchall(extension),
  z
    .strictObject({
      type: z.literal('tab.metadata_patched'),
      tabId: id,
      patch: z.object({}).catchall(extension),
    })
    .catchall(extension),
  z
    .strictObject({ type: z.literal('tab.order_changed'), tabIds: z.array(id) })
    .catchall(extension),
  z
    .strictObject({
      type: z.literal('tab.active_changed'),
      activeTabId: z.string(),
    })
    .catchall(extension),
  z
    .strictObject({ type: z.literal('message.upserted'), chatId: id, message })
    .catchall(extension),
  z
    .strictObject({
      type: z.literal('message.removed'),
      chatId: id,
      messageId: id,
    })
    .catchall(extension),
  z
    .strictObject({
      type: z.literal('messages.replaced'),
      chatId: id,
      messages: z.array(message),
      removedMessageIds: z.array(id),
    })
    .catchall(extension),
  z
    .strictObject({
      type: z.literal('pending_question.upserted'),
      question: z
        .object({ requestId: id, chatId: id, questions: z.array(extension) })
        .catchall(extension),
    })
    .catchall(extension),
  z
    .strictObject({
      type: z.literal('pending_question.removed'),
      requestId: id,
      chatId: id,
    })
    .catchall(extension),
  z
    .strictObject({
      type: z.literal('runtime.patched'),
      chatId: id,
      runtime: z
        .object({ status: z.string(), queuedMessageIds: z.array(id) })
        .catchall(extension),
    })
    .catchall(extension),
  z
    .strictObject({
      type: z.literal('agent_tasks.replaced'),
      chatId: id,
      tasks: z.array(extension).max(256),
    })
    .catchall(extension),
  z
    .strictObject({
      type: z.literal('agent_work.changed'),
      chatId: id,
      wakeParked: CoreChatWakeParkedSchema.nullable(),
      backgroundWork: CoreChatBackgroundWorkSchema.nullable(),
    })
    .catchall(extension),
  z
    .strictObject({
      type: z.literal('archive.upserted'),
      archive: z
        .object({
          chatId: id,
          title: z.string(),
          turnCount: z.number(),
          archivedAt: z.string(),
          createdAt: z.string(),
          restorable: z.boolean(),
          unread: z.boolean(),
        })
        .catchall(extension),
    })
    .catchall(extension),
  z
    .strictObject({
      type: z.literal('archive.removed'),
      archiveEntryId: id,
      chatId: id,
    })
    .catchall(extension),
  z
    .strictObject({
      type: z.literal('archive.read_state_changed'),
      archiveEntryId: id,
      chatId: id,
      unread: z.boolean(),
    })
    .catchall(extension),
  z
    .strictObject({
      type: z.literal('sandbox.changed'),
      chatId: id,
      sandbox: CoreChatSandboxSchema,
    })
    .catchall(extension),
  CoreChatInitiatedChangeSchema,
]);

export const CoreChatEventsParamsSchema = z.strictObject({
  scope: z.union([
    z.literal('all'),
    z.strictObject({
      projectId: id,
      worktreeId: id,
      chatId: id.optional(),
    }),
  ]),
  cursor: CanopyStreamCursorSchema.nullable().optional(),
  revision: z
    .union([
      z.literal(CORE_CHAT_EVENTS_SCHEMA_REVISION),
      z.literal(CORE_CHAT_EVENTS_SANDBOX_REVISION),
      z.literal(CORE_CHAT_EVENTS_INITIATED_REVISION),
      z.literal(CORE_CHAT_EVENTS_AGENT_WORK_REVISION),
      z.literal(CORE_CHAT_EVENTS_CHAT_SCOPE_REVISION),
    ])
    .optional(),
});

export const CoreChatEventsOpenResultSchema = z.strictObject({
  subscriptionId: id,
  acceptedCursor: CanopyStreamCursorSchema.nullable(),
});

export const CoreChatEventsItemSchema = z.strictObject({
  schemaVersion: z.literal(1),
  eventId: id,
  occurredAt: z.iso.datetime({ offset: true }),
  projectId: id,
  worktreeId: id,
  baseRevision: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  changes: z.array(chatChange).min(1),
});
export type CoreChatEventsItem = z.output<typeof CoreChatEventsItemSchema>;

export const CoreChatEventsErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z
    .enum([
      'core.chat.invalidState',
      'core.chat.revisionConflict',
      'core.chat.notFound',
      'core.chat.snapshotRequired',
    ])
    .optional(),
  retry: CanopyQueryRetryDirectiveSchema,
});

export const CoreChatEventsEndSchema = CanopyStreamEndSchema.extend({
  error: CoreChatEventsErrorSchema.nullable(),
});
