import { isCodexSpeed } from '../automations';
import { PersistedToolOutputReferenceSchema } from '../canopy-core/core/chat/transcript';
import { CoreChatVisualReferenceSchema } from '../canopy-core/core/chat/visual';
import { isChatThinkingLevel } from '../thinking';
import { isAuthorityQualifiedId } from '../authority-qualified-id';
import {
  RemoteControlDelegationBlocksRequestSchema,
  RemoteControlDelegationContentRequestSchema,
  RemoteControlDelegationPageRequestSchema,
} from './delegation-reads';
import {
  isBotProjectId,
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  STANDALONE_CHAT_PROJECT_ID,
} from '../chat-targets';
import { MUTATION_FENCE_RESERVED_WORKSPACE_IDS } from '../canopy-core/core/mutationFence/registry';
import {
  PLAN_EXIT_APPROVAL_MESSAGE,
  PLAN_PROPOSAL_APPROVAL_MESSAGE,
  TrackedPlanImplementationInputSchema,
} from '../canopy-core/chat-plan-review';
import { isRemoteControlPlanReviewSource } from './shell';
import {
  isHostedAnswers,
  isHostedId,
  isHostedPluginBase,
  isHostedPluginSelections,
} from './hosted-channels';
import {
  isSidebarItemGroupColor,
  isSidebarItemGroupId,
  SIDEBAR_ITEM_GROUP_NAME_LIMIT,
} from '../sidebar/sidebar-item-groups';
import {
  isDeliveryEditToken,
  type ChatInputDeliveryAction,
} from './shell/input-delivery';
import {
  DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION,
  DESKTOP_ONE_WINDOW_MODE,
  type HelloParams,
  type HelloResult,
  type RemoteVersion,
} from './session';

export const ONE_WINDOW_CAPABILITY_CHANNELS = {
  sidebar: ['desktop:session-snapshot', 'desktop:session-snapshot-stale'],
  chats: [
    'chat:load-tabs',
    'chat:active-sessions',
    'chat:get-state',
    'chat:state-changed',
    'chat:set-state-scopes',
    'chat:get-transcript-page',
    'chat:event',
    'chat:set-interest',
    'chat:queue-get-snapshot',
    'chat:queue-updated',
  ],
  composer: ['model-registry:get', 'approval:resolved-default'],
  approvals: [
    'approval:request',
    'approval:cancelled',
    'approval:auto-resolved',
    'approval:pending-requests',
  ],
  createChat: ['chat:command'],
  send: ['chat:command', 'chat:cancel'],
  answerApprovals: ['approval:respond', 'approval:dismiss'],
  answerQuestions: ['chat:command'],
  settings: ['chat:model-change', 'chat:command'],
  readState: ['chat:command'],
  modes: ['chat:command'],
  organize: [
    'sidebar-item-groups:ungroup',
    'sidebar-item-groups:move-item',
    'worktree:set-pinned',
    'worktree:set-hidden',
  ],
  organizeGroups: ['sidebar-item-groups:create', 'sidebar-item-groups:update'],
  queue: ['chat:command', 'chat:queue-cancel'],
  deliveryActions: ['chat:command'],
  queueEdit: ['chat:command'],
  queueRunNow: ['chat:command'],
  deliveryEditTokens: ['chat:command'],
  pluginCatalog: ['plugin-catalog:list'],
  planResolution: ['chat:command'],
  planReview: ['tracked-plans:update', 'chat:command'],
  planRevise: ['chat:command'],
  steerIntent: ['chat:command'],
  pluginBase: ['chat:command'],
  planAntigravity: [],
  activityReads: [
    'worktree-summary:load',
    'worktree-summary:updated',
    'worktree-summary:generating',
    'tracked-plans:list',
    'tracked-plans:updated',
    'activity:list-live-bg-tasks',
    'activity:live-bg-tasks-changed',
  ],
  changes: ['activity:changed-files', 'activity:file-diff'],
  pullRequestReads: [
    'github:request-refresh',
    'github:request-fast-refresh',
    'github:request-known-pr-fast-refresh',
    'github:pr-status-event',
  ],
  terminal: [
    'terminal:task-spawn',
    'terminal:task-write',
    'terminal:task-resize',
    'terminal:task-kill',
    'terminal:task-list',
    'terminal:task-read-output',
  ],
  workflowRuns: ['activity:read-chat-workflow-run'],
  workflowAgentTranscripts: ['activity:read-chat-workflow-agent-transcript'],
  toolOutput: ['chat:read-tool-output', 'chat:cancel-tool-output'],
  chatVisuals: ['chat:read-visual'],
  images: ['chat:read-image-block'],
  summaryRefresh: ['worktree-summary:refresh'],
  delegationReads: [
    'managed-delegation:transcript-page',
    'managed-delegation:transcript',
  ],
  delegationPages: [
    'chat:read-delegation-page',
    'chat:read-delegation-content',
    'chat:read-delegation-blocks',
  ],
  backgroundOutput: ['activity:read-task-output'],
} as const satisfies Readonly<Record<string, readonly string[]>>;

export type OneWindowCapability = keyof typeof ONE_WINDOW_CAPABILITY_CHANNELS;

function isOneWindowCapability(name: string): name is OneWindowCapability {
  return Object.prototype.hasOwnProperty.call(
    ONE_WINDOW_CAPABILITY_CHANNELS,
    name,
  );
}

export const ONE_WINDOW_CAPABILITIES: readonly OneWindowCapability[] =
  Object.keys(ONE_WINDOW_CAPABILITY_CHANNELS)
    .filter(isOneWindowCapability)
    .sort();

export const ONE_WINDOW_CONTROLLER_CHANNELS: readonly string[] = Array.from(
  new Set<string>(Object.values(ONE_WINDOW_CAPABILITY_CHANNELS).flat()),
).sort();

const ONE_WINDOW_CHANNEL_SET: ReadonlySet<string> = new Set(
  ONE_WINDOW_CONTROLLER_CHANNELS,
);

export function oneWindowChannelAllowed(channel: string): boolean {
  return ONE_WINDOW_CHANNEL_SET.has(channel);
}

const ONE_WINDOW_MODEL_REGISTRY_CHANNEL = 'model-registry:get';
const ONE_WINDOW_PLUGIN_CATALOG_CHANNEL = 'plugin-catalog:list';
const ONE_WINDOW_CHAT_COMMAND_CHANNEL = 'chat:command';

const ONE_WINDOW_PLUGIN_CATALOG_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
]);

const ONE_WINDOW_READ_CHANNELS: ReadonlySet<string> = new Set<string>([
  ...ONE_WINDOW_CAPABILITY_CHANNELS.sidebar,
  ...ONE_WINDOW_CAPABILITY_CHANNELS.chats,
  ...ONE_WINDOW_CAPABILITY_CHANNELS.composer,
  ...ONE_WINDOW_CAPABILITY_CHANNELS.approvals,
  ...ONE_WINDOW_CAPABILITY_CHANNELS.pluginCatalog,
]);

const ONE_WINDOW_APPROVAL_RESPOND_CHANNEL = 'approval:respond';

type ShapeValue = ((value: unknown) => boolean) | string | boolean | null;

const PLAN_RESOLUTION_PATCH: Readonly<Record<string, ShapeValue>> = {
  pendingPlanExit: null,
  pendingPlanExitRequestId: null,
  planMode: false,
  proposalMode: 'optional',
  trackedPlanReviewStatus: 'approved',
  hasOutstandingProposal: false,
};

function matchesShape(
  value: unknown,
  shape: Readonly<Record<string, ShapeValue>>,
): boolean {
  if (!isRecord(value)) return false;
  const entries = Object.entries(shape);
  return (
    Object.keys(value).length === entries.length &&
    entries.every(
      ([key, expected]) =>
        Object.prototype.hasOwnProperty.call(value, key) &&
        (typeof expected === 'function'
          ? expected(value[key])
          : value[key] === expected),
    )
  );
}

function isPlanResolutionPatch(patch: unknown): boolean {
  return matchesShape(patch, PLAN_RESOLUTION_PATCH);
}

const ONE_WINDOW_PLAN_WRITE_CHANNEL = 'tracked-plans:update';
const ONE_WINDOW_SUMMARY_REFRESH_CHANNEL = 'worktree-summary:refresh';

function isApprovablePlanSource(value: unknown): boolean {
  return isRemoteControlPlanReviewSource(value) && value !== 'opencode';
}

function isApprovalTime(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.length <= 64 &&
    TrackedPlanImplementationInputSchema.shape.startedAt.safeParse(value)
      .success
  );
}

const PLAN_APPROVAL_WRITE: Readonly<Record<string, ShapeValue>> = {
  projectId: isHostedId,
  worktreeId: isHostedId,
  planId: isHostedId,
  chatId: isHostedId,
  expectedRevision: (value) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 1,
  expectedSource: isApprovablePlanSource,
  expectedReviewStatus: 'pending',
  initiationSource: 'user',
  reviewStatus: 'approved',
  approvedAt: isApprovalTime,
  dismissedAt: null,
};

const ONE_WINDOW_PLAN_WRITE_FIELDS: ReadonlySet<string> = new Set(
  Object.keys(PLAN_APPROVAL_WRITE),
);

function isPlanImplementationSend(command: Record<string, unknown>): boolean {
  return matchesShape(command, {
    type: 'chat.send_message',
    chatId: isHostedId,
    userMessageId: isHostedId,
    text: (value) =>
      value === PLAN_EXIT_APPROVAL_MESSAGE ||
      value === PLAN_PROPOSAL_APPROVAL_MESSAGE,
    trackedPlanImplementation: (value) =>
      TrackedPlanImplementationInputSchema.safeParse(value).success &&
      isRecord(value) &&
      isHostedId(value.planId) &&
      isApprovalTime(value.startedAt) &&
      value.userMessageId === command.userMessageId,
  });
}

function hasSteerIntentField(command: Record<string, unknown>): boolean {
  return (
    Object.prototype.hasOwnProperty.call(command, 'sendWhileRunning') ||
    Object.prototype.hasOwnProperty.call(command, 'steerTurnId')
  );
}

function isOneWindowSteerIntent(command: Record<string, unknown>): boolean {
  return (
    command.sendWhileRunning === 'steer' && isHostedId(command.steerTurnId)
  );
}

type OneWindowFieldValue = 'id' | 'optionalId' | 'optionalTrue' | 'text';

const ONE_WINDOW_QUEUE_ENTRY: Readonly<Record<string, OneWindowFieldValue>> = {
  projectId: 'id',
  worktreeId: 'id',
  chatId: 'id',
  entryId: 'id',
};

const ONE_WINDOW_REQUEST_VALUES: ReadonlyMap<
  string,
  Readonly<Record<string, OneWindowFieldValue>>
> = new Map<string, Readonly<Record<string, OneWindowFieldValue>>>([
  [
    'chat:cancel',
    {
      projectId: 'id',
      worktreeId: 'id',
      chatId: 'id',
      expectedUserMessageId: 'id',
    },
  ],
  [
    'approval:dismiss',
    { requestId: 'id', projectId: 'id', worktreeId: 'id', chatId: 'id' },
  ],
  [
    'chat:model-change',
    {
      projectId: 'id',
      worktreeId: 'id',
      chatId: 'id',
      model: 'id',
      executionHarness: 'optionalId',
      providerSwitchConfirmed: 'optionalTrue',
    },
  ],
  ['chat:queue-cancel', ONE_WINDOW_QUEUE_ENTRY],
  [ONE_WINDOW_SUMMARY_REFRESH_CHANNEL, { projectId: 'id', worktreeId: 'id' }],
]);

export const ONE_WINDOW_REQUEST_FIELDS: ReadonlyMap<
  string,
  ReadonlySet<string>
> = new Map([
  ...Array.from(
    ONE_WINDOW_REQUEST_VALUES,
    ([channel, fields]): [string, ReadonlySet<string>] => [
      channel,
      new Set(Object.keys(fields)),
    ],
  ),
  [
    ONE_WINDOW_APPROVAL_RESPOND_CHANNEL,
    new Set([
      'requestId',
      'projectId',
      'worktreeId',
      'chatId',
      'decision',
      'policyRevision',
    ]),
  ],
  [ONE_WINDOW_PLAN_WRITE_CHANNEL, ONE_WINDOW_PLAN_WRITE_FIELDS],
]);

const ONE_WINDOW_REQUEST_CAPABILITY: Readonly<
  Record<string, OneWindowCapability>
> = {
  'chat:cancel': 'send',
  [ONE_WINDOW_APPROVAL_RESPOND_CHANNEL]: 'answerApprovals',
  'approval:dismiss': 'answerApprovals',
  'chat:model-change': 'settings',
  'chat:queue-cancel': 'queue',
  [ONE_WINDOW_PLAN_WRITE_CHANNEL]: 'planReview',
  [ONE_WINDOW_SUMMARY_REFRESH_CHANNEL]: 'summaryRefresh',
};

function fieldValueAllowed(kind: OneWindowFieldValue, value: unknown): boolean {
  switch (kind) {
    case 'id':
      return isHostedId(value);
    case 'optionalId':
      return value === undefined || isHostedId(value);
    case 'optionalTrue':
      return value === undefined || value === true;
    case 'text':
      return isOneWindowText(value);
  }
}

export const ONE_WINDOW_APPROVAL_DECISION_FIELDS: ReadonlySet<string> = new Set(
  ['behavior', 'scope', 'message', 'stopTurn'],
);

export const ONE_WINDOW_CHAT_COMMAND_FIELDS: ReadonlyMap<
  string,
  ReadonlySet<string>
> = new Map([
  [
    'chat.create_tab',
    new Set(['type', 'tabId', 'model', 'planMode', 'pluginSelections']),
  ],
  [
    'chat.send_message',
    new Set([
      'type',
      'chatId',
      'userMessageId',
      'text',
      'trackedPlanImplementation',
      'sendWhileRunning',
      'steerTurnId',
    ]),
  ],
  [
    'chat.answer_question',
    new Set(['type', 'chatId', 'questionId', 'answers']),
  ],
  [
    'chat.patch_tab_settings',
    new Set([
      'type',
      'tabId',
      'patch',
      'expectedPendingPlanExitRequestId',
      'basedOnChatPlugins',
    ]),
  ],
  [
    'chat.mark_read',
    new Set(['type', 'chatId', 'attentionVersion', 'transcriptRevision']),
  ],
  ['chat.mark_unread', new Set(['type', 'chatId', 'manual'])],
  [
    'chat.dismiss_attention',
    new Set(['type', 'chatId', 'attentionVersion', 'transcriptRevision']),
  ],
  ['chat.steer_queued_message', new Set(['type', 'chatId', 'queuedMessageId'])],
  [
    'chat.move_queued_message',
    new Set(['type', 'chatId', 'queuedMessageId', 'beforeQueuedMessageId']),
  ],
  [
    'chat.edit_queued_message',
    new Set([
      'type',
      'chatId',
      'queuedMessageId',
      'text',
      'queuedMessageRevision',
    ]),
  ],
  [
    'chat.set_queued_message_edit_lock',
    new Set(['type', 'chatId', 'queuedMessageId', 'locked', 'acquisitionId']),
  ],
  [
    'chat.force_queued_message',
    new Set(['type', 'chatId', 'queuedMessageId', 'queuedMessageRevision']),
  ],
  [
    'chat.input_delivery_action',
    new Set([
      'type',
      'chatId',
      'rowId',
      'rowRevision',
      'action',
      'text',
      'editToken',
    ]),
  ],
]);

const ONE_WINDOW_TAB_PATCH_FIELDS: ReadonlySet<string> = new Set([
  'modelSelectionMode',
  'pluginSelections',
]);

const ONE_WINDOW_MODE_PATCH_FIELDS: ReadonlySet<string> = new Set([
  'modelConfig',
]);

const ONE_WINDOW_MODE_CONFIG_FIELDS: ReadonlySet<string> = new Set([
  'thinkingLevel',
  'speed',
]);

export function isOneWindowModesPatch(patch: unknown): boolean {
  return (
    isRecord(patch) &&
    Object.keys(patch).length > 0 &&
    onlyFields(patch, ONE_WINDOW_MODE_PATCH_FIELDS)
  );
}

function oneWindowModesPatchAllowed(patch: Record<string, unknown>): boolean {
  if (Object.keys(patch).length !== 1) return false;
  const config = patch.modelConfig;
  return (
    isRecord(config) &&
    Object.keys(config).length === 1 &&
    onlyFields(config, ONE_WINDOW_MODE_CONFIG_FIELDS) &&
    (config.thinkingLevel === undefined ||
      isChatThinkingLevel(config.thinkingLevel)) &&
    (config.speed === undefined || isCodexSpeed(config.speed))
  );
}

export const ONE_WINDOW_CHAT_COMMAND_CAPABILITY: Readonly<
  Record<string, OneWindowCapability>
> = {
  'chat.create_tab': 'createChat',
  'chat.send_message': 'send',
  'chat.answer_question': 'answerQuestions',
  'chat.patch_tab_settings': 'settings',
  'chat.mark_read': 'readState',
  'chat.mark_unread': 'readState',
  'chat.dismiss_attention': 'readState',
  'chat.steer_queued_message': 'queue',
  'chat.move_queued_message': 'queue',
  'chat.input_delivery_action': 'deliveryActions',
  'chat.edit_queued_message': 'queueEdit',
  'chat.set_queued_message_edit_lock': 'queueEdit',
  'chat.force_queued_message': 'queueRunNow',
};

export const ONE_WINDOW_CHAT_COMMANDS: readonly string[] = Array.from(
  ONE_WINDOW_CHAT_COMMAND_FIELDS.keys(),
).sort();

export const ONE_WINDOW_CHAT_ENVELOPE_FIELDS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'commandId',
  'projectId',
  'worktreeId',
  'command',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function onlyFields(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

const ONE_WINDOW_MAX_TEXT_LENGTH = 200_000;

export const ONE_WINDOW_DELIVERY_ACTIONS: ReadonlySet<ChatInputDeliveryAction> =
  new Set<ChatInputDeliveryAction>([
    'resend',
    'resend-original',
    'edit',
    'save-draft',
    'save',
    'close-editor',
  ]);

function isOneWindowText(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= ONE_WINDOW_MAX_TEXT_LENGTH
  );
}

function optionalId(value: unknown): boolean {
  return value === undefined || isHostedId(value);
}

function isRevision(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function optionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function oneWindowCommandValuesAllowed(
  command: Record<string, unknown>,
): boolean {
  switch (command.type) {
    case 'chat.create_tab':
      return (
        isHostedId(command.tabId) &&
        optionalId(command.model) &&
        optionalBoolean(command.planMode) &&
        (command.pluginSelections === undefined ||
          isHostedPluginSelections(command.pluginSelections))
      );
    case 'chat.patch_tab_settings': {
      const patch = command.patch;
      if (!isHostedPluginBase(command.basedOnChatPlugins, patch)) return false;
      if (isPlanResolutionPatch(patch))
        return (
          isHostedId(command.tabId) &&
          isHostedId(command.expectedPendingPlanExitRequestId)
        );
      if (command.expectedPendingPlanExitRequestId !== undefined) return false;
      if (isHostedId(command.tabId) && isOneWindowModesPatch(patch))
        return isRecord(patch) && oneWindowModesPatchAllowed(patch);
      return (
        isHostedId(command.tabId) &&
        isRecord(patch) &&
        Object.keys(patch).length > 0 &&
        onlyFields(patch, ONE_WINDOW_TAB_PATCH_FIELDS) &&
        (patch.modelSelectionMode === undefined ||
          patch.modelSelectionMode === null) &&
        (patch.pluginSelections === undefined ||
          isHostedPluginSelections(patch.pluginSelections))
      );
    }
    case 'chat.send_message':
      if (command.trackedPlanImplementation !== undefined)
        return isPlanImplementationSend(command);
      return (
        isHostedId(command.chatId) &&
        isHostedId(command.userMessageId) &&
        isOneWindowText(command.text) &&
        (!hasSteerIntentField(command) || isOneWindowSteerIntent(command))
      );
    case 'chat.answer_question':
      return (
        isHostedId(command.chatId) &&
        isHostedId(command.questionId) &&
        isHostedAnswers(command.answers)
      );
    case 'chat.mark_read':
    case 'chat.dismiss_attention':
      return (
        isHostedId(command.chatId) &&
        isRevision(command.attentionVersion) &&
        isRevision(command.transcriptRevision)
      );
    case 'chat.mark_unread':
      return (
        isHostedId(command.chatId) &&
        (command.manual === undefined || command.manual === true)
      );
    case 'chat.steer_queued_message':
      return isHostedId(command.chatId) && isHostedId(command.queuedMessageId);
    case 'chat.input_delivery_action':
      return (
        isHostedId(command.chatId) &&
        isHostedId(command.rowId) &&
        isRevision(command.rowRevision) &&
        Number(command.rowRevision) >= 1 &&
        [...ONE_WINDOW_DELIVERY_ACTIONS].some(
          (action) => action === command.action,
        ) &&
        (command.text === undefined ||
          (typeof command.text === 'string' &&
            command.text.length <= ONE_WINDOW_MAX_TEXT_LENGTH)) &&
        (command.editToken === undefined ||
          isDeliveryEditToken(command.editToken))
      );
    case 'chat.move_queued_message':
      return (
        isHostedId(command.chatId) &&
        isHostedId(command.queuedMessageId) &&
        (command.beforeQueuedMessageId === null ||
          isHostedId(command.beforeQueuedMessageId))
      );
    case 'chat.edit_queued_message':
      return (
        isHostedId(command.chatId) &&
        isHostedId(command.queuedMessageId) &&
        isOneWindowText(command.text) &&
        isRevision(command.queuedMessageRevision) &&
        Number(command.queuedMessageRevision) >= 1
      );
    case 'chat.set_queued_message_edit_lock':
      return (
        isHostedId(command.chatId) &&
        isHostedId(command.queuedMessageId) &&
        typeof command.locked === 'boolean' &&
        optionalId(command.acquisitionId)
      );
    case 'chat.force_queued_message':
      return (
        isHostedId(command.chatId) &&
        isHostedId(command.queuedMessageId) &&
        (command.queuedMessageRevision === undefined ||
          (isRevision(command.queuedMessageRevision) &&
            Number(command.queuedMessageRevision) >= 1))
      );
    default:
      return false;
  }
}

function oneWindowApprovalResponseAllowed(
  request: Record<string, unknown>,
): boolean {
  const { decision, policyRevision } = request;
  if (
    !isHostedId(request.requestId) ||
    !isHostedId(request.projectId) ||
    !isHostedId(request.worktreeId) ||
    !isHostedId(request.chatId) ||
    (policyRevision !== undefined &&
      !(Number.isSafeInteger(policyRevision) && Number(policyRevision) >= 0)) ||
    !isRecord(decision) ||
    !onlyFields(decision, ONE_WINDOW_APPROVAL_DECISION_FIELDS) ||
    (decision.scope !== 'once' && decision.scope !== 'session')
  )
    return false;
  if (decision.behavior === 'allow')
    return (
      policyRevision !== undefined &&
      decision.message === undefined &&
      decision.stopTurn === undefined
    );
  return (
    decision.behavior === 'deny' &&
    (decision.message === undefined ||
      (typeof decision.message === 'string' &&
        decision.message.length <= ONE_WINDOW_MAX_TEXT_LENGTH)) &&
    optionalBoolean(decision.stopTurn)
  );
}

function oneWindowChatCommandCapability(
  command: Record<string, unknown>,
): OneWindowCapability | undefined {
  if (command.type === 'chat.patch_tab_settings') {
    if (isOneWindowModesPatch(command.patch)) return 'modes';
    if (isPlanResolutionPatch(command.patch)) return 'planResolution';
    if (command.basedOnChatPlugins !== undefined) return 'pluginBase';
  }
  if (
    command.type === 'chat.input_delivery_action' &&
    command.editToken !== undefined
  )
    return 'deliveryEditTokens';
  if (
    command.type === 'chat.send_message' &&
    command.trackedPlanImplementation !== undefined
  )
    return 'planReview';
  if (command.type === 'chat.send_message' && hasSteerIntentField(command))
    return 'steerIntent';
  return typeof command.type === 'string'
    ? ONE_WINDOW_CHAT_COMMAND_CAPABILITY[command.type]
    : undefined;
}

function oneWindowChatCommandAllowed(
  args: readonly unknown[],
  capabilities?: ReadonlySet<string>,
): boolean {
  const request = args[0];
  if (
    args.length !== 1 ||
    !isRecord(request) ||
    !onlyFields(request, ONE_WINDOW_CHAT_ENVELOPE_FIELDS) ||
    request.schemaVersion !== 1 ||
    !isHostedId(request.commandId) ||
    !isHostedId(request.projectId) ||
    !isHostedId(request.worktreeId)
  )
    return false;
  const command = request.command;
  if (!isRecord(command) || typeof command.type !== 'string') return false;
  const requiredCapability = oneWindowChatCommandCapability(command);
  if (
    capabilities !== undefined &&
    (requiredCapability === undefined || !capabilities.has(requiredCapability))
  ) {
    return false;
  }
  if (
    capabilities !== undefined &&
    requiredCapability === 'steerIntent' &&
    !capabilities.has('send')
  )
    return false;
  if (
    capabilities !== undefined &&
    requiredCapability === 'pluginBase' &&
    !capabilities.has('settings')
  )
    return false;
  if (
    capabilities !== undefined &&
    command.type === 'chat.create_tab' &&
    command.pluginSelections !== undefined &&
    !capabilities.has('settings')
  )
    return false;
  const fields = ONE_WINDOW_CHAT_COMMAND_FIELDS.get(command.type);
  return (
    fields !== undefined &&
    onlyFields(command, fields) &&
    oneWindowCommandValuesAllowed(command)
  );
}

function isOwnId(value: unknown): boolean {
  return (
    isHostedId(value) &&
    typeof value === 'string' &&
    !isAuthorityQualifiedId(value)
  );
}

function isProjectScope(value: unknown): boolean {
  return (
    isRecord(value) &&
    onlyFields(value, new Set(['workspaceLocalId'])) &&
    isOwnId(value.workspaceLocalId)
  );
}

function isGroupName(value: unknown, { blank = false } = {}): boolean {
  if (
    typeof value !== 'string' ||
    value.length > SIDEBAR_ITEM_GROUP_NAME_LIMIT * 2
  )
    return false;
  const characters = [...value];
  return (
    (value.trim().length > 0 || (blank && value === '')) &&
    characters.length <= SIDEBAR_ITEM_GROUP_NAME_LIMIT &&
    !characters.some((character) => {
      const code = character.charCodeAt(0);
      return code < 0x20 || code === 0x7f;
    })
  );
}

const isGroupRename = (value: unknown): boolean =>
  isGroupName(value, { blank: true });

function isOptional(
  value: unknown,
  check: (value: unknown) => boolean,
): boolean {
  return value === undefined || check(value);
}

const isBoolean = (value: unknown): boolean => typeof value === 'boolean';

const PIPELINE_EDITOR_SENTINEL_ID = 'pipeline-editor';

export function isOwnWorktree(request: Record<string, unknown>): boolean {
  const { projectId, worktreeId } = request;
  return (
    isOwnId(projectId) &&
    isOwnId(worktreeId) &&
    typeof projectId === 'string' &&
    !MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(projectId) &&
    !(
      projectId === PIPELINE_EDITOR_SENTINEL_ID &&
      typeof worktreeId === 'string' &&
      (worktreeId === PIPELINE_EDITOR_SENTINEL_ID ||
        isWorkflowAssistantScopeId(worktreeId) ||
        isLegacyWorkflowArchiveScopeId(worktreeId))
    ) &&
    projectId !== STANDALONE_CHAT_PROJECT_ID &&
    !isBotProjectId(projectId)
  );
}

const ONE_WINDOW_ACTIVITY_CHANNELS: ReadonlySet<string> = new Set(
  ONE_WINDOW_CAPABILITY_CHANNELS.activityReads,
);

export const ONE_WINDOW_ACTIVITY_READ_CHANNELS: ReadonlySet<string> = new Set([
  'worktree-summary:load',
  'tracked-plans:list',
  'activity:list-live-bg-tasks',
]);

const ONE_WINDOW_TASK_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
]);

function oneWindowActivityReadAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  const request = args[0];
  return (
    ONE_WINDOW_ACTIVITY_READ_CHANNELS.has(channel) &&
    args.length === 1 &&
    isRecord(request) &&
    onlyFields(request, ONE_WINDOW_TASK_FIELDS) &&
    isOwnWorktree(request)
  );
}

const ONE_WINDOW_PULL_REQUEST_CHANNELS: ReadonlySet<string> = new Set(
  ONE_WINDOW_CAPABILITY_CHANNELS.pullRequestReads,
);

export const ONE_WINDOW_PULL_REQUEST_READ_CHANNELS: ReadonlySet<string> =
  new Set([
    'github:request-refresh',
    'github:request-fast-refresh',
    'github:request-known-pr-fast-refresh',
  ]);

const ONE_WINDOW_FAST_REFRESH_CHANNEL = 'github:request-fast-refresh';
const ONE_WINDOW_FAST_REFRESH_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
  'skipIfFresh',
]);

function oneWindowPullRequestReadAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  const request = args[0];
  if (
    !ONE_WINDOW_PULL_REQUEST_READ_CHANNELS.has(channel) ||
    args.length !== 1 ||
    !isRecord(request) ||
    !isOwnWorktree(request)
  )
    return false;
  if (channel !== ONE_WINDOW_FAST_REFRESH_CHANNEL)
    return onlyFields(request, ONE_WINDOW_TASK_FIELDS);
  return (
    onlyFields(request, ONE_WINDOW_FAST_REFRESH_FIELDS) &&
    (request.skipIfFresh === undefined ||
      typeof request.skipIfFresh === 'boolean')
  );
}

export function oneWindowPushArgs(
  channel: string,
  args: readonly unknown[],
): readonly unknown[] {
  const event = args[0];
  if (
    channel !== 'github:pr-status-event' ||
    !isRecord(event) ||
    !isRecord(event.status) ||
    !Array.isArray(event.status.repos)
  )
    return args;
  const repos: unknown[] = event.status.repos.map((repo: unknown) => {
    if (!isRecord(repo) || !isRecord(repo.status)) return repo;
    const { mergeQueue: _mergeQueue, ...status } = repo.status;
    void _mergeQueue;
    return { ...repo, status };
  });
  return [{ ...event, status: { ...event.status, repos } }, ...args.slice(1)];
}

export function oneWindowPushAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  if (
    !ONE_WINDOW_ACTIVITY_CHANNELS.has(channel) &&
    !ONE_WINDOW_PULL_REQUEST_CHANNELS.has(channel)
  )
    return true;
  const event = args[0];
  return isRecord(event) && isOwnWorktree(event);
}

export const ONE_WINDOW_ORGANIZE_CHANNELS: ReadonlySet<string> = new Set([
  ...ONE_WINDOW_CAPABILITY_CHANNELS.organize,
  ...ONE_WINDOW_CAPABILITY_CHANNELS.organizeGroups,
]);

const ONE_WINDOW_ORGANIZE_GROUPS_CHANNELS: ReadonlySet<string> = new Set(
  ONE_WINDOW_CAPABILITY_CHANNELS.organizeGroups,
);

function organizeCapabilityFor(channel: string): OneWindowCapability {
  return ONE_WINDOW_ORGANIZE_GROUPS_CHANNELS.has(channel)
    ? 'organizeGroups'
    : 'organize';
}

function oneWindowOrganizeAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  const request = args[0];
  if (args.length !== 1 || !isRecord(request)) return false;
  const has = (fields: readonly string[]): boolean =>
    onlyFields(request, new Set(fields));
  switch (channel) {
    case 'sidebar-item-groups:create':
      return (
        has(['scope', 'itemId', 'name', 'color', 'labelHidden']) &&
        isProjectScope(request.scope) &&
        isOwnId(request.itemId) &&
        isOptional(request.name, isGroupName) &&
        isOptional(request.color, isSidebarItemGroupColor) &&
        isOptional(request.labelHidden, isBoolean)
      );
    case 'sidebar-item-groups:update': {
      const patch = [
        'name',
        'color',
        'collapsed',
        'labelHidden',
        'keepWhenEmpty',
      ] as const;
      return (
        has(['scope', 'groupId', ...patch]) &&
        isProjectScope(request.scope) &&
        isSidebarItemGroupId(request.groupId) &&
        patch.some((field) => request[field] !== undefined) &&
        isOptional(request.name, isGroupRename) &&
        isOptional(request.color, isSidebarItemGroupColor) &&
        isOptional(request.collapsed, isBoolean) &&
        isOptional(request.labelHidden, isBoolean) &&
        isOptional(request.keepWhenEmpty, isBoolean)
      );
    }
    case 'sidebar-item-groups:ungroup':
      return (
        has(['scope', 'groupId']) &&
        isProjectScope(request.scope) &&
        isSidebarItemGroupId(request.groupId)
      );
    case 'sidebar-item-groups:move-item':
      return (
        has(['scope', 'itemId', 'groupId']) &&
        'groupId' in request &&
        isProjectScope(request.scope) &&
        isOwnId(request.itemId) &&
        (request.groupId === null || isSidebarItemGroupId(request.groupId))
      );
    case 'worktree:set-pinned':
      return (
        has(['projectId', 'worktreeId', 'pinned']) &&
        isOwnId(request.projectId) &&
        isOwnId(request.worktreeId) &&
        isBoolean(request.pinned)
      );
    case 'worktree:set-hidden':
      return (
        has(['projectId', 'worktreeId', 'hidden']) &&
        isOwnId(request.projectId) &&
        isOwnId(request.worktreeId) &&
        isBoolean(request.hidden)
      );
    default:
      return false;
  }
}

export const ONE_WINDOW_CHANGES_CHANNELS: ReadonlySet<string> = new Set(
  ONE_WINDOW_CAPABILITY_CHANNELS.changes,
);

const ONE_WINDOW_DIFF_SOURCES: ReadonlySet<unknown> = new Set([
  'uncommitted',
  'committed',
  'combined',
]);

const ONE_WINDOW_MAX_PATH_LENGTH = 4096;

export function isRepoRelativePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= ONE_WINDOW_MAX_PATH_LENGTH &&
    !value.includes('\0') &&
    !/^([\\/~]|[a-z]:|file:|[a-z][a-z0-9+.-]*:\/\/)/i.test(value) &&
    !value.split(/[\\/]+/).includes('..')
  );
}

function oneWindowChangesReadAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  const request = args[0];
  if (args.length !== 1 || !isRecord(request) || !isOwnWorktree(request))
    return false;
  const has = (fields: readonly string[]): boolean =>
    onlyFields(request, new Set(['projectId', 'worktreeId', ...fields]));
  switch (channel) {
    case 'activity:changed-files':
      return has([]);
    case 'activity:file-diff':
      return (
        has(['filePath', 'source', 'repoId']) &&
        isRepoRelativePath(request.filePath) &&
        ONE_WINDOW_DIFF_SOURCES.has(request.source) &&
        isOptional(request.repoId, isOwnId)
      );
    default:
      return false;
  }
}

const ONE_WINDOW_TERMINAL_CHANNELS: ReadonlySet<string> = new Set(
  ONE_WINDOW_CAPABILITY_CHANNELS.terminal,
);
const isTerminalSize = (value: unknown): boolean =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 1 &&
  value <= 1000;
const TERMINAL_PROFILES: ReadonlySet<unknown> = new Set([
  'default',
  'zsh',
  'bash',
  'cmd',
  'powershell',
  'git-bash',
]);
const ONE_WINDOW_TERMINAL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const ONE_WINDOW_MAX_TERMINAL_WRITE = 64 * 1024;

function oneWindowTerminalAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  const request = args[0];
  if (args.length !== 1 || !isRecord(request) || !isOwnWorktree(request))
    return false;
  const has = (fields: readonly string[]): boolean =>
    onlyFields(request, new Set(['projectId', 'worktreeId', ...fields])) &&
    (!fields.includes('terminalId') ||
      (typeof request.terminalId === 'string' &&
        ONE_WINDOW_TERMINAL_ID.test(request.terminalId)));
  switch (channel) {
    case 'terminal:task-spawn':
      return (
        has([
          'selectedRepoId',
          'relativeCwd',
          'terminalProfileId',
          'cols',
          'rows',
        ]) &&
        isOptional(request.selectedRepoId, isOwnId) &&
        isOptional(request.relativeCwd, isRepoRelativePath) &&
        isOptional(request.terminalProfileId, (profile) =>
          TERMINAL_PROFILES.has(profile),
        ) &&
        isTerminalSize(request.cols) &&
        isTerminalSize(request.rows)
      );
    case 'terminal:task-write':
      return (
        has(['terminalId', 'data', 'idempotencyKey']) &&
        typeof request.data === 'string' &&
        request.data.length <= ONE_WINDOW_MAX_TERMINAL_WRITE &&
        isOptional(request.idempotencyKey, isOwnId)
      );
    case 'terminal:task-resize':
      return (
        has(['terminalId', 'cols', 'rows']) &&
        isTerminalSize(request.cols) &&
        isTerminalSize(request.rows)
      );
    case 'terminal:task-kill':
      return has(['terminalId']);
    case 'terminal:task-list':
      return has([]);
    case 'terminal:task-read-output':
      return (
        has(['terminalId', 'fromSeq']) &&
        typeof request.fromSeq === 'number' &&
        Number.isSafeInteger(request.fromSeq) &&
        request.fromSeq >= 0
      );
    default:
      return false;
  }
}

const ONE_WINDOW_WORKFLOW_RUN_CHANNEL = 'activity:read-chat-workflow-run';
const ONE_WINDOW_WORKFLOW_RUN_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
  'chatId',
  'runId',
]);

function oneWindowWorkflowRunReadAllowed(args: readonly unknown[]): boolean {
  const request = args[0];
  return (
    args.length === 1 &&
    isRecord(request) &&
    onlyFields(request, ONE_WINDOW_WORKFLOW_RUN_FIELDS) &&
    isOwnWorktree(request) &&
    isOwnId(request.chatId) &&
    typeof request.runId === 'string' &&
    /^wf_[A-Za-z0-9_-]{1,128}$/.test(request.runId)
  );
}

const ONE_WINDOW_TASK_OUTPUT_CHANNEL = 'activity:read-task-output';
const ONE_WINDOW_TASK_OUTPUT_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
  'chatId',
  'taskId',
  'fromOffset',
  'generation',
]);
const ONE_WINDOW_TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function oneWindowTaskOutputReadAllowed(args: readonly unknown[]): boolean {
  const request = args[0];
  return (
    args.length === 1 &&
    isRecord(request) &&
    onlyFields(request, ONE_WINDOW_TASK_OUTPUT_FIELDS) &&
    isOwnWorktree(request) &&
    isOwnId(request.chatId) &&
    typeof request.taskId === 'string' &&
    ONE_WINDOW_TASK_ID.test(request.taskId) &&
    isOptional(
      request.fromOffset,
      (offset) =>
        typeof offset === 'number' &&
        Number.isSafeInteger(offset) &&
        offset >= 0,
    ) &&
    isOptional(
      request.generation,
      (generation) =>
        typeof generation === 'string' && /^[0-9a-f]{16}$/.test(generation),
    )
  );
}

const ONE_WINDOW_WORKFLOW_AGENT_CHANNEL =
  'activity:read-chat-workflow-agent-transcript';
const ONE_WINDOW_WORKFLOW_AGENT_FIELDS: ReadonlySet<string> = new Set([
  ...ONE_WINDOW_WORKFLOW_RUN_FIELDS,
  'agentId',
]);

function oneWindowWorkflowAgentTranscriptAllowed(
  args: readonly unknown[],
): boolean {
  const request = args[0];
  if (args.length !== 1 || !isRecord(request)) return false;
  const { agentId, ...run } = request;
  return (
    onlyFields(request, ONE_WINDOW_WORKFLOW_AGENT_FIELDS) &&
    typeof agentId === 'string' &&
    /^[A-Za-z0-9_-]{1,128}$/.test(agentId) &&
    oneWindowWorkflowRunReadAllowed([run])
  );
}

const ONE_WINDOW_DELEGATION_PAGE_CHANNEL = 'managed-delegation:transcript-page';
const ONE_WINDOW_DELEGATION_READ_CHANNELS: ReadonlySet<string> = new Set(
  ONE_WINDOW_CAPABILITY_CHANNELS.delegationReads,
);
const ONE_WINDOW_DELEGATION_READ_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
  'chatId',
  'delegationId',
  'runGeneration',
]);
const ONE_WINDOW_DELEGATION_PAGE_FIELDS: ReadonlySet<string> = new Set([
  ...ONE_WINDOW_DELEGATION_READ_FIELDS,
  'beforeSequence',
  'limit',
  'sinceRevision',
]);
const ONE_WINDOW_DELEGATION_PAGE_LIMIT = 100;

function isPositiveCount(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function oneWindowDelegationReadAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  const request = args[0];
  if (args.length !== 1 || !isRecord(request)) return false;
  const page = channel === ONE_WINDOW_DELEGATION_PAGE_CHANNEL;
  const { runGeneration, limit, beforeSequence, sinceRevision } = request;
  return (
    onlyFields(
      request,
      page
        ? ONE_WINDOW_DELEGATION_PAGE_FIELDS
        : ONE_WINDOW_DELEGATION_READ_FIELDS,
    ) &&
    isOwnWorktree(request) &&
    isOwnId(request.chatId) &&
    isOwnId(request.delegationId) &&
    ((page && runGeneration === undefined) || isPositiveCount(runGeneration)) &&
    (limit === undefined ||
      (isPositiveCount(limit) &&
        Number(limit) <= ONE_WINDOW_DELEGATION_PAGE_LIMIT)) &&
    (beforeSequence === undefined || isRevision(beforeSequence)) &&
    (sinceRevision === undefined || isRevision(sinceRevision))
  );
}

interface DelegationPageSchema {
  readonly safeParse: (
    value: unknown,
  ) =>
    | { readonly success: true; readonly data: DelegationPageRead }
    | { readonly success: false };
}

const ONE_WINDOW_DELEGATION_PAGE_SCHEMAS: ReadonlyMap<
  string,
  DelegationPageSchema
> = new Map<string, DelegationPageSchema>([
  ['chat:read-delegation-page', RemoteControlDelegationPageRequestSchema],
  ['chat:read-delegation-content', RemoteControlDelegationContentRequestSchema],
  ['chat:read-delegation-blocks', RemoteControlDelegationBlocksRequestSchema],
]);

interface DelegationPageRead {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly archivedContainerId?: string | undefined;
  readonly messageId?: string;
  readonly target: { readonly delegationId: string };
}

function oneWindowDelegationPageAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  const schema = ONE_WINDOW_DELEGATION_PAGE_SCHEMAS.get(channel);
  if (schema === undefined || args.length !== 1) return false;
  const parsed = schema.safeParse(args[0]);
  if (!parsed.success) return false;
  const read = parsed.data;
  return (
    read.archivedContainerId === undefined &&
    isOwnWorktree({ projectId: read.projectId, worktreeId: read.worktreeId }) &&
    isOwnId(read.chatId) &&
    isOwnId(read.target.delegationId) &&
    (read.messageId === undefined || isOwnId(read.messageId))
  );
}

const ONE_WINDOW_TOOL_OUTPUT_READ_CHANNEL = 'chat:read-tool-output';
const ONE_WINDOW_TOOL_OUTPUT_CANCEL_CHANNEL = 'chat:cancel-tool-output';
const ONE_WINDOW_TOOL_OUTPUT_READ_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
  'chatId',
  'messageId',
  'toolUseId',
  'requestId',
  'reference',
  'offset',
  'limit',
]);

function isToolResultRead(
  request: Record<string, unknown>,
  isReference: (value: unknown) => boolean,
  maxLimit: number,
  minLimit: number,
): boolean {
  return (
    isOwnId(request.chatId) &&
    isOwnId(request.messageId) &&
    isOwnId(request.toolUseId) &&
    isReference(request.reference) &&
    typeof request.offset === 'number' &&
    Number.isSafeInteger(request.offset) &&
    request.offset >= 0 &&
    typeof request.limit === 'number' &&
    Number.isSafeInteger(request.limit) &&
    request.limit >= minLimit &&
    request.limit <= maxLimit
  );
}

function oneWindowToolOutputAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  const request = args[0];
  if (args.length !== 1 || !isRecord(request)) return false;
  if (channel === ONE_WINDOW_TOOL_OUTPUT_CANCEL_CHANNEL)
    return (
      onlyFields(request, new Set(['requestId'])) &&
      typeof request.requestId === 'string'
    );
  return toolOutputReadAllowed(args, isOwnWorktree);
}

function toolOutputReadAllowed(
  args: readonly unknown[],
  isTask: (request: Record<string, unknown>) => boolean,
): boolean {
  const request = args[0];
  return (
    args.length === 1 &&
    isRecord(request) &&
    onlyFields(request, ONE_WINDOW_TOOL_OUTPUT_READ_FIELDS) &&
    typeof request.requestId === 'string' &&
    isTask(request) &&
    isToolResultRead(
      request,
      (value) => PersistedToolOutputReferenceSchema.safeParse(value).success,
      65_536,
      4,
    )
  );
}

const isPhoneTask = (request: Record<string, unknown>): boolean =>
  isOwnWorktree(request) || isBotTask(request);

export function mobileToolOutputReadAllowed(args: readonly unknown[]): boolean {
  return toolOutputReadAllowed(args, isPhoneTask);
}

export function mobileImageBlockReadAllowed(args: readonly unknown[]): boolean {
  return imageBlockReadAllowed(args, isPhoneTask);
}

const ONE_WINDOW_VISUAL_READ_CHANNEL = 'chat:read-visual';
const ONE_WINDOW_VISUAL_READ_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
  'chatId',
  'messageId',
  'toolUseId',
  'reference',
  'offset',
  'limit',
]);

function visualReadAllowed(
  args: readonly unknown[],
  isTask: (request: Record<string, unknown>) => boolean,
): boolean {
  const request = args[0];
  return (
    args.length === 1 &&
    isRecord(request) &&
    onlyFields(request, ONE_WINDOW_VISUAL_READ_FIELDS) &&
    isTask(request) &&
    isToolResultRead(request, isVisualReference, 1_048_576, 1) &&
    isWithinVisual(request)
  );
}

export function mobileVisualReadAllowed(args: readonly unknown[]): boolean {
  return visualReadAllowed(args, isPhoneTask);
}

function isBotTask({
  projectId,
  worktreeId,
}: Record<string, unknown>): boolean {
  return (
    typeof projectId === 'string' &&
    isOwnId(projectId) &&
    isBotProjectId(projectId) &&
    isOwnId(worktreeId)
  );
}

function isVisualReference(value: unknown): boolean {
  const reference = CoreChatVisualReferenceSchema.safeParse(value);
  return (
    reference.success &&
    reference.data.artifactId === `sha256-v1-${reference.data.sha256}`
  );
}

function isWithinVisual(request: Record<string, unknown>): boolean {
  const reference = CoreChatVisualReferenceSchema.safeParse(request.reference);
  return (
    reference.success &&
    typeof request.offset === 'number' &&
    request.offset <= reference.data.byteLength
  );
}

const ONE_WINDOW_IMAGE_BLOCK_CHANNEL = 'chat:read-image-block';
const ONE_WINDOW_IMAGE_BLOCK_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
  'chatId',
  'messageId',
  'blockOrdinal',
]);

function imageBlockReadAllowed(
  args: readonly unknown[],
  isTask: (request: Record<string, unknown>) => boolean,
): boolean {
  const request = args[0];
  return (
    args.length === 1 &&
    isRecord(request) &&
    onlyFields(request, ONE_WINDOW_IMAGE_BLOCK_FIELDS) &&
    isTask(request) &&
    isOwnId(request.chatId) &&
    isOwnId(request.messageId) &&
    typeof request.blockOrdinal === 'number' &&
    Number.isSafeInteger(request.blockOrdinal) &&
    request.blockOrdinal >= 0
  );
}

function oneWindowModelRegistryReadAllowed(args: readonly unknown[]): boolean {
  if (args.length === 0) return true;
  const [request] = args;
  return (
    args.length === 1 &&
    (request === undefined ||
      (isRecord(request) && Object.keys(request).length === 0))
  );
}

export function oneWindowInvocationAllowed(
  channel: string,
  args: readonly unknown[],
  capabilities?: ReadonlySet<string>,
): boolean {
  if (!oneWindowChannelAllowed(channel)) return false;
  if (channel === ONE_WINDOW_MODEL_REGISTRY_CHANNEL)
    return oneWindowModelRegistryReadAllowed(args);
  if (ONE_WINDOW_ACTIVITY_CHANNELS.has(channel))
    return (
      (capabilities === undefined || capabilities.has('activityReads')) &&
      oneWindowActivityReadAllowed(channel, args)
    );
  if (ONE_WINDOW_PULL_REQUEST_CHANNELS.has(channel))
    return (
      (capabilities === undefined || capabilities.has('pullRequestReads')) &&
      oneWindowPullRequestReadAllowed(channel, args)
    );
  if (channel === ONE_WINDOW_PLUGIN_CATALOG_CHANNEL) {
    const request = args[0];
    return (
      args.length === 1 &&
      isRecord(request) &&
      onlyFields(request, ONE_WINDOW_PLUGIN_CATALOG_FIELDS) &&
      isHostedId(request.projectId)
    );
  }
  if (ONE_WINDOW_READ_CHANNELS.has(channel)) return true;
  if (ONE_WINDOW_TERMINAL_CHANNELS.has(channel))
    return (
      (capabilities === undefined || capabilities.has('terminal')) &&
      oneWindowTerminalAllowed(channel, args)
    );
  if (ONE_WINDOW_CHANGES_CHANNELS.has(channel))
    return (
      (capabilities === undefined || capabilities.has('changes')) &&
      oneWindowChangesReadAllowed(channel, args)
    );
  if (channel === ONE_WINDOW_WORKFLOW_RUN_CHANNEL)
    return (
      (capabilities === undefined || capabilities.has('workflowRuns')) &&
      oneWindowWorkflowRunReadAllowed(args)
    );
  if (channel === ONE_WINDOW_TASK_OUTPUT_CHANNEL)
    return (
      (capabilities === undefined || capabilities.has('backgroundOutput')) &&
      oneWindowTaskOutputReadAllowed(args)
    );
  if (channel === ONE_WINDOW_WORKFLOW_AGENT_CHANNEL)
    return (
      (capabilities === undefined ||
        capabilities.has('workflowAgentTranscripts')) &&
      oneWindowWorkflowAgentTranscriptAllowed(args)
    );
  if (ONE_WINDOW_DELEGATION_READ_CHANNELS.has(channel))
    return (
      (capabilities === undefined || capabilities.has('delegationReads')) &&
      oneWindowDelegationReadAllowed(channel, args)
    );
  if (ONE_WINDOW_DELEGATION_PAGE_SCHEMAS.has(channel))
    return (
      (capabilities === undefined || capabilities.has('delegationPages')) &&
      oneWindowDelegationPageAllowed(channel, args)
    );
  if (
    channel === ONE_WINDOW_TOOL_OUTPUT_READ_CHANNEL ||
    channel === ONE_WINDOW_TOOL_OUTPUT_CANCEL_CHANNEL
  )
    return (
      (capabilities === undefined || capabilities.has('toolOutput')) &&
      oneWindowToolOutputAllowed(channel, args)
    );
  if (channel === ONE_WINDOW_VISUAL_READ_CHANNEL)
    return (
      (capabilities === undefined || capabilities.has('chatVisuals')) &&
      visualReadAllowed(args, isOwnWorktree)
    );
  if (channel === ONE_WINDOW_IMAGE_BLOCK_CHANNEL)
    return (
      (capabilities === undefined || capabilities.has('images')) &&
      imageBlockReadAllowed(args, isOwnWorktree)
    );
  if (channel === ONE_WINDOW_CHAT_COMMAND_CHANNEL)
    return oneWindowChatCommandAllowed(args, capabilities);
  if (ONE_WINDOW_ORGANIZE_CHANNELS.has(channel))
    return (
      (capabilities === undefined ||
        capabilities.has(organizeCapabilityFor(channel))) &&
      oneWindowOrganizeAllowed(channel, args)
    );
  const fields = ONE_WINDOW_REQUEST_FIELDS.get(channel);
  const requiredCapability = ONE_WINDOW_REQUEST_CAPABILITY[channel];
  if (
    capabilities !== undefined &&
    (requiredCapability === undefined || !capabilities.has(requiredCapability))
  )
    return false;
  const request = args[0];
  if (
    fields === undefined ||
    args.length !== 1 ||
    !isRecord(request) ||
    !onlyFields(request, fields)
  )
    return false;
  if (channel === ONE_WINDOW_APPROVAL_RESPOND_CHANNEL)
    return oneWindowApprovalResponseAllowed(request);
  if (channel === ONE_WINDOW_PLAN_WRITE_CHANNEL)
    return matchesShape(request, PLAN_APPROVAL_WRITE);
  if (channel === ONE_WINDOW_SUMMARY_REFRESH_CHANNEL && !isOwnWorktree(request))
    return false;
  const values = ONE_WINDOW_REQUEST_VALUES.get(channel);
  return (
    values !== undefined &&
    Object.entries(values).every(([field, kind]) =>
      fieldValueAllowed(kind, request[field]),
    )
  );
}

export function oneWindowSendAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  return (
    ONE_WINDOW_READ_CHANNELS.has(channel) &&
    oneWindowInvocationAllowed(channel, args)
  );
}

export function oneWindowChannelsFor(
  capabilities: readonly string[],
): ReadonlySet<string> {
  const channels = new Set<string>();
  for (const name of capabilities) {
    if (!isOneWindowCapability(name)) continue;
    for (const channel of ONE_WINDOW_CAPABILITY_CHANNELS[name])
      channels.add(channel);
  }
  return channels;
}

export function oneWindowControllerProfile(): NonNullable<
  HelloParams['controller']
> {
  return {
    kind: 'desktop',
    minVersion: DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION,
    mode: DESKTOP_ONE_WINDOW_MODE,
  };
}

const ONE_WINDOW_READ_CAPABILITIES: readonly OneWindowCapability[] = [
  'approvals',
  'chats',
  'composer',
  'sidebar',
];

export function oneWindowHostCapabilitySet(
  hello: HelloResult,
  local: RemoteVersion,
): ReadonlySet<OneWindowCapability> | null {
  const hostVersion = hello.version?.protocolVersion;
  if (
    hostVersion === undefined ||
    hostVersion < DESKTOP_ONE_WINDOW_MIN_PROTOCOL_VERSION
  )
    return null;
  const announced = hello.features?.oneWindow;
  if (announced !== undefined) {
    return new Set(announced.capabilities.filter(isOneWindowCapability));
  }
  return hostVersion === local.protocolVersion
    ? new Set(ONE_WINDOW_READ_CAPABILITIES)
    : null;
}

export function oneWindowHostChannels(
  hello: HelloResult,
  local: RemoteVersion,
): ReadonlySet<string> | null {
  const capabilities = oneWindowHostCapabilitySet(hello, local);
  if (!capabilities) return null;
  return oneWindowChannelsFor(Array.from(capabilities));
}
