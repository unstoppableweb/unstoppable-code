import { turnStartChoices } from '@canopy/core-runtime/node/agent/tools-on-turns';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  CoreChatMessageSendHostSendSchema,
  CoreChatTurnLaunchIntentSchema,
  type CoreChatTurnLaunchIntent,
} from '@canopy/protocol/canopy-core';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import type { ChatTurnLaunchAttemptRecord } from './chat-host-ports';
import {
  needsMainsChecks,
  onlyAScheduleSent,
  onlyAWatcherSent,
} from './chat-queued-row-sender';

type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
export type QueuedRequest = NonNullable<
  ChatState['runtimeByChatId'][string]['queuedMessages']
>[number]['request'];

const CARRIED_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
  'chatId',
  'userMessageId',
  'clientUserMessageId',
  'text',
  'model',
  'modelSelectionMode',
  'quickTurn',
  'modelConfig',
  'thinkingLevel',
  'codexFastModeEnabled',
  'approvalMode',
  'inputMode',
  'planMode',
  'codexProposalMode',
  'deferredToolsAllowed',
  'providerType',
  'executionHarness',
  'selectedRepoId',
  'startFreshSession',
  'sdkSessionId',
  'globalInstructionsSnapshot',
  'codexReconstructionSeedId',
  'sendWhileRunning',
  'steerTurnId',
  'startsNewTrackedChat',
  'preserveActiveTab',
  'quickTurn',
]);
const FILE_FIELDS: ReadonlySet<string> = new Set([
  'fileReferences',
  'attachmentPaths',
  'attachmentPromptContexts',
]);
const CARRIED_FOR_MAIN: ReadonlySet<string> = new Set([
  ...CARRIED_FIELDS,
  ...FILE_FIELDS,
]);
const CARRIED_WITH_WATCHER: ReadonlySet<string> = new Set([
  ...CARRIED_FIELDS,
  'hiddenContext',
  'watcherFired',
  'watcherDeliveryId',
  'initiationSource',
  'botModeOrigins',
  'botModeOriginsUnrecorded',
  'autoResume',
  'resumesInterruptedTurn',
]);
const CARRIED_WITH_SCHEDULE: ReadonlySet<string> = new Set([
  ...CARRIED_FIELDS,
  'initiationSource',
  'automationName',
  'nativeAutomationScheduleId',
  'nativeAutomationRunInputId',
  'botModeOrigins',
]);
const CARRIED_WITH_SENDER: ReadonlySet<string> = new Set([
  ...CARRIED_FOR_MAIN,
  'agentSent',
  'agentSenderProvenance',
  'hiddenContext',
  'watcherFired',
  'watcherDeliveryId',
  'initiationSource',
  'automationName',
  'nativeAutomationScheduleId',
  'nativeAutomationRunInputId',
  'botModeOrigins',
  'botModeOriginsUnrecorded',
  'autoResume',
  'resumesInterruptedTurn',
]);
const MODEL_CONFIG_FIELDS: ReadonlySet<string> = new Set([
  'thinkingLevel',
  'speed',
  'fastMode',
  'contextWindow',
]);

const empty = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  value === false ||
  (Array.isArray(value)
    ? value.length === 0
    : typeof value === 'object' && Object.values(value).every(empty));

const carries = (
  value: object,
  fields: ReadonlySet<string>,
  harmless: Readonly<Record<string, string>> = {},
): boolean =>
  Object.entries(value).every(
    ([field, entry]) =>
      fields.has(field) || empty(entry) || harmless[field] === entry,
  );

export function queuedRepoId(request: QueuedRequest): string | undefined {
  return request.selectedRepoId === WORKSPACE_ROOT_REPO_ID
    ? undefined
    : request.selectedRepoId;
}

export function withSavedSettings(
  request: QueuedRequest,
  record: Pick<ChatTurnLaunchAttemptRecord, 'pendingSystemInstructionIds'>,
  intent: CoreChatTurnLaunchIntent,
): QueuedRequest {
  const delivered = new Set(record.pendingSystemInstructionIds);
  return {
    ...request,
    approvalMode: request.approvalMode ?? intent.approval.mode,
    pendingSystemInstructions: request.pendingSystemInstructions?.filter(
      ({ id }) => !delivered.has(id),
    ),
  };
}

export type QueuedRowForMain = 'files' | 'sender';

export function queuedRowLaunch(
  request: QueuedRequest,
  cwdRootId: string,
):
  | {
      readonly intent: CoreChatTurnLaunchIntent;
      readonly forMain?: QueuedRowForMain;
      readonly hiddenContext?: ChatTurnLaunchAttemptRecord['hiddenContext'];
      readonly automation?: Pick<
        ChatTurnLaunchAttemptRecord,
        'automatic' | 'automationRun'
      >;
    }
  | undefined {
  if (needsMainsChecks(request)) {
    const sent = rowIntent(request, cwdRootId, CARRIED_WITH_SENDER);
    return sent && { intent: sent, forMain: 'sender' };
  }
  const watcher = onlyAWatcherSent(request);
  const schedule = onlyAScheduleSent(request);
  const automation = schedule && {
    automation: { automatic: true as const, automationRun: true as const },
  };
  const context = watcher ? request.hiddenContext : undefined;
  const seen = CoreChatMessageSendHostSendSchema.shape.hiddenContext.safeParse(
    context?.text ? { kind: context.kind, text: context.text } : undefined,
  );
  if (!seen.success) return undefined;
  const own = rowIntent(
    request,
    cwdRootId,
    watcher
      ? CARRIED_WITH_WATCHER
      : schedule
        ? CARRIED_WITH_SCHEDULE
        : CARRIED_FIELDS,
  );
  if (own)
    return {
      intent: own,
      ...(seen.data && { hiddenContext: seen.data }),
      ...automation,
    };
  const files = Object.entries(request).some(
    ([field, value]) => FILE_FIELDS.has(field) && !empty(value),
  );
  const intent = files
    ? rowIntent(
        request,
        cwdRootId,
        watcher || schedule ? CARRIED_WITH_SENDER : CARRIED_FOR_MAIN,
      )
    : undefined;
  return (
    intent && {
      intent,
      forMain: 'files',
      ...(seen.data && { hiddenContext: seen.data }),
      ...automation,
    }
  );
}

export function queuedRowIntent(
  request: QueuedRequest,
  cwdRootId: string,
): CoreChatTurnLaunchIntent | undefined {
  return rowIntent(request, cwdRootId, CARRIED_FIELDS);
}

function rowIntent(
  request: QueuedRequest,
  cwdRootId: string,
  carried: ReadonlySet<string>,
): CoreChatTurnLaunchIntent | undefined {
  const config = request.modelConfig;
  if (
    request.approvalMode === undefined ||
    !carries(request, carried, {
      initiationSource: 'user',
      interfaceMode: 'canopy',
    }) ||
    (config !== undefined && !carries(config, MODEL_CONFIG_FIELDS)) ||
    (request.thinkingLevel !== undefined &&
      config?.thinkingLevel !== undefined &&
      request.thinkingLevel !== config.thinkingLevel)
  )
    return undefined;
  const intent = CoreChatTurnLaunchIntentSchema.safeParse({
    cwdRootId,
    ...turnStartChoices(request),
    approval: { mode: request.approvalMode, policyRevision: 0 },
    mode: {
      planMode: request.planMode ?? null,
      codexProposalMode: request.codexProposalMode ?? null,
    },
    capabilities: {
      deferredToolsAllowed: request.deferredToolsAllowed ?? null,
    },
    ...(request.inputMode && { inputMode: request.inputMode }),
    ...(request.startFreshSession && { startFresh: true }),
    reseed: request.codexReconstructionSeedId !== undefined,
  });
  return intent.success ? intent.data : undefined;
}
