import {
  BOT_TRIGGERS_DELIVER_CHANNEL,
  BotTriggerDeliverRequestSchema,
} from '../bots/bot-trigger-delivery';
import { SIDEBAR_ITEM_GROUP_COLORS } from '../canopy-core/sidebar-values';
import { APP_ADVISOR_PROJECT_ID, isBotProjectId } from '../chat-targets';
import {
  MESSAGING_CHANNEL_IDS,
  MESSAGING_CHANNELS,
} from '../messaging-channels/index';
import {
  WORKFLOW_WEBHOOK_COMPUTER_CHANNELS,
  WORKFLOW_WEBHOOK_COMPUTER_REQUEST_SCHEMAS,
  type WorkflowWebhookComputerChannel,
} from '../workflow-webhooks/index';
import type {
  HostedFirstPartyClient,
  HostedMessagingFirstPartyClient,
} from './security';
import type {
  RemoteCapabilityValues,
  RemoteOperationSelection,
} from './operation-channels';

export const HOSTED_TOOL_OPERATIONS = {
  queries: [
    'session.snapshot',
    'chat.history',
    'file.roots',
    'file.directory',
    'file.read',
    'plan.get',
    'diff.read',
  ],
  commands: ['worktree.create'],
  events: ['chat.message', 'session.snapshot-stale'],
} as const satisfies RemoteOperationSelection;

export const HOSTED_TOOL_CAPABILITIES: RemoteCapabilityValues = {
  worktreeCreation: true,
};

export const HOSTED_CHAT_COMMAND_CHANNEL = 'chat:command';

export const HOSTED_IDENTITY_CHANNEL = 'remote-control:install-id';

export const HOSTED_IPC_CHANNELS = {
  githubGetPrState: 'github:get-pr-state',
  providerUsageLimitsGet: 'provider-usage:limits-get',
  pipelinesListForWorktree: 'pipelines:list-for-worktree',
  pipelinesListWorktreeExecutions: 'pipelines:list-worktree-executions',
  pipelinesGetWorktreeExecution: 'pipelines:get-worktree-execution',
} as const;

export const HOSTED_CHAT_CANCEL_CHANNEL = 'chat:cancel';

export const HOSTED_WORK_ENTRY_CREATE_CHANNEL = 'work-entries:create';

export const HOSTED_FILE_READ_CHANNEL = 'file:read-content';

export const HOSTED_SLACK_TURN_STATUS_CHANNEL = 'app-advisor:slack-turn-status';

export const HOSTED_MESSAGING_TURN_STATUS_CHANNEL =
  'app-advisor:messaging-turn-status';

export const HOSTED_SLACK_RELEVANCE_CHANNEL = 'app-advisor:slack-relevance';

export const HOSTED_SLACK_RELEVANCE_TEXT_MAX = 4_000;

export interface HostedSlackRelevanceReply {
  readonly score: number | null;
}

export function parseHostedSlackRelevanceReply(
  value: unknown,
): HostedSlackRelevanceReply | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return null;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== 'score') return null;
  const score: unknown = Reflect.get(value, 'score');
  if (score === null) return { score: null };
  return typeof score === 'number' &&
    Number.isInteger(score) &&
    score >= 0 &&
    score <= 100
    ? { score }
    : null;
}

export const HOSTED_TASK_CHANNELS = {
  pluginCatalogList: 'plugin-catalog:list',
  homeListBranchTargets: 'home:list-branch-targets',
  worktreeActivityEntities: 'worktree:activity-entities',
  hookChangePause: 'hook:change-pause',
  chatQueueCancel: 'chat:queue-cancel',
  chatQueueEdit: 'chat:queue-edit',
  chatQueueForce: 'chat:queue-force',
  worktreeSetLabel: 'worktree:set-label',
  worktreeSetHidden: 'worktree:set-hidden',
  worktreeSetTrackedBaseBranch: 'worktree:set-tracked-base-branch',
  workEntriesUpdate: 'work-entries:update',
  sidebarItemGroupsCreate: 'sidebar-item-groups:create',
  sidebarItemGroupsMoveItem: 'sidebar-item-groups:move-item',
} as const;

export const HOSTED_ARCHIVE_CHANNELS = {
  worktreeArchive: 'worktree:archive',
  workspaceArchiveWorktree: 'workspace:archive-worktree',
  workEntriesDelete: 'work-entries:delete',
} as const;

export const HOSTED_DIRECT_CHANNELS: readonly string[] = [
  'activity:changed-files',
  HOSTED_CHAT_CANCEL_CHANNEL,
  HOSTED_IPC_CHANNELS.githubGetPrState,
  HOSTED_IPC_CHANNELS.providerUsageLimitsGet,
  HOSTED_IPC_CHANNELS.pipelinesGetWorktreeExecution,
  HOSTED_IPC_CHANNELS.pipelinesListForWorktree,
  HOSTED_IPC_CHANNELS.pipelinesListWorktreeExecutions,
  'tracked-plans:list',
  HOSTED_WORK_ENTRY_CREATE_CHANNEL,
  ...Object.values(HOSTED_TASK_CHANNELS),
  ...Object.values(HOSTED_ARCHIVE_CHANNELS),
  HOSTED_SLACK_TURN_STATUS_CHANNEL,
  HOSTED_MESSAGING_TURN_STATUS_CHANNEL,
  HOSTED_SLACK_RELEVANCE_CHANNEL,
  ...Object.values(WORKFLOW_WEBHOOK_COMPUTER_CHANNELS),
  BOT_TRIGGERS_DELIVER_CHANNEL,
];

const HOSTED_CHAT_ENVELOPE_FIELDS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'commandId',
  'projectId',
  'worktreeId',
  'command',
]);

export const HOSTED_CHAT_COMMAND_FIELDS: ReadonlyMap<
  string,
  ReadonlySet<string>
> = new Map([
  [
    'chat.create_tab',
    new Set(['type', 'tabId', 'model', 'planMode', 'pluginSelections']),
  ],
  [
    'chat.send_message',
    new Set(['type', 'chatId', 'userMessageId', 'text', 'model', 'planMode']),
  ],
  [
    'chat.answer_question',
    new Set(['type', 'chatId', 'questionId', 'answers']),
  ],
  [
    'chat.set_model',
    new Set(['type', 'tabId', 'model', 'providerType', 'executionHarness']),
  ],
  [
    'chat.patch_tab_settings',
    new Set(['type', 'tabId', 'patch', 'basedOnChatPlugins']),
  ],
  [
    'chat.steer_queued_message',
    new Set(['type', 'chatId', 'queuedMessageId', 'queuedMessageRevision']),
  ],
  ['chat.archive_tab', new Set(['type', 'tabId'])],
]);

export const HOSTED_TAB_PATCH_FIELDS: ReadonlySet<string> = new Set([
  'modelConfig',
  'planMode',
  'pluginSelections',
]);

const HOSTED_MODEL_CONFIG_FIELDS: ReadonlySet<string> = new Set([
  'thinkingLevel',
  'fastMode',
]);

const HOSTED_PLUGIN_SELECTION_FIELDS: ReadonlySet<string> = new Set([
  'collectionIds',
  'skillRefs',
  'pluginRefs',
  'mcpServerRefs',
]);

const HOSTED_ANSWER_FIELDS: ReadonlySet<string> = new Set([
  'questionId',
  'question',
  'selectedOptions',
  'freeformText',
]);

const HOSTED_CANCEL_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
  'chatId',
  'expectedUserMessageId',
]);

const MAX_ID_LENGTH = 256;
const MAX_TEXT_LENGTH = 200_000;
const MAX_ANSWERS = 16;
const MAX_SELECTED_OPTIONS = 64;
const MAX_SELECTION_ENTRIES = 100;
const MAX_NAME_LENGTH = 512;
const MAX_BRANCH_LENGTH = 256;
const MAX_TIMESTAMP_LENGTH = 64;
// eslint-disable-next-line no-control-regex -- matching control characters is the point.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === '[object Object]'
  );
}

function isId(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_ID_LENGTH
  );
}

function onlyFields(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

function hostedChatCommandAllowed(value: unknown): boolean {
  if (!isPlainRecord(value) || !onlyFields(value, HOSTED_CHAT_ENVELOPE_FIELDS))
    return false;
  if (
    value.schemaVersion !== 1 ||
    !isId(value.commandId) ||
    !isId(value.projectId) ||
    !isId(value.worktreeId)
  )
    return false;
  const command = value.command;
  if (!isPlainRecord(command) || typeof command.type !== 'string') return false;
  const fields = HOSTED_CHAT_COMMAND_FIELDS.get(command.type);
  if (fields === undefined || !onlyFields(command, fields)) return false;
  switch (command.type) {
    case 'chat.create_tab':
      return (
        isId(command.tabId) &&
        optionalId(command.model) &&
        optionalBoolean(command.planMode) &&
        (command.pluginSelections === undefined ||
          hostedPluginSelectionsAllowed(command.pluginSelections))
      );
    case 'chat.send_message':
      return (
        isId(command.chatId) &&
        isId(command.userMessageId) &&
        isBoundedText(command.text, 1) &&
        optionalId(command.model) &&
        optionalBoolean(command.planMode)
      );
    case 'chat.answer_question':
      return (
        isId(command.chatId) &&
        isId(command.questionId) &&
        isHostedAnswers(command.answers)
      );
    case 'chat.set_model':
      return (
        isId(command.tabId) &&
        isId(command.model) &&
        isId(command.providerType) &&
        optionalId(command.executionHarness)
      );
    case 'chat.patch_tab_settings':
      return (
        isId(command.tabId) &&
        hostedTabPatchAllowed(command.patch) &&
        isHostedPluginBase(command.basedOnChatPlugins, command.patch)
      );
    case 'chat.steer_queued_message':
      return (
        isId(command.chatId) &&
        isId(command.queuedMessageId) &&
        (command.queuedMessageRevision === undefined ||
          isNonNegativeInteger(command.queuedMessageRevision))
      );
    case 'chat.archive_tab':
      return isId(command.tabId);
    default:
      return false;
  }
}

function optionalId(value: unknown): boolean {
  return value === undefined || isId(value);
}

function optionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function isNonNegativeInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isBoundedName(value: unknown, maxLength: number): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    !CONTROL_CHARACTERS.test(value)
  );
}

export function isHostedName(value: unknown): boolean {
  return isBoundedName(value, MAX_NAME_LENGTH);
}

export function isHostedId(value: unknown): boolean {
  return isId(value);
}

function hasShape(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): value is Record<string, unknown> {
  return (
    isPlainRecord(value) &&
    onlyFields(value, new Set([...required, ...optional])) &&
    required.every((key) => value[key] !== undefined)
  );
}

function isIdList(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= MAX_SELECTION_ENTRIES &&
    value.every((entry) => isId(entry))
  );
}

function isRefList(value: unknown, first: string, second: string): boolean {
  return (
    Array.isArray(value) &&
    value.length <= MAX_SELECTION_ENTRIES &&
    value.every(
      (entry) =>
        hasShape(entry, [first, second]) &&
        isId(entry[first]) &&
        isId(entry[second]),
    )
  );
}

function hostedPluginSelectionsAllowed(value: unknown): boolean {
  return (
    hasShape(
      value,
      ['collectionIds', 'skillRefs', 'pluginRefs'],
      ['mcpServerRefs'],
    ) &&
    onlyFields(value, HOSTED_PLUGIN_SELECTION_FIELDS) &&
    isIdList(value.collectionIds) &&
    isRefList(value.skillRefs, 'sourceId', 'skillName') &&
    isRefList(value.pluginRefs, 'marketplaceId', 'pluginName') &&
    (value.mcpServerRefs === undefined ||
      isRefList(value.mcpServerRefs, 'serverId', 'configId'))
  );
}

export function isHostedPluginSelections(value: unknown): boolean {
  return hostedPluginSelectionsAllowed(value);
}

export function isHostedPluginBase(value: unknown, patch: unknown): boolean {
  if (value === undefined) return true;
  return (
    isPlainRecord(value) &&
    isPlainRecord(patch) &&
    patch.pluginSelections !== undefined &&
    onlyFields(value, new Set(['pluginSelections'])) &&
    (value.pluginSelections === undefined ||
      hostedPluginSelectionsAllowed(value.pluginSelections))
  );
}

function hostedTabPatchAllowed(patch: unknown): boolean {
  if (
    !isPlainRecord(patch) ||
    Object.keys(patch).length === 0 ||
    !onlyFields(patch, HOSTED_TAB_PATCH_FIELDS)
  )
    return false;
  if (patch.modelConfig !== undefined) {
    const config = patch.modelConfig;
    if (
      !isPlainRecord(config) ||
      Object.keys(config).length === 0 ||
      !onlyFields(config, HOSTED_MODEL_CONFIG_FIELDS) ||
      !optionalId(config.thinkingLevel) ||
      !optionalBoolean(config.fastMode)
    )
      return false;
  }
  return (
    optionalBoolean(patch.planMode) &&
    (patch.pluginSelections === undefined ||
      hostedPluginSelectionsAllowed(patch.pluginSelections))
  );
}

function isBoundedText(value: unknown, minLength: number): boolean {
  return (
    typeof value === 'string' &&
    value.length >= minLength &&
    value.length <= MAX_TEXT_LENGTH
  );
}

export function isHostedAnswers(value: unknown): boolean {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ANSWERS)
    return false;
  return value.every(
    (answer) =>
      isPlainRecord(answer) &&
      onlyFields(answer, HOSTED_ANSWER_FIELDS) &&
      (answer.questionId === undefined || isId(answer.questionId)) &&
      isBoundedText(answer.question, 1) &&
      Array.isArray(answer.selectedOptions) &&
      answer.selectedOptions.length <= MAX_SELECTED_OPTIONS &&
      answer.selectedOptions.every((option) => isBoundedText(option, 1)) &&
      (answer.freeformText === undefined ||
        isBoundedText(answer.freeformText, 0)),
  );
}

function hostedChatCancelAllowed(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    onlyFields(value, HOSTED_CANCEL_FIELDS) &&
    isId(value.projectId) &&
    isId(value.worktreeId) &&
    isId(value.chatId) &&
    isId(value.expectedUserMessageId)
  );
}

function hostedWorkEntryCreateAllowed(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    onlyFields(value, new Set(['projectId'])) &&
    isId(value.projectId)
  );
}

const HOSTED_FILE_READ_FIELDS: ReadonlySet<string> = new Set([
  'absolutePath',
  'workspaceTarget',
  'file',
]);

function hostedFileReadAllowed(value: unknown): boolean {
  if (
    !isPlainRecord(value) ||
    !onlyFields(value, HOSTED_FILE_READ_FIELDS) ||
    (value.absolutePath === undefined
      ? value.file === undefined
      : typeof value.absolutePath !== 'string')
  )
    return false;
  const target = value.workspaceTarget;
  if (
    !isPlainRecord(target) ||
    !onlyFields(target, new Set(['projectId', 'worktreeId'])) ||
    !isId(target.projectId) ||
    !isId(target.worktreeId)
  )
    return false;
  const file = value.file;
  return (
    file === undefined ||
    (isPlainRecord(file) &&
      onlyFields(file, new Set(['fileRootId', 'relativePath'])) &&
      isId(file.fileRootId) &&
      typeof file.relativePath === 'string')
  );
}

export function scopedFileReadAllowed(args: readonly unknown[]): boolean {
  return args.length === 1 && hostedFileReadAllowed(args[0]);
}

function hostedQueueEntryAllowed(
  value: unknown,
  extra: readonly string[] = [],
): boolean {
  return (
    hasShape(value, [
      'projectId',
      'worktreeId',
      'chatId',
      'entryId',
      ...extra,
    ]) &&
    isId(value.projectId) &&
    isId(value.worktreeId) &&
    isId(value.chatId) &&
    isId(value.entryId)
  );
}

function hostedHookPauseAllowed(value: unknown): boolean {
  if (
    !hasShape(value, ['projectId', 'worktreeId', 'kind'], ['hookKey', 'all']) ||
    !isId(value.projectId) ||
    !isId(value.worktreeId) ||
    (value.kind !== 'pause' && value.kind !== 'resume')
  )
    return false;
  if (value.hookKey !== undefined)
    return value.all === undefined && isId(value.hookKey);
  return value.all === true;
}

export function isHostedBranchName(value: unknown): boolean {
  if (!isBoundedName(value, MAX_BRANCH_LENGTH) || typeof value !== 'string')
    return false;
  return (
    !value.startsWith('-') &&
    value !== '@' &&
    value !== 'HEAD' &&
    !/[\s~^:?*[\\]/.test(value) &&
    !value.includes('..') &&
    !value.includes('@{') &&
    !value.includes('//') &&
    !value.startsWith('/') &&
    !value.endsWith('/') &&
    !value.endsWith('.') &&
    value
      .split('/')
      .every((part) => !part.startsWith('.') && !part.endsWith('.lock'))
  );
}

function isWorkspaceScope(value: unknown): boolean {
  return hasShape(value, ['workspaceLocalId']) && isId(value.workspaceLocalId);
}

function isGroupColor(value: unknown): boolean {
  return SIDEBAR_ITEM_GROUP_COLORS.some((color) => color === value);
}

const HOSTED_TASK_CHANNEL_NAMES: ReadonlySet<string> = new Set([
  ...Object.values(HOSTED_TASK_CHANNELS),
  ...Object.values(HOSTED_ARCHIVE_CHANNELS),
]);

function isHostedTimestamp(value: unknown): boolean {
  return isBoundedName(value, MAX_TIMESTAMP_LENGTH);
}

export function isHostedExpectedCreatedAt(value: unknown): boolean {
  return isHostedTimestamp(value);
}

function hostedWorktreeArchiveAllowed(
  value: unknown,
  scopeKey: 'projectId' | 'workspaceId',
): boolean {
  return (
    hasShape(
      value,
      [scopeKey, 'worktreeId', 'lockAfterArchive', 'deleteBranch'],
      ['expectedCreatedAt'],
    ) &&
    isId(value[scopeKey]) &&
    isId(value.worktreeId) &&
    value.lockAfterArchive === true &&
    value.deleteBranch === false &&
    (value.expectedCreatedAt === undefined ||
      isHostedTimestamp(value.expectedCreatedAt))
  );
}

function hostedTaskChannelAllowed(
  channel: string,
  args: readonly unknown[],
): boolean | undefined {
  const isTaskChannel = HOSTED_TASK_CHANNEL_NAMES.has(channel);
  if (args.length !== 1) return isTaskChannel ? false : undefined;
  const value = args[0];
  switch (channel) {
    case HOSTED_TASK_CHANNELS.pluginCatalogList:
      return hasShape(value, ['projectId']) && isId(value.projectId);
    case HOSTED_TASK_CHANNELS.homeListBranchTargets:
      return hasShape(value, ['workspaceId']) && isId(value.workspaceId);
    case HOSTED_TASK_CHANNELS.worktreeActivityEntities:
      return (
        hasShape(value, ['projectId', 'worktreeId']) &&
        isId(value.projectId) &&
        isId(value.worktreeId)
      );
    case HOSTED_TASK_CHANNELS.hookChangePause:
      return hostedHookPauseAllowed(value);
    case HOSTED_TASK_CHANNELS.chatQueueCancel:
    case HOSTED_TASK_CHANNELS.chatQueueForce:
      return hostedQueueEntryAllowed(value);
    case HOSTED_TASK_CHANNELS.chatQueueEdit:
      return (
        hostedQueueEntryAllowed(value, ['text']) &&
        isPlainRecord(value) &&
        isBoundedText(value.text, 1)
      );
    case HOSTED_TASK_CHANNELS.worktreeSetLabel:
      return (
        hasShape(value, ['projectId', 'worktreeId'], ['label']) &&
        isId(value.projectId) &&
        isId(value.worktreeId) &&
        (value.label === undefined ||
          isBoundedName(value.label, MAX_NAME_LENGTH))
      );
    case HOSTED_TASK_CHANNELS.worktreeSetHidden:
      return (
        hasShape(value, ['projectId', 'worktreeId', 'hidden']) &&
        isId(value.projectId) &&
        isId(value.worktreeId) &&
        typeof value.hidden === 'boolean'
      );
    case HOSTED_TASK_CHANNELS.worktreeSetTrackedBaseBranch:
      return (
        hasShape(value, ['workspaceId', 'worktreeId', 'baseBranch']) &&
        isId(value.workspaceId) &&
        isId(value.worktreeId) &&
        isHostedBranchName(value.baseBranch)
      );
    case HOSTED_TASK_CHANNELS.workEntriesUpdate:
      return (
        isPlainRecord(value) &&
        onlyFields(value, new Set(['projectId', 'entryId', 'title'])) &&
        'title' in value &&
        isId(value.projectId) &&
        isId(value.entryId) &&
        (value.title === null || isBoundedName(value.title, MAX_NAME_LENGTH))
      );
    case HOSTED_TASK_CHANNELS.sidebarItemGroupsCreate:
      return (
        hasShape(value, ['scope', 'itemId', 'name'], ['color']) &&
        isWorkspaceScope(value.scope) &&
        isId(value.itemId) &&
        isBoundedName(value.name, MAX_NAME_LENGTH) &&
        typeof value.name === 'string' &&
        value.name.trim().length > 0 &&
        (value.color === undefined || isGroupColor(value.color))
      );
    case HOSTED_TASK_CHANNELS.sidebarItemGroupsMoveItem:
      return (
        isPlainRecord(value) &&
        onlyFields(value, new Set(['scope', 'itemId', 'groupId'])) &&
        'groupId' in value &&
        isWorkspaceScope(value.scope) &&
        isId(value.itemId) &&
        (value.groupId === null ||
          (isId(value.groupId) &&
            typeof value.groupId === 'string' &&
            value.groupId.startsWith('grp-')))
      );
    case HOSTED_ARCHIVE_CHANNELS.worktreeArchive:
      return hostedWorktreeArchiveAllowed(value, 'projectId');
    case HOSTED_ARCHIVE_CHANNELS.workspaceArchiveWorktree:
      return hostedWorktreeArchiveAllowed(value, 'workspaceId');
    case HOSTED_ARCHIVE_CHANNELS.workEntriesDelete:
      return (
        hasShape(value, ['projectId', 'entryId', 'lockAfterArchive']) &&
        isId(value.projectId) &&
        isId(value.entryId) &&
        value.lockAfterArchive === true
      );
    default:
      return isTaskChannel ? false : undefined;
  }
}

const PROJECT_ARGUMENT_KEYS: ReadonlySet<string> = new Set([
  'projectId',
  'workspaceId',
  'workspaceLocalId',
]);

const MAX_PROJECT_SCAN_DEPTH = 8;

function namesBotProject(value: unknown, depth: number): boolean {
  if (typeof value !== 'object' || value === null) return false;
  if (depth > MAX_PROJECT_SCAN_DEPTH) return true;
  const entries = Array.isArray(value)
    ? value.map((item): [string, unknown] => ['', item])
    : Object.entries(value);
  return entries.some(
    ([key, item]) =>
      (PROJECT_ARGUMENT_KEYS.has(key) &&
        typeof item === 'string' &&
        isBotProjectId(item)) ||
      namesBotProject(item, depth + 1),
  );
}

export const HOSTED_TRANSCRIPT_PAGE_CHANNEL = 'chat:get-transcript-page';

export const HOSTED_SLACK_CONVERSATIONS_TARGET =
  MESSAGING_CHANNELS.slack.conversationsTarget;

export const HOSTED_SLACK_TURN_STATES = [
  'not_found',
  'queued',
  'running',
  'waiting_on_user',
  'completed',
  'failed',
  'cancelled',
] as const;
export type HostedSlackTurnState = (typeof HOSTED_SLACK_TURN_STATES)[number];

export interface HostedSlackTurnStatus {
  readonly state: HostedSlackTurnState;
  readonly worktreeId?: string;
  readonly closed?: true;
  readonly watchers?: HostedSlackTurnWatchers;
  readonly agent?: HostedSlackTurnAgent;
  readonly agentImageUrl?: string;
  readonly replying?: true;
}

export interface HostedSlackTurnAgent {
  readonly kind: 'bot';
  readonly name: string;
}

const HOSTED_SLACK_TURN_AGENT_NAME_MAX = 200;

function parseHostedSlackTurnAgent(
  value: unknown,
): HostedSlackTurnAgent | null {
  if (!isPlainRecord(value)) return null;
  if (
    Object.keys(value).length !== 2 ||
    value.kind !== 'bot' ||
    typeof value.name !== 'string'
  )
    return null;
  const name = value.name.trim();
  if (name === '' || name.length > HOSTED_SLACK_TURN_AGENT_NAME_MAX)
    return null;
  return { kind: 'bot', name };
}

const HOSTED_SLACK_TURN_AGENT_IMAGE_URL_MAX = 2_048;

function parseAgentImageUrl(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    value.length > HOSTED_SLACK_TURN_AGENT_IMAGE_URL_MAX
  )
    return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.protocol === 'https:' ? value : null;
}

function withAgent(
  value: unknown,
  imageUrl: unknown,
): {
  readonly agent?: HostedSlackTurnAgent;
  readonly agentImageUrl?: string;
} {
  const agent = value === undefined ? null : parseHostedSlackTurnAgent(value);
  if (value !== undefined && agent === null) return {};
  const agentImageUrl = parseAgentImageUrl(imageUrl);
  return {
    ...(agent === null ? {} : { agent }),
    ...(agentImageUrl === null ? {} : { agentImageUrl }),
  };
}

export interface HostedSlackTurnWatchers {
  readonly armedThisTurn: boolean;
  readonly pending: boolean;
}

function parseHostedSlackTurnWatchers(
  value: unknown,
): HostedSlackTurnWatchers | null {
  if (!isPlainRecord(value)) return null;
  const keys = Object.keys(value);
  if (
    keys.length !== 2 ||
    typeof value.armedThisTurn !== 'boolean' ||
    typeof value.pending !== 'boolean'
  ) {
    return null;
  }
  return { armedThisTurn: value.armedThisTurn, pending: value.pending };
}

export function parseHostedSlackTurnStatus(
  value: unknown,
): HostedSlackTurnStatus | null {
  if (!isPlainRecord(value)) return null;
  const state = HOSTED_SLACK_TURN_STATES.find(
    (candidate) => candidate === value.state,
  );
  if (state === undefined) return null;
  if (value.worktreeId !== undefined && !isId(value.worktreeId)) return null;
  if (value.closed !== undefined && value.closed !== true) return null;
  return {
    state,
    ...(typeof value.worktreeId === 'string'
      ? { worktreeId: value.worktreeId }
      : {}),
    ...(value.closed === true ? { closed: true } : {}),
    ...withWatchers(value.watchers),
    ...withAgent(value.agent, value.agentImageUrl),
    ...(value.replying === true ? { replying: true } : {}),
  };
}

function withWatchers(value: unknown): {
  readonly watchers?: HostedSlackTurnWatchers;
} {
  const watchers = parseHostedSlackTurnWatchers(value);
  return watchers === null ? {} : { watchers };
}

export interface HostedInvocationProfile {
  readonly firstPartyClient?: HostedFirstPartyClient;
}

const RESERVED_CONVERSATIONS_TARGETS: ReadonlySet<string> = new Set(
  MESSAGING_CHANNEL_IDS.map((id) => MESSAGING_CHANNELS[id].conversationsTarget),
);

function hostedSlackThreadAllowed(value: unknown, ambient: boolean): boolean {
  const thread = parseHostedSlackThread(value);
  return thread !== null && !(ambient && thread.source !== undefined);
}

function messagingOrchestratorCallAllowed(
  client: HostedMessagingFirstPartyClient,
  turnStatusChannels: ReadonlySet<string>,
  channel: string,
  args: readonly unknown[],
): boolean {
  if (args.length !== 1) return false;
  const value = args[0];
  if (turnStatusChannels.has(channel))
    return (
      hasShape(value, ['chatId', 'userMessageId']) &&
      isId(value.chatId) &&
      isId(value.userMessageId)
    );
  if (channel === HOSTED_SLACK_RELEVANCE_CHANNEL)
    return (
      client === 'slack' &&
      hasShape(value, ['text']) &&
      typeof value.text === 'string' &&
      value.text.length >= 1 &&
      value.text.length <= HOSTED_SLACK_RELEVANCE_TEXT_MAX
    );
  switch (channel) {
    case HOSTED_CHAT_COMMAND_CHANNEL: {
      if (
        !hasShape(value, [
          'schemaVersion',
          'commandId',
          'projectId',
          'worktreeId',
          'command',
        ]) ||
        value.schemaVersion !== 1 ||
        !isId(value.commandId) ||
        value.projectId !== APP_ADVISOR_PROJECT_ID ||
        value.worktreeId !== MESSAGING_CHANNELS[client].conversationsTarget
      )
        return false;
      const command = value.command;
      return (
        hasShape(
          command,
          ['type', 'chatId', 'userMessageId', 'text'],
          client === 'slack' ? ['turn', 'thread'] : [],
        ) &&
        command.type === 'chat.send_message' &&
        isId(command.chatId) &&
        isId(command.userMessageId) &&
        isBoundedText(command.text, 1) &&
        (command.turn === undefined ||
          command.turn === HOSTED_SLACK_AMBIENT_TURN) &&
        (command.thread === undefined ||
          hostedSlackThreadAllowed(command.thread, command.turn !== undefined))
      );
    }
    case HOSTED_TRANSCRIPT_PAGE_CHANNEL:
      return (
        hasShape(
          value,
          ['projectId', 'worktreeId', 'chatId'],
          ['before', 'transcriptRevision'],
        ) &&
        value.projectId === APP_ADVISOR_PROJECT_ID &&
        typeof value.worktreeId === 'string' &&
        !RESERVED_CONVERSATIONS_TARGETS.has(value.worktreeId) &&
        isId(value.worktreeId) &&
        isId(value.chatId) &&
        (value.before === undefined || isNonNegativeInteger(value.before)) &&
        (value.transcriptRevision === undefined ||
          isNonNegativeInteger(value.transcriptRevision))
      );
    default:
      return false;
  }
}

const WORKFLOW_WEBHOOK_CHANNEL_SET: ReadonlySet<string> = new Set(
  Object.values(WORKFLOW_WEBHOOK_COMPUTER_CHANNELS),
);

function isWorkflowWebhookComputerChannel(
  channel: string,
): channel is WorkflowWebhookComputerChannel {
  return WORKFLOW_WEBHOOK_CHANNEL_SET.has(channel);
}

function workflowWebhookCallAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  if (args.length !== 1 || !isWorkflowWebhookComputerChannel(channel))
    return false;
  return WORKFLOW_WEBHOOK_COMPUTER_REQUEST_SCHEMAS[channel].safeParse(args[0])
    .success;
}

function botTriggersCallAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  return (
    channel === BOT_TRIGGERS_DELIVER_CHANNEL &&
    args.length === 1 &&
    BotTriggerDeliverRequestSchema.safeParse(args[0]).success
  );
}

const SLACK_TURN_STATUS_CHANNELS: ReadonlySet<string> = new Set([
  HOSTED_SLACK_TURN_STATUS_CHANNEL,
  HOSTED_MESSAGING_TURN_STATUS_CHANNEL,
]);

const MESSAGING_TURN_STATUS_CHANNELS: ReadonlySet<string> = new Set([
  HOSTED_MESSAGING_TURN_STATUS_CHANNEL,
]);

function firstPartyCallAllowed(
  client: HostedFirstPartyClient,
  channel: string,
  args: readonly unknown[],
): boolean {
  switch (client) {
    case 'slack':
      return messagingOrchestratorCallAllowed(
        client,
        SLACK_TURN_STATUS_CHANNELS,
        channel,
        args,
      );
    case 'telegram':
    case 'discord':
    case 'webhook':
      return messagingOrchestratorCallAllowed(
        client,
        MESSAGING_TURN_STATUS_CHANNELS,
        channel,
        args,
      );
    case 'webhook-workflow':
      return workflowWebhookCallAllowed(channel, args);
    case 'linear':
      return false;
    case 'bot-triggers':
      return botTriggersCallAllowed(channel, args);
    default: {
      const unreviewed: never = client;
      void unreviewed;
      return false;
    }
  }
}

export function hostedInvocationAllowed(
  channel: string,
  args: readonly unknown[],
  profile: HostedInvocationProfile = {},
): boolean {
  if (profile.firstPartyClient !== undefined)
    return firstPartyCallAllowed(profile.firstPartyClient, channel, args);
  if (namesBotProject(args, 0)) return false;
  if (isWorkflowWebhookComputerChannel(channel)) return false;
  if (channel === BOT_TRIGGERS_DELIVER_CHANNEL) return false;
  switch (channel) {
    case HOSTED_SLACK_TURN_STATUS_CHANNEL:
    case HOSTED_MESSAGING_TURN_STATUS_CHANNEL:
    case HOSTED_SLACK_RELEVANCE_CHANNEL:
      return false;
    case HOSTED_IPC_CHANNELS.providerUsageLimitsGet:
      return (
        args.length === 1 &&
        isPlainRecord(args[0]) &&
        Object.keys(args[0]).length === 0
      );
    case HOSTED_CHAT_COMMAND_CHANNEL:
      return args.length === 1 && hostedChatCommandAllowed(args[0]);
    case HOSTED_CHAT_CANCEL_CHANNEL:
      return args.length === 1 && hostedChatCancelAllowed(args[0]);
    case HOSTED_WORK_ENTRY_CREATE_CHANNEL:
      return args.length === 1 && hostedWorkEntryCreateAllowed(args[0]);
    case HOSTED_FILE_READ_CHANNEL:
      return args.length === 1 && hostedFileReadAllowed(args[0]);
    default:
      return hostedTaskChannelAllowed(channel, args) ?? true;
  }
}

export const HOSTED_FORBIDDEN_CHANNEL_PATTERNS: readonly RegExp[] = [
  /^terminal:/,
  /respond-to-approval/,
  /approval/,
  /secret/,
  /permission/,
  /delete/,
  /archive/,
  /discard/,
  /remove/,
  /force/,
  /merge/,
  /push/,
  /uninstall/,
  /:stop/,
  /kill/,
];

export const HOSTED_FORBIDDEN_PATTERN_EXEMPTIONS: ReadonlyMap<string, string> =
  new Map([
    [
      HOSTED_TASK_CHANNELS.chatQueueForce,
      'Sends one named queued message now, interrupting whichever turn is running: unlike hosted chat:cancel it names no turn, and the entry may be one the person queued. It deletes and force-pushes nothing, and the sign-off on task_chat_queue_update accepts the interrupt (CAN-7445).',
    ],
    [
      HOSTED_ARCHIVE_CHANNELS.workEntriesDelete,
      'Archives one no-repository task as locked and restorable: the argument policy requires lockAfterArchive: true, so the unlocked Delete path is refused, and the task_delete sign-off confirms the archive (CAN-7446).',
    ],
    [
      HOSTED_ARCHIVE_CHANNELS.workspaceArchiveWorktree,
      "Archives one multi-repo task's worktree as locked and restorable: lockAfterArchive must be true and deleteBranch false, so no branch is deleted and the Delete path is refused; no host path or remaining-order key is accepted (CAN-7446).",
    ],
    [
      HOSTED_ARCHIVE_CHANNELS.worktreeArchive,
      "Archives one single-repo task's worktree as locked and restorable: lockAfterArchive must be true and deleteBranch false, so no branch is deleted and the Delete path is refused; no repoPath, typed refusal or remaining-order key is accepted (CAN-7446).",
    ],
  ]);

export const HOSTED_SLACK_REQUESTS_OFF_REFUSAL =
  "This computer isn't listening for Slack mentions. Turn it on in Settings → Integrations on this computer.";

export const HOSTED_SLACK_REQUESTS_UNAVAILABLE_REFUSAL =
  "This computer isn't listening for Slack mentions yet.";

export const HOSTED_MESSAGING_REQUESTS_OFF_REFUSALS: Readonly<
  Record<HostedMessagingFirstPartyClient, string>
> = {
  slack: HOSTED_SLACK_REQUESTS_OFF_REFUSAL,
  telegram:
    "This computer isn't listening for Telegram messages. Turn it on in Settings → Connections on this computer.",
  discord:
    "This computer isn't listening for Discord messages. Turn it on in Settings → Connections on this computer.",
  webhook:
    "This computer isn't listening for webhook messages. Turn it on in Settings → Connections on this computer.",
};

export const HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS: Readonly<
  Record<HostedMessagingFirstPartyClient, string>
> = {
  slack: HOSTED_SLACK_REQUESTS_UNAVAILABLE_REFUSAL,
  telegram: "This computer isn't listening for Telegram messages yet.",
  discord: "This computer isn't listening for Discord messages yet.",
  webhook: "This computer isn't listening for webhook messages yet.",
};

export const SLACK_ROUTING_UPDATE_REFUSAL =
  'Update this app to route Slack messages.';

export const SLACK_THREAD_REMOVED_REFUSAL =
  "This Slack thread's chat was removed from this computer.";

export const SLACK_THREAD_PRIMARY_UNAVAILABLE_REFUSAL =
  "This Slack thread's chat is in the Primary chat, which isn't available on this computer now.";

export const SLACK_THREAD_JUST_CLOSED_REFUSAL =
  "This Slack thread's chat just closed. Send the message again.";

export const SLACK_THREAD_TOO_LONG_REFUSAL =
  "This Slack thread's chat is too long to check for a repeated message.";

export const HOSTED_CHAT_BUSY_REFUSAL =
  'This chat is running a turn. Send your message again when it finishes.';

export const HOSTED_BACKGROUND_WORK_REFUSAL =
  'This chat runs background work, which has to end first.';

export const HOSTED_BOT_STILL_WORKING_REFUSAL =
  'This Bot is still working. Send your message when it finishes.';

export const HOSTED_AGENT_SEND_UNQUEUED_REFUSAL =
  'An agent send to a chat whose turn is running is not queued by this core yet.';

export const HOSTED_SLACK_AMBIENT_TURN = 'ambient';

export const HOSTED_SLACK_THREAD_MESSAGE_MAX = 12_000;

export interface HostedSlackThreadSource {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly message?: string;
}

export interface HostedSlackThread {
  readonly botId: string;
  readonly source?: HostedSlackThreadSource;
}

export function parseHostedSlackThread(
  value: unknown,
): HostedSlackThread | null {
  if (!hasShape(value, ['botId'], ['source'])) return null;
  const { botId, source } = value;
  if (typeof botId !== 'string' || !isId(botId)) return null;
  if (source === undefined) return { botId };
  if (!hasShape(source, ['projectId', 'worktreeId', 'chatId'], ['message']))
    return null;
  const { projectId, worktreeId, chatId, message } = source;
  if (
    typeof projectId !== 'string' ||
    !isId(projectId) ||
    typeof worktreeId !== 'string' ||
    !isId(worktreeId) ||
    typeof chatId !== 'string' ||
    !isId(chatId)
  )
    return null;
  if (message === undefined)
    return { botId, source: { projectId, worktreeId, chatId } };
  if (
    typeof message !== 'string' ||
    message.length === 0 ||
    message.length > HOSTED_SLACK_THREAD_MESSAGE_MAX
  )
    return null;
  return { botId, source: { projectId, worktreeId, chatId, message } };
}

export const SLACK_AMBIENT_MESSAGE_ID_PREFIX = 'ambient-';

export function isSlackAmbientMessageId(
  messageId: string | undefined,
): boolean {
  return (
    messageId !== undefined &&
    messageId.startsWith(SLACK_AMBIENT_MESSAGE_ID_PREFIX)
  );
}

export const SLACK_AMBIENT_UNAVAILABLE_REFUSAL =
  "This computer can't answer Slack messages from other people.";

export const SLACK_NO_REPLY_MARKER = '[[no-reply-needed]]';

export const SLACK_FOLLOW_UP_NOTE_PREFIX = '[Slack follow-up:';

export const TELEGRAM_NOTE_PREFIX = '[Telegram ';

export const SLACK_OWNER_MENTION_TOKEN = '[[owner]]';

export const SLACK_STATUS_MARKERS = {
  progress: '[[status]]',
  blocked: '[[status:blocked]]',
  done: '[[status:done]]',
} as const;
