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

/**
 * Which session of a chained transcript a history row comes from (REG-3022
 * C3): absent for the current session, -1 for the session before it, and so
 * on. Sequences and queue orders restart in every session, so rows order by
 * this first. Only the cloud server's chained history pages set it.
 */
const historySegment = z.number().int().safe().negative().optional();

const messageSchema = z
  .object({
    id: nonEmptyString,
    seq: z.number().int().safe().nonnegative(),
    historySegment,
    /**
     * Set on the oldest row a chained history can reach when its session
     * chain was cut at a bound (REG-3022 C3): older history is unavailable.
     */
    historyIncomplete: z.literal(true).optional(),
    /**
     * Set on the newest row of an earlier session whose tool details could
     * not be read whole (REG-3022 C3).
     */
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
    /** Who sent the message on the user's behalf (REG-3118); null when no one. */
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
  // A subagent's USER text (its spawn prompt and the parent agent's later
  // messages) is masked as the spawn call's input is (CAN-9901).
  .transform((message) =>
    maskCoreTaskUserMessage(
      { ...message, content: message.content },
      { inTask: false },
    ),
  );

/**
 * What started a wake turn (agentic-core REG-3078): the background tasks
 * whose change it answers. Read leniently: a wake Core describes in a newer
 * shape still parses as a turn, just without the wake row.
 */
const turnWakeSchema = z
  .object({
    taskIds: z.array(nonEmptyString).min(1),
    cause: z.string(),
  })
  .optional()
  .catch(undefined);

/**
 * Core would hold this queued user turn now, because sending it would end
 * live background work (agentic-core REG-3081): the kinds of setting that
 * differ, in display order, with names this build does not know dropped. An
 * empty list means a difference Core cannot name. Null once the hold ends;
 * absent while it would not hold. A malformed hold reads as no hold.
 */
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
    /**
     * 1 when queued, plus 1 for each edit that changed the prompt; absent
     * from a Core before CAN-5841.
     */
    revision: z.number().int().safe().positive().optional().catch(undefined),
    /** `task_notification` for a wake turn; absent for a user's turn. */
    origin: z.string().optional().catch(undefined),
    wake: turnWakeSchema,
    /**
     * `background_work` while Core holds a queued turn because its settings
     * would end live background work (agentic-core REG-3081 W12).
     */
    waitingReason: z.string().nullable().optional().catch(undefined),
    backgroundWorkHold: backgroundWorkHoldSchema,
  })
  .passthrough();

/**
 * Wake turns Core stopped starting after too many in a row or in a day
 * (REG-3078 B8); null when none are paused. Absent from a Core without wakes.
 */
const wakeParkedSchema = z
  .object({ reason: z.string(), since: z.string() })
  .nullable()
  .optional()
  .catch(undefined);

/** The session capabilities the client reads; unknown keys are stripped. */
const serverCapabilitiesSchema = z
  .object({
    queuedEditHold: z.boolean().optional(),
    backgroundWorkCap: z.boolean().optional().catch(undefined),
    backgroundWorkHold: z.boolean().optional().catch(undefined),
    /** Queued turns say whether, and why, Core would hold them now. */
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
    /** Catalog identities awaiting install/auth (CAN-4359). */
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
    /**
     * The thinking level the turn sent, after the clamp to its model's
     * declared levels (CAN-6632); `null` sent no level. Absent when the turn
     * named none.
     */
    thinkingEffort: z
      .custom<CoreThinkingLevel>(isCoreThinkingLevel)
      .nullable()
      .optional(),
    /**
     * The level Core froze for the turn, which it runs; `null` runs none
     * (CAN-6855). Core reports it for a level the turn inherited from the
     * chat, which no client sent. A Core from before CAN-6855, or a level
     * this client doesn't know, leaves it absent: no clamp reported.
     */
    effectiveThinkingEffort: z
      .custom<CoreThinkingLevel>(isCoreThinkingLevel)
      .nullable()
      .optional()
      .catch(undefined),
    /**
     * The chat's saved level Core clamped to `effectiveThinkingEffort`
     * because the turn's model doesn't declare it (CAN-6855). Absent when
     * nothing was clamped, or from a Core that doesn't report clamps.
     */
    thinkingEffortClampedFrom: z
      .custom<CoreThinkingLevel>(isCoreThinkingLevel)
      .optional()
      .catch(undefined),
    modelRoutingNotice: z.string().optional(),
    /** The model routing picked for this turn, for its attribution chip. */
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
    /** The stamp of the defaults the selections used (CAN-9977). */
    capabilityDefaultsRevision: z.string().min(1).max(64).optional(),
    warnings: z.array(z.string()).optional(),
    /**
     * The turn route continued the chat on a new session at this turn
     * (REG-3022 C3): Core accepted it on `toSessionId`, not on the session
     * the request was bound to.
     */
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

/**
 * A task that fails to read becomes `null` rather than failing the whole
 * changed event or snapshot: a newer task shape must never cost the client
 * its conversation stream.
 */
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
    /** Present only on the change that parks or resumes wake turns. */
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
    /** Added by the cloud server from Core's event log (CAN-5280). */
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
    /**
     * Core's root rows up to the snapshot's watermark, queued and running
     * turns' rows included, so positions only append (agentic-core
     * REG-3112); the web core's transcript pages count by it.
     */
    historyCount: z.number().int().safe().nonnegative().optional(),
    eventAfter: nonEmptyString,
    streamResume: nonEmptyString,
    /**
     * The running turn's published execution link (CAN-4162). The resume
     * cursor starts after its `message.start`; the reducer validates it.
     */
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
    /** The durable tool activity of an earlier session a page enters (REG-3022 C3). */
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
  // Atomic promotion rejects an obsolete execution source key with Core's
  // existing generic conflict payload, without conversation metadata.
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
  /** Local delivery metadata; never sent to Core or used for replay recovery. */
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
  /** Exact execution sourceKey, checked atomically with promotion and hold barriers. */
  readonly interruptTurnId?: string;
  /**
   * Promote only: true runs a turn Core holds for background work on the
   * settings that work started with (`backgroundWorkHoldPreview` Cores).
   */
  readonly runOnKeptSettings?: boolean;
  /**
   * The turn's revision when the command was built (CAN-5841), for the web
   * core route (CAN-6092); fixed with the command id, so every retry sends
   * the same. The REST route ignores it.
   */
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

/**
 * Core's answer to a send fence (CAN-6856): the send was accepted before
 * the fence, or the fence now refuses it.
 */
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

/**
 * What a binding reads from a send's answer: the accepted turn's identity
 * and what it was accepted with. REST's accepted turn is one; the web core's
 * send receipt (CAN-6092) carries these fields alone.
 */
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
