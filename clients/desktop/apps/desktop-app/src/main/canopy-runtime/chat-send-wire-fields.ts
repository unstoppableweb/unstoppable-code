import { PIPELINE_EDITOR_REQUIRED_SKILL_REF } from '@canopy/desktop-shared/lib/pipeline-editor-tools';
import {
  hasAnySelections,
  PIPELINE_EDITOR_PROJECT_ID,
  type ChatSendMessageRequest,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';

export const takesSavedPlugins = (projectId: string): boolean =>
  !isBotProjectId(projectId) && projectId !== PIPELINE_EDITOR_PROJECT_ID;

export type ChatSendFields = {
  readonly [Field in keyof ChatSendMessageRequest]?:
    | ChatSendMessageRequest[Field]
    | null;
};

export const DAEMON_SEND_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
  'chatId',
  'userMessageId',
  'text',
  'sendWhileRunning',
  'steerTurnId',
  'fileReferences',
  'attachmentPaths',
  'attachmentPromptContexts',
  'pendingSystemInstructions',
  'startFreshSession',
  'startsNewTrackedChat',
  'selectedRepoId',
  'model',
  'thinkingLevel',
  'modelConfig',
  'codexFastModeEnabled',
  'approvalMode',
  'inputMode',
  'planMode',
  'deferredToolsAllowed',
  'providerType',
  'executionHarness',
  'codexProposalMode',
  'sdkSessionId',
  'codexReconstructionSeedId',
  'globalInstructionsSnapshot',
  'sessionApprovalRules',
  'interfaceMode',
  'pluginSelections',
  'writtenByPerson',
]);
const MODEL_CONFIG_FIELDS: ReadonlySet<string> = new Set([
  'thinkingLevel',
  'speed',
  'fastMode',
  'contextWindow',
]);

const HOST_SEND_FIELDS = [
  'autoResume',
  'resumesInterruptedTurn',
  'hiddenContext',
  'watcherFired',
  'watcherDeliveryId',
  'internalRow',
  'agentSent',
  'managedDelegationDeliveryId',
  'botModeOrigins',
] as const satisfies readonly (keyof ChatSendMessageRequest)[];

export const HOST_AND_DAEMON_SEND_FIELDS: ReadonlySet<string> = new Set([
  ...DAEMON_SEND_FIELDS,
  ...HOST_SEND_FIELDS,
]);

const FORK_FIELDS = [
  'claudeForkSession',
  'claudeForkResumeAt',
  'claudeForkStartsFresh',
  'claudeForkToolResults',
] as const satisfies readonly (keyof ChatSendMessageRequest)[];

const AUTO_CHOICE_FIELDS: readonly string[] = [
  'modelSelectionMode',
  'model',
  'providerType',
  'executionHarness',
];

export function withoutRetiredFields(
  request: ChatSendMessageRequest,
): ChatSendMessageRequest {
  if (!('modelSelectionMode' in request)) return request;
  const sent = { ...request };
  for (const field of AUTO_CHOICE_FIELDS) Reflect.deleteProperty(sent, field);
  return sent;
}

export function withoutForkFields<T extends ChatSendFields>(send: T): T {
  const own = { ...send };
  for (const field of FORK_FIELDS) Reflect.deleteProperty(own, field);
  return own;
}

const WITH_CHOICES = new Set([
  ...HOST_AND_DAEMON_SEND_FIELDS,
  'activePlan',
  'quickTurn',
]);

export const carriesHostFacts = (req: ChatSendFields): boolean =>
  req.initiationSource === 'automation' ||
  HOST_SEND_FIELDS.some((field) => req[field] !== undefined);

const DIAGNOSTIC_FIELDS: ReadonlySet<string> = new Set([
  'quickTurn',
  ...FORK_FIELDS,
  'activePlan',
  'aiCreditsRouting',
  'billing',
  'subscriptionBillingOverride',
  'remoteInput',
  'remoteSenderLabel',
  'legacyCodexEffort',
  'executionHarnessChoice',
  'contextProjectId',
  'turnOverride',
] satisfies (keyof ChatSendMessageRequest)[]);

export function firstUnsupportedWireField(
  req: ChatSendFields,
  turnChoices = false,
): string | undefined {
  if (
    req.initiationSource != null &&
    req.initiationSource !== 'user' &&
    req.initiationSource !== 'automation'
  )
    return 'initiationSource';
  const allowed = turnChoices ? WITH_CHOICES : HOST_AND_DAEMON_SEND_FIELDS;
  for (const [field, value] of Object.entries(req)) {
    if (
      value !== undefined &&
      field !== 'initiationSource' &&
      !allowed.has(field)
    )
      return DIAGNOSTIC_FIELDS.has(field) ? field : 'unknown';
  }
  if (
    req.modelConfig != null &&
    Object.entries(req.modelConfig).some(
      ([field, value]) =>
        value !== undefined && !MODEL_CONFIG_FIELDS.has(field),
    )
  )
    return 'modelConfig';
  if (
    req.thinkingLevel != null &&
    req.modelConfig?.thinkingLevel !== undefined &&
    req.thinkingLevel !== req.modelConfig.thinkingLevel
  )
    return 'thinkingLevel';
  if (
    req.inputMode != null &&
    req.inputMode !== 'typed' &&
    req.inputMode !== 'voice'
  )
    return 'inputMode';
  if (req.interfaceMode === 'claude-code') return 'interfaceMode';
  if (
    req.pluginSelections != null &&
    hasAnySelections(
      req.projectId === PIPELINE_EDITOR_PROJECT_ID
        ? {
            ...req.pluginSelections,
            skillRefs: req.pluginSelections.skillRefs.filter(
              ({ sourceId, skillName, owner }) =>
                owner !== undefined ||
                sourceId !== PIPELINE_EDITOR_REQUIRED_SKILL_REF.sourceId ||
                skillName !== PIPELINE_EDITOR_REQUIRED_SKILL_REF.skillName,
            ),
          }
        : req.pluginSelections,
    )
  )
    return 'pluginSelections';
  return undefined;
}

export function carriesOnlyWireFields(
  req: ChatSendFields,
  turnChoices = false,
): boolean {
  return firstUnsupportedWireField(req, turnChoices) === undefined;
}
