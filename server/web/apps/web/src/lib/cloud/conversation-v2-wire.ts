import { z } from 'zod';
import { SelectionRefOwnerSchema } from '@canopy/protocol/plugins';
import { orderedSettingsHeldChanges } from '@canopy/protocol/remote-control/shell';
import {
  isCoreThinkingLevel,
  type CoreThinkingLevel,
} from '@canopy/protocol/thinking';
import {
  isTryItCapability,
  type TryItCapability,
} from '@canopy/protocol/try-it';
import {
  parseCloudAgentTaskDto,
  parseCloudAgentTaskErrors,
  parseCloudAgentTaskDtoList,
  parseCloudCodexCollabDto,
  parseCoreAgentTask,
  type CloudAgentTask,
} from './core-wire';
import { optionalBackgroundWorkSchema } from './background-work-wire';
import { maskCoreTaskUserMessage } from './core-row-masking';
import { keptSettingsWarningsSchema } from './kept-settings-warnings-wire';

const decimalString = z.string().regex(/^\d+$/);
const nonEmptyString = z.string().min(1);
const sessionStatus = z.enum([
  'QUEUED',
  'STARTING',
  'OPEN',
  'RUNNING',
  'WAITING_FOR_USER',
  'CONTINUE_REQUESTED',
  'TIMED_OUT',
  'CANCELLING',
  'CANCELLED',
  'COMPLETED',
  'FAILED',
  'STALE',
]);

const artifactSchema = z
  .object({
    id: nonEmptyString,
    order: z.number().int().safe().nonnegative().optional(),
    toolCallId: nonEmptyString,
    toolName: nonEmptyString,
    artifactIndex: z.number().int().safe().nonnegative(),
    kind: nonEmptyString,
    label: z.string().optional(),
    storageKind: z.enum(['inline', 'blob', 'external']),
    sizeBytes: decimalString.nullable(),
    payload: z.unknown(),
    createdAt: nonEmptyString,
    projectId: z.string().optional(),
    projectRevision: z.number().int().safe().optional(),
  })
  .passthrough();

const historySegment = z.number().int().safe().negative().optional();

const messageSchema = z
  .object({
    id: nonEmptyString,
    seq: z.number().int().safe().nonnegative(),
    historySegment,
    historyIncomplete: z.literal(true).optional(),
    historyToolActivityIncomplete: z.literal(true).optional(),
    role: z.enum(['USER', 'ASSISTANT', 'SYSTEM', 'TOOL']),
    content: z.unknown(),
    contentBlocks: z.array(z.unknown()).optional(),
    clientRequestId: z.string().optional(),
    source: z.string().nullable().optional(),
    sourceKey: z.string().nullable().optional(),
    toolCallId: z.string().nullable().optional(),
    toolName: z.string().nullable().optional(),
    additionalContext: z.array(z.unknown()).optional(),
    sender: z.unknown().optional(),
    siteBuilderContext: z.unknown().optional(),
    externalToolCallbackMetadata: z.unknown().optional(),
    toolDirective: z.unknown().optional(),
    model: z.unknown().optional(),
    thinking: z.unknown().optional(),
    usage: z.unknown().optional(),
    costUsd: z.string().nullable().optional(),
    costBilledViaLlmProxy: z.literal(true).optional(),
    incurredCostUsd: z.string().nullable().optional(),
    copiedHistoricalCostUsd: z.string().nullable().optional(),
    providerMetadata: z.unknown().optional(),
    artifacts: z.array(artifactSchema).optional(),
    createdAt: nonEmptyString,
    updatedAt: nonEmptyString,
    turnId: z.string().nullable(),
  })
  .passthrough()
  .refine((message) => Object.hasOwn(message, 'content'), {
    message: 'content is required',
    path: ['content'],
  })
  .transform((message) =>
    maskCoreTaskUserMessage(
      { ...message, content: message.content },
      { inTask: false },
    ),
  );

const turnWakeSchema = z
  .object({
    taskIds: z.array(nonEmptyString).min(1),
    cause: z.string(),
  })
  .optional()
  .catch(undefined);

const backgroundWorkHoldSchema = z
  .object({
    changes: z
      .array(z.string())
      .transform((names) => orderedSettingsHeldChanges(names)),
  })
  .nullable()
  .optional()
  .catch(undefined);

const turnSchema = z
  .object({
    turnId: nonEmptyString,
    queueOrder: decimalString,
    historySegment,
    clientRequestId: nonEmptyString,
    userMessageId: nonEmptyString,
    inferenceRunId: z.string().nullable(),
    assistantMessageId: z.string().nullable(),
    startedAt: z.string().nullable().optional(),
    completedAt: z.string().nullable().optional(),
    status: z.enum([
      'QUEUED',
      'RUNNING',
      'COMPLETED',
      'FAILED',
      'INTERRUPTED',
      'CANCELLED',
    ]),
    revision: z.number().int().safe().positive().optional().catch(undefined),
    origin: z.string().optional().catch(undefined),
    wake: turnWakeSchema,
    waitingReason: z.string().nullable().optional().catch(undefined),
    backgroundWorkHold: backgroundWorkHoldSchema,
  })
  .passthrough();

const wakeParkedSchema = z
  .object({ reason: z.string(), since: z.string() })
  .nullable()
  .optional()
  .catch(undefined);

const serverCapabilitiesSchema = z
  .object({
    queuedEditHold: z.boolean().optional(),
    backgroundWorkCap: z.boolean().optional().catch(undefined),
    backgroundWorkHold: z.boolean().optional().catch(undefined),
    backgroundWorkHoldPreview: z.boolean().optional().catch(undefined),
  })
  .optional();

const capabilityBundleSchema = z.object({
  version: z.number().int().safe().positive(),
  digest: nonEmptyString,
});

const capabilityBundlesSchema = z.object({
  activeBundle: capabilityBundleSchema.optional(),
  pendingBundle: capabilityBundleSchema.optional(),
});

const cloudChatActorSchema = z.object({
  isOwner: z.boolean(),
  capabilities: z.array(z.enum(['VIEW', 'COMMENT', 'PROMPT'])),
});

const mcpHttpAuthTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('standalone'),
    serverId: z.string(),
    configId: z.string(),
  }),
  z.object({
    kind: z.literal('plugin'),
    marketplaceId: z.string(),
    pluginName: z.string(),
    serverName: z.string(),
  }),
]);

const capabilitySelectionsSchema = z
  .object({
    collectionIds: z.array(z.string()),
    bundleIds: z.array(z.string()).optional(),
    skillRefs: z.array(
      z.object({
        sourceId: z.string(),
        skillName: z.string(),
        owner: SelectionRefOwnerSchema.optional(),
      }),
    ),
    pluginRefs: z.array(
      z.object({
        marketplaceId: z.string(),
        pluginName: z.string(),
        owner: SelectionRefOwnerSchema.optional(),
      }),
    ),
    mcpServerRefs: z
      .array(
        z.object({
          serverId: z.string(),
          configId: z.string(),
          owner: SelectionRefOwnerSchema.optional(),
        }),
      )
      .optional(),
    unresolvedCapabilities: z
      .array(z.custom<TryItCapability>(isTryItCapability))
      .optional(),
    mcpHttpAuthPreferences: z
      .array(
        z.object({
          target: mcpHttpAuthTargetSchema,
          handler: z.enum(['canopy', 'provider', 'account']),
        }),
      )
      .optional(),
  })
  .strict();

const acceptedTurnSchema = z
  .object({
    protocolVersion: z.literal(2),
    sessionId: nonEmptyString,
    turn: turnSchema,
    message: messageSchema,
    acceptedStateVersion: decimalString,
    replayed: z.boolean(),
    modelDefinitionId: z.string().nullable().optional(),
    modelSelectionMode: z.enum(['auto', 'manual']).optional(),
    thinkingEffort: z
      .custom<CoreThinkingLevel>(isCoreThinkingLevel)
      .nullable()
      .optional(),
    effectiveThinkingEffort: z
      .custom<CoreThinkingLevel>(isCoreThinkingLevel)
      .nullable()
      .optional()
      .catch(undefined),
    thinkingEffortClampedFrom: z
      .custom<CoreThinkingLevel>(isCoreThinkingLevel)
      .optional()
      .catch(undefined),
    modelRoutingNotice: z.string().optional(),
    autoRouting: z
      .object({
        autoRoutedModel: nonEmptyString,
        autoRoutedModelLabel: z.string().optional(),
      })
      .optional(),
    capabilityBundles: capabilityBundlesSchema.optional(),
    capabilityBundleStateVersion: z.number().finite().optional(),
    capabilitySelections: capabilitySelectionsSchema.optional(),
    inheritedCapabilitySelections: capabilitySelectionsSchema.optional(),
    capabilityDefaultsRevision: z.string().min(1).max(64).optional(),
    warnings: z.array(z.string()).optional(),
    sessionRebound: z
      .object({ fromSessionId: nonEmptyString, toSessionId: nonEmptyString })
      .strict()
      .optional(),
  })
  .passthrough();

const commandReceiptSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('edited'),
      protocolVersion: z.literal(2),
      commandId: nonEmptyString,
      sessionId: nonEmptyString,
      stateVersion: decimalString,
      turn: turnSchema,
      message: messageSchema,
      replayed: z.boolean(),
    })
    .passthrough(),
  z
    .object({
      kind: z.literal('cancelled'),
      protocolVersion: z.literal(2),
      commandId: nonEmptyString,
      sessionId: nonEmptyString,
      stateVersion: decimalString,
      turn: turnSchema,
      replayed: z.boolean(),
    })
    .passthrough(),
  z
    .object({
      kind: z.literal('promoted'),
      protocolVersion: z.literal(2),
      commandId: nonEmptyString,
      sessionId: nonEmptyString,
      stateVersion: decimalString,
      turns: z.array(turnSchema),
      replayed: z.boolean(),
    })
    .passthrough(),
]);

const completionSchema = z
  .object({
    protocolVersion: z.literal(2),
    sessionId: nonEmptyString,
    completionRequestId: nonEmptyString,
    sourceKey: nonEmptyString,
    turn: turnSchema,
    inferenceRunId: nonEmptyString,
    assistantMessageId: nonEmptyString,
    message: messageSchema,
    outcome: z
      .object({ status: z.enum(['COMPLETED', 'FAILED', 'INTERRUPTED']) })
      .passthrough(),
    stateVersion: decimalString,
    replayed: z.boolean(),
  })
  .passthrough();

const agentTaskSchema = z
  .unknown()
  .transform((value): CloudAgentTask | null => {
    const dto = parseCloudAgentTaskDto(value);
    if (dto !== undefined) return dto;
    const parsed = parseCoreAgentTask(value);
    return parsed.ok ? parsed.value : null;
  });

const agentTaskListSchema = z.array(z.unknown()).transform((entries) =>
  entries.flatMap((entry) => {
    const dto = parseCloudAgentTaskDto(entry);
    if (dto !== undefined) return [dto];
    const parsed = parseCoreAgentTask(entry);
    return parsed.ok ? [parsed.value] : [];
  }),
);

const changeSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('message.upsert'), message: messageSchema }),
  z.object({ type: z.literal('turn.upsert'), turn: turnSchema }),
  z.object({ type: z.literal('task.upsert'), task: agentTaskSchema }),
  z.object({
    type: z.literal('session.lifecycle'),
    sessionId: nonEmptyString,
    status: sessionStatus,
  }),
]);

const changedEventSchema = z
  .object({
    protocolVersion: z.literal(2),
    sessionId: nonEmptyString,
    previousStateVersion: decimalString,
    stateVersion: decimalString,
    changes: z.array(changeSchema),
    capabilities: serverCapabilitiesSchema,
    wakeParked: wakeParkedSchema,
    backgroundWork: optionalBackgroundWorkSchema,
    completion: completionSchema.optional(),
    command: commandReceiptSchema.optional(),
  })
  .passthrough();

const turnAuthorSchema = z
  .object({
    userId: nonEmptyString,
    name: nonEmptyString,
    image: z.string().nullable().optional(),
  })
  .transform(({ userId, name, image }) => ({
    userId,
    name,
    ...(image === null || image === undefined ? {} : { image }),
  }));

const toolActivitySchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('call'),
    call: z
      .object({
        toolCallId: z.string().optional(),
        agentTask: z.unknown().optional(),
        agentTasks: z.unknown().optional(),
        codexCollab: z.unknown().optional(),
        toolName: z.string(),
        input: z.string(),
        sourceKey: z.string().optional(),
        taskId: z.string().optional(),
      })
      .transform(
        ({
          taskId,
          agentTask: rawTask,
          agentTasks: rawTasks,
          codexCollab: rawCollab,
          ...call
        }) => {
          const agentTask = parseCloudAgentTaskDto(rawTask);
          const agentTasks = parseCloudAgentTaskDtoList(rawTasks);
          const codexCollab = parseCloudCodexCollabDto(rawCollab);
          return {
            ...call,
            ...(taskId ? { taskId } : {}),
            ...(agentTask === undefined ? {} : { agentTask }),
            ...(agentTasks === undefined ? {} : { agentTasks }),
            ...(codexCollab === undefined ? {} : { codexCollab }),
          };
        },
      ),
  }),
  z.object({
    kind: z.literal('result'),
    result: z
      .object({
        toolCallId: z.string().optional(),
        toolName: z.string().optional(),
        output: z.string(),
        isError: z.boolean(),
        sourceKey: z.string().optional(),
        taskId: z.string().optional(),
        codexCollab: z.unknown().optional(),
      })
      .transform(({ taskId, codexCollab: rawCollab, ...result }) => {
        const codexCollab = parseCloudCodexCollabDto(rawCollab);
        return {
          ...result,
          ...(taskId ? { taskId } : {}),
          ...(codexCollab === undefined ? {} : { codexCollab }),
        };
      }),
  }),
]);

export type ConversationToolActivity = z.infer<typeof toolActivitySchema>;

const toolActivityListSchema = z.array(z.unknown()).transform((entries) =>
  entries.flatMap((entry) => {
    const parsed = toolActivitySchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  }),
);

const snapshotSchema = z
  .object({
    protocolVersion: z.literal(2),
    sessionId: nonEmptyString,
    stateVersion: decimalString,
    sessionStatus,
    capabilities: serverCapabilitiesSchema,
    wakeParked: wakeParkedSchema,
    backgroundWork: optionalBackgroundWorkSchema,
    keptSettingsWarnings: keptSettingsWarningsSchema,
    messages: z.array(messageSchema),
    turns: z.array(turnSchema),
    toolActivity: toolActivityListSchema.optional(),
    tasks: agentTaskListSchema.optional(),
    taskErrors: z.unknown().transform(parseCloudAgentTaskErrors).optional(),
    taskStreamResume: z
      .record(z.string(), z.string())
      .optional()
      .catch(undefined),
    pendingTurnCount: z.number().int().safe().nonnegative(),
    historyIncomplete: z.literal(true).optional(),
    hasMoreHistory: z.boolean(),
    historyCursor: z.string().nullable(),
    historyCount: z.number().int().safe().nonnegative().optional(),
    eventAfter: nonEmptyString,
    streamResume: nonEmptyString,
    activeExecution: z.unknown().optional(),
    turnAuthors: z.record(z.string(), turnAuthorSchema).optional(),
    actor: cloudChatActorSchema.optional(),
    sharedSince: z.string().nullable().optional(),
  })
  .passthrough();

const historyPageSchema = z
  .object({
    '@type': z.literal('agent_conversation_history_page'),
    protocolVersion: z.literal(2),
    sessionId: nonEmptyString,
    snapshotStateVersion: decimalString,
    messageWatermark: decimalString,
    eventAfter: nonEmptyString,
    messages: z.array(messageSchema),
    turns: z.array(turnSchema),
    historyIncomplete: z.literal(true).optional(),
    tasks: agentTaskListSchema.optional(),
    taskErrors: z.unknown().transform(parseCloudAgentTaskErrors).optional(),
    hasMoreHistory: z.boolean(),
    historyCursor: z.string().nullable(),
    toolActivity: toolActivityListSchema.optional(),
  })
  .passthrough();

const discoverySchema = z.object({
  sessionId: nonEmptyString,
  protocolVersion: z.union([z.literal(1), z.literal(2)]),
  actor: cloudChatActorSchema.optional(),
  sharedSince: z.string().nullable().optional(),
});

const recoveryRequiredSchema = z
  .object({
    '@type': z.literal('agent_conversation_recovery_required'),
    protocolVersion: z.literal(2),
    sessionId: nonEmptyString,
    reason: z.enum(['CURSOR_INVALID', 'CURSOR_UNAVAILABLE', 'EPOCH_MISMATCH']),
    action: z.literal('RESNAPSHOT'),
    safeBoundary: z.object({
      kind: z.literal('SNAPSHOT'),
      endpoint: nonEmptyString,
    }),
    preserveOutbox: z.literal(true),
  })
  .passthrough();

const coreErrorSchema = z.union([
  z.object({ code: z.literal('CONFLICT'), message: z.string() }).passthrough(),
  z
    .object({
      code: z.enum([
        'TURN_EDIT_HELD',
        'TURN_EDIT_HOLD_EXPIRED',
        'TURN_EDIT_HOLD_MISMATCH',
        'QUEUED_EDIT_HOLDS_UNSUPPORTED',
      ]),
      metadata: z.object({
        protocolVersion: z.literal(2),
        sessionId: nonEmptyString,
        turnId: nonEmptyString,
        stateVersion: decimalString,
      }),
    })
    .passthrough(),
  z
    .object({
      code: z.literal('AGENT_CONVERSATION_PROTOCOL_MISMATCH'),
      metadata: discoverySchema,
    })
    .passthrough(),
  z
    .object({
      code: z.literal('CONVERSATION_VERSION_CONFLICT'),
      metadata: z
        .object({
          '@type': z.literal('agent_conversation_version_conflict'),
          protocolVersion: z.literal(2),
          sessionId: nonEmptyString,
          expectedStateVersion: decimalString,
          stateVersion: decimalString,
        })
        .passthrough(),
    })
    .passthrough(),
  z
    .object({
      code: z.literal('TURN_NOT_QUEUED'),
      metadata: z
        .object({
          '@type': z.literal('agent_conversation_turn_not_queued'),
          protocolVersion: z.literal(2),
          sessionId: nonEmptyString,
          stateVersion: decimalString,
          turn: turnSchema,
        })
        .passthrough(),
    })
    .passthrough(),
  z
    .object({
      code: z.literal('AGENT_SESSION_QUEUE_CAPACITY_EXCEEDED'),
      metadata: z
        .object({
          '@type': z.literal('agent_conversation_queue_capacity_exceeded'),
          protocolVersion: z.literal(2),
          sessionId: nonEmptyString,
          retryable: z.literal(true),
          queueCapacity: z.number().int().safe().nonnegative(),
          pendingTurnCount: z.number().int().safe().nonnegative(),
        })
        .passthrough(),
    })
    .passthrough(),
]);

export type ConversationMessage = z.infer<typeof messageSchema>;
export type ConversationTurn = z.infer<typeof turnSchema>;
export type ConversationAcceptedTurn = z.infer<typeof acceptedTurnSchema>;
export type ConversationCommandReceipt = z.infer<typeof commandReceiptSchema>;
export type ConversationChangedEvent = z.infer<typeof changedEventSchema>;
export type ConversationSnapshot = z.infer<typeof snapshotSchema>;
export type ConversationHistoryPage = z.infer<typeof historyPageSchema>;
export type ConversationDiscoveryMetadata = z.infer<typeof discoverySchema>;
export type ConversationRecoveryRequired = z.infer<
  typeof recoveryRequiredSchema
>;
export type ConversationCoreError = z.infer<typeof coreErrorSchema>;

export interface ConversationSendInput {
  readonly clientRequestId: string;
  readonly content: unknown;
  readonly retryUncertain?: boolean;
  readonly deliveryRetry?: boolean;
  readonly modelDefinitionId?: string;
  readonly thinkingEffort?: unknown;
  readonly fastMode?: boolean;
  readonly cloudAttachments?: readonly unknown[];
  readonly fileReferences?: readonly unknown[];
}

export interface CoreConversationSendInput {
  readonly clientRequestId: string;
  readonly content: unknown;
  readonly modelDefinitionId?: string;
  readonly thinkingEffort?: unknown;
  readonly fastMode?: boolean;
  readonly capabilityBundle?: unknown;
  readonly additionalContext?: readonly unknown[];
  readonly sender?: unknown;
}

export interface ConversationCommandInput {
  readonly commandId: string;
  readonly expectedStateVersion: string;
  readonly content?: unknown;
  readonly holdId?: string;
  readonly interruptTurnId?: string;
  readonly runOnKeptSettings?: boolean;
  readonly entryRevision?: number;
}

function parse<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new Error(`Invalid ${label}: ${z.prettifyError(result.error)}`);
  }
  return result.data;
}

const editHoldReceiptSchema = z
  .object({
    protocolVersion: z.literal(2),
    sessionId: nonEmptyString,
    turnId: z.uuid(),
    holdId: z.uuid(),
    expiresAt: z.iso.datetime(),
    serverTime: z.iso.datetime(),
  })
  .refine((value) => {
    const interval = Date.parse(value.expiresAt) - Date.parse(value.serverTime);
    return interval > 0 && interval <= 60_000;
  }, 'Invalid queued edit lease interval');

const editHoldReleaseReceiptSchema = z.object({
  protocolVersion: z.literal(2),
  sessionId: nonEmptyString,
  turnId: z.uuid(),
  released: z.boolean(),
});

export type QueuedTurnEditHoldReceipt = z.infer<typeof editHoldReceiptSchema>;
export type QueuedTurnEditHoldReleaseReceipt = z.infer<
  typeof editHoldReleaseReceiptSchema
>;
export type QueuedTurnEditHoldOperation = 'acquire' | 'renew' | 'release';
export type QueuedTurnEditHoldInput =
  | { readonly operation: 'acquire'; readonly clientKey: string }
  | { readonly operation: 'renew' | 'release'; readonly holdId: string };
export const parseQueuedTurnEditHoldReceipt = (
  value: unknown,
): QueuedTurnEditHoldReceipt =>
  parse(editHoldReceiptSchema, value, 'queued edit hold receipt');
export const parseQueuedTurnEditHoldReleaseReceipt = (
  value: unknown,
): QueuedTurnEditHoldReleaseReceipt =>
  parse(
    editHoldReleaseReceiptSchema,
    value,
    'queued edit hold release receipt',
  );

const commandFenceReceiptSchema = z.discriminatedUnion('outcome', [
  z.object({
    protocolVersion: z.literal(2),
    sessionId: nonEmptyString,
    clientRequestId: nonEmptyString,
    outcome: z.literal('applied'),
    turnId: z.uuid(),
    messageId: z.uuid(),
  }),
  z.object({
    protocolVersion: z.literal(2),
    sessionId: nonEmptyString,
    clientRequestId: nonEmptyString,
    outcome: z.literal('fenced'),
  }),
]);
export type ConversationCommandFenceReceipt = z.infer<
  typeof commandFenceReceiptSchema
>;
export const parseConversationCommandFenceReceipt = (
  value: unknown,
): ConversationCommandFenceReceipt =>
  parse(commandFenceReceiptSchema, value, 'conversation command fence');

export const parseConversationSnapshot = (
  value: unknown,
): ConversationSnapshot =>
  parse(snapshotSchema, value, 'conversation snapshot');
export const parseConversationHistoryPage = (
  value: unknown,
): ConversationHistoryPage =>
  parse(historyPageSchema, value, 'conversation history page');
export const parseConversationAcceptedTurn = (
  value: unknown,
): ConversationAcceptedTurn =>
  parse(acceptedTurnSchema, value, 'conversation accepted turn');

const sendReceiptSchema = acceptedTurnSchema.extend({
  turn: z
    .object({
      turnId: nonEmptyString,
      clientRequestId: nonEmptyString,
      userMessageId: nonEmptyString,
    })
    .passthrough(),
  message: z
    .object({
      id: nonEmptyString,
      clientRequestId: z.string().optional(),
      role: z.enum(['USER', 'ASSISTANT', 'SYSTEM', 'TOOL']),
    })
    .passthrough(),
});
export type ConversationSendReceipt = z.infer<typeof sendReceiptSchema>;

export const parseConversationSendReceipt = (
  value: unknown,
): ConversationSendReceipt =>
  parse(sendReceiptSchema, value, 'conversation send receipt');
export const parseConversationCommandReceipt = (
  value: unknown,
): ConversationCommandReceipt =>
  parse(commandReceiptSchema, value, 'conversation command receipt');
export const parseConversationChangedEvent = (
  value: unknown,
): ConversationChangedEvent =>
  parse(changedEventSchema, value, 'conversation.changed event');
export const parseConversationDiscoveryMetadata = (
  value: unknown,
): ConversationDiscoveryMetadata =>
  parse(discoverySchema, value, 'conversation discovery');
export const parseConversationRecoveryRequired = (
  value: unknown,
): ConversationRecoveryRequired =>
  parse(recoveryRequiredSchema, value, 'conversation recovery requirement');

export function maybeParseConversationCoreError(
  value: unknown,
): ConversationCoreError | undefined {
  const result = coreErrorSchema.safeParse(value);
  return result.success ? result.data : undefined;
}
