/**
 * What hosted agents (the web MCP Remote Control tools, CAN-5985) may do on a
 * paired computer, reviewed by effect.
 *
 * {@link HOSTED_CONTROLLER_CHANNELS} in `./channels` is the host's allowlist.
 * It is exactly the channels reachable from the operations below (derived with
 * `deriveRemoteIpcChannels`), the hosted chat dispatch, the channels the
 * hosted tools call directly ({@link HOSTED_DIRECT_CHANNELS}) and the
 * post-pairing identity read; the hosted allowlist golden holds them equal.
 * Adding a hosted tool operation therefore means reviewing its channels here
 * first.
 *
 * Effects the hosted profile must never reach: terminals, approval answers
 * (tool approval, permission, plan review, secret input), and destructive work
 * (delete, archive, discard, remove, force push, merge), with one reviewed
 * exception (CAN-7446): a locked, restorable archive of a task or chat that
 * keeps the task's branch ({@link HOSTED_ARCHIVE_CHANNELS} and
 * `chat.archive_tab`). No hosted call may
 * name a Bot project such as the Orchestrator (CAN-7604). Generic or
 * argument-sensitive channels also have an argument policy on the host
 * ({@link hostedInvocationAllowed}): `chat:command` may only start chats,
 * send messages, answer ordinary questions, set a chat's model, change the
 * reviewed chat settings and steer a queued message; `chat:cancel` must name
 * the exact turn it stops; `work-entries:create` takes only its project;
 * `file:read-content` reads only inside one worktree's roots; and every
 * channel in {@link HOSTED_DIRECT_CHANNELS} added by CAN-7445 or CAN-7446
 * takes exactly its reviewed argument shape.
 */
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

/** `CanopyClient` operations the hosted tools call over a direct session. */
export const HOSTED_TOOL_OPERATIONS = {
  queries: [
    'session.snapshot',
    'chat.history',
    'file.roots',
    'file.directory',
    'file.read',
    'plan.get',
    // One file's diff (`activity:file-diff`); `task_diff_get` composes the
    // worktree diff from these.
    'diff.read',
  ],
  commands: ['worktree.create'],
  events: ['chat.message', 'session.snapshot-stale'],
} as const satisfies RemoteOperationSelection;

/**
 * The capabilities the hosted client reports. Every other capability is off,
 * so gated branches (branching a worktree with its open tabs, file writes,
 * terminals) stay unreachable.
 */
export const HOSTED_TOOL_CAPABILITIES: RemoteCapabilityValues = {
  worktreeCreation: true,
};

/**
 * Hosted chat operations outside the CanopyClient manifest: starting a chat,
 * sending it a message and answering its ordinary question. All travel on
 * `chat:command`, whose arguments the host checks with
 * {@link hostedInvocationAllowed}. The host serves a hosted session's
 * `chat:command` itself and stamps the agent attribution on sends and answers;
 * the controller never supplies it.
 */
export const HOSTED_CHAT_COMMAND_CHANNEL = 'chat:command';

/** The post-pairing identity read (`remote-control:install-id`). */
export const HOSTED_IDENTITY_CHANNEL = 'remote-control:install-id';

/**
 * Read-only desktop channels added for hosted controllers (CAN-5985). Each
 * serves the read the Portal command of the same purpose runs, addressed by
 * project and worktree IDs only (never a host path). The desktop catalogs
 * (`IPC_CHANNELS`, `PIPELINE_CHANNELS`) hold the same values; the host
 * authorization golden keeps them equal.
 */
export const HOSTED_IPC_CHANNELS = {
  /** One worktree's pull request status (`portal.pr` state refresh). */
  githubGetPrState: 'github:get-pr-state',
  /** Cached provider-usage limits; accepts only one empty object. */
  providerUsageLimitsGet: 'provider-usage:limits-get',
  /** One worktree's pipelines (`portal.pipeline.list`). */
  pipelinesListForWorktree: 'pipelines:list-for-worktree',
  /** One worktree's pipeline runs (`portal.pipeline.execution_list`). */
  pipelinesListWorktreeExecutions: 'pipelines:list-worktree-executions',
  /** One run, held to its worktree (`portal.pipeline.execution.get`). */
  pipelinesGetWorktreeExecution: 'pipelines:get-worktree-execution',
} as const;

/** `chat:cancel`, which a hosted controller may use only for one exact turn. */
export const HOSTED_CHAT_CANCEL_CHANNEL = 'chat:cancel';

/** `work-entries:create`, the first half of a no-repository task. */
export const HOSTED_WORK_ENTRY_CREATE_CHANNEL = 'work-entries:create';

/** A file read, held to one worktree's roots by {@link hostedInvocationAllowed}. */
export const HOSTED_FILE_READ_CHANNEL = 'file:read-content';

/**
 * A Slack session's read of one Orchestrator message's turn (CAN-7604),
 * served by the computer itself for Slack sessions only: whether the turn
 * started by `userMessageId` is queued, running, waiting on the person, or
 * settled. Takes exactly `{ chatId, userMessageId }`.
 */
export const HOSTED_SLACK_TURN_STATUS_CHANNEL = 'app-advisor:slack-turn-status';

/**
 * The channel-neutral twin of {@link HOSTED_SLACK_TURN_STATUS_CHANNEL}
 * (CAN-9004): the same `{ chatId, userMessageId }` read and the same reply,
 * for any messaging channel's session, read in that channel's own
 * conversations entries. A Slack session may use either name; the web keeps
 * the Slack name for Slack, which every desktop since CAN-7604 answers. Every
 * other channel uses this one: a desktop that accepted that channel's
 * delegation knows the channel, so it serves this read.
 */
export const HOSTED_MESSAGING_TURN_STATUS_CHANNEL =
  'app-advisor:messaging-turn-status';

/**
 * A Slack session's relevance check (CAN-9803): how relevant an untagged
 * Slack post is to this computer's owner, scored 0 to 100 by the computer's
 * background helper model against its own interest profile. Served by the
 * computer itself for Slack sessions only, never through the bridge. Takes
 * exactly `{ text }`, the post as data; answers
 * {@link HostedSlackRelevanceReply}.
 */
export const HOSTED_SLACK_RELEVANCE_CHANNEL = 'app-advisor:slack-relevance';

/** The longest post text a relevance check takes. */
export const HOSTED_SLACK_RELEVANCE_TEXT_MAX = 4_000;

/**
 * A relevance check's answer: a whole-number score from 0 to 100, or null
 * when this computer can't score (Slack listening off, the helper model
 * blocked or failed, or an Orchestrator that can't hold an ambient turn).
 */
export interface HostedSlackRelevanceReply {
  readonly score: number | null;
}

/** A relevance answer, or null when it isn't one. */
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

/**
 * Channels the hosted Tasks tools reach for CAN-7445, each with an exact
 * argument policy in {@link hostedInvocationAllowed}. `workEntriesUpdate` and
 * `worktreeSetTrackedBaseBranch` are not in the protocol's
 * `REMOTE_IPC_CHANNELS`; the desktop's `IPC_CHANNELS` holds the same values,
 * and the host authorization golden keeps them equal.
 */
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

/**
 * Channels the hosted `task_delete` tool reaches for CAN-7446, each with an
 * exact argument policy in {@link hostedInvocationAllowed}: only a locked,
 * restorable archive that keeps the task's branch. The Delete path
 * (`lockAfterArchive` absent or false), branch deletion, host paths and the
 * remaining-order keys are refused. The desktop's `IPC_CHANNELS` holds the
 * same values, and the host authorization golden keeps them equal.
 */
export const HOSTED_ARCHIVE_CHANNELS = {
  worktreeArchive: 'worktree:archive',
  workspaceArchiveWorktree: 'workspace:archive-worktree',
  workEntriesDelete: 'work-entries:delete',
} as const;

/**
 * Channels the hosted tools call directly, outside the CanopyClient manifest,
 * each with one reviewed effect:
 *
 * - `activity:changed-files`: read a worktree's changed files (`task_diff_get`).
 * - `tracked-plans:list`: read a worktree's plans (`plan_list`).
 * - {@link HOSTED_IPC_CHANNELS}: read pull request status, pipelines and runs.
 * - `provider-usage:limits-get`: read the cached provider limits snapshot.
 * - `chat:cancel`: stop one exact turn the agent names, never another
 *   (`task_cancel`); argument checked on the host.
 * - `work-entries:create`: add an empty work entry for a no-repository task,
 *   the additive create `task_create` already confirms; argument checked.
 *
 * CAN-7445 (Tasks tools on a connected computer; every one argument checked):
 *
 * - `plugin-catalog:list`: read the computer's plugin, skill, collection and
 *   MCP server catalog (`task_chat_plugins_list`, plugin resolution).
 * - `home:list-branch-targets`: read a workspace's branches
 *   (`task_create_ref_list`). The read may contact the remote once to resolve
 *   the default branch.
 * - `worktree:activity-entities`: read a worktree's hooks and other activity
 *   entities (`task_hook_list`).
 * - `hook:change-pause`: pause or resume one named hook, or all of a
 *   worktree's hooks (`task_hook_pause_set`).
 * - `chat:queue-cancel`: remove one queued message the agent names; the
 *   message is not sent (`task_chat_queue_update`).
 * - `chat:queue-edit`: replace one queued message's text. The hosted edit
 *   carries no attachment or file reference fields, and the computer clears
 *   them when they are omitted, so the tool refuses an entry that has any.
 * - `chat:queue-force`: send one queued message now, interrupting the running
 *   turn. Unlike hosted `chat:cancel`, it names no turn, so it interrupts
 *   whichever turn runs, and the entry may be one the person queued; it
 *   deletes and pushes nothing. Reviewed exemption from `/force/` in
 *   {@link HOSTED_FORBIDDEN_PATTERN_EXEMPTIONS}.
 * - `worktree:set-label`, `worktree:set-hidden`: rename or hide a task's
 *   worktree in the sidebar (`task_update`).
 * - `worktree:set-tracked-base-branch`: change the branch a task's diff and
 *   pull request compare against; no checkout or git write.
 * - `work-entries:update`: rename a no-repository task; nothing else.
 * - `sidebar-item-groups:create`: add a named sidebar group holding one
 *   sidebar item.
 * - `sidebar-item-groups:move-item`: move one sidebar item into an existing
 *   group, or out of its group.
 *
 * The group channels check the item ID's shape only, not that it names a
 * task in the scope; the web sends the authorized task's own item.
 *
 * CAN-7446 (archive on a connected computer; every one argument checked):
 *
 * - `worktree:archive`, `workspace:archive-worktree`: archive a single-repo or
 *   multi-repo task's worktree as locked, keeping its branch. No `repoPath`,
 *   typed refusal or remaining-order keys; `deleteBranch` must be `false`.
 * - `work-entries:delete`: archive a no-repository task as locked
 *   (`lockAfterArchive: true`); the unlocked Delete path is refused.
 *
 * Each is a reviewed exemption from `/archive/` or `/delete/` in
 * {@link HOSTED_FORBIDDEN_PATTERN_EXEMPTIONS}.
 *
 * CAN-7604: `app-advisor:slack-turn-status` reads where one Slack message's
 * Orchestrator turn stands. Only a Slack session may use it; the computer
 * serves it itself, never through the bridge. CAN-9004 adds its neutral
 * twin, `app-advisor:messaging-turn-status`, for any messaging channel's
 * session, under the same rule. CAN-9803 adds
 * `app-advisor:slack-relevance`, a Slack session's relevance check, under
 * the same rule. CAN-10221 adds `bot-triggers:deliver`, the cloud's Bot
 * trigger events, for a `bot-triggers` session only, under the same rule.
 */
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

/** `chat:command` envelope fields a hosted controller may set. */
const HOSTED_CHAT_ENVELOPE_FIELDS: ReadonlySet<string> = new Set([
  'schemaVersion',
  'commandId',
  'projectId',
  'worktreeId',
  'command',
]);

/**
 * The chat commands a hosted controller may send, and the fields each may
 * carry. Anything else (approval mode, seeded tabs, attachments, plan review
 * approval, agent-send provenance, close, discard, reset, dismissals) is
 * refused by the host. `chat.answer_question` answers an ordinary agent
 * question only: tool approvals, permissions and plan review are other
 * commands and channels, and the host also refuses an answer to a
 * secret-input question.
 *
 * CAN-7445 adds plugin selections on a new chat, `chat.set_model`,
 * `chat.patch_tab_settings` limited to {@link HOSTED_TAB_PATCH_FIELDS}
 * (auto model selection, thinking level, speed, plan mode and plugin
 * selections) and `chat.steer_queued_message`. A hosted patch carries no
 * `expectedPluginSelections`, so it has no compare-and-set and overwrites a
 * concurrent edit by the person.
 *
 * CAN-7446 adds `chat.archive_tab` naming only the tab: no `keepSession` or
 * `unread`. The computer refuses it for a busy chat and for any chat in a
 * Work Entry project, whose main chat closes only with its task.
 */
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
  ['chat.patch_tab_settings', new Set(['type', 'tabId', 'patch'])],
  [
    'chat.steer_queued_message',
    new Set(['type', 'chatId', 'queuedMessageId', 'queuedMessageRevision']),
  ],
  ['chat.archive_tab', new Set(['type', 'tabId'])],
]);

/** `chat.patch_tab_settings` patch keys a hosted controller may set. */
export const HOSTED_TAB_PATCH_FIELDS: ReadonlySet<string> = new Set([
  'modelSelectionMode',
  'modelConfig',
  'planMode',
  'pluginSelections',
]);

/** `modelConfig` keys a hosted patch may set. */
const HOSTED_MODEL_CONFIG_FIELDS: ReadonlySet<string> = new Set([
  'thinkingLevel',
  'fastMode',
]);

/** Keys of a hosted chat's plugin selections. */
const HOSTED_PLUGIN_SELECTION_FIELDS: ReadonlySet<string> = new Set([
  'collectionIds',
  'skillRefs',
  'pluginRefs',
  'mcpServerRefs',
]);

/** Fields of one answer in a hosted `chat.answer_question`. */
const HOSTED_ANSWER_FIELDS: ReadonlySet<string> = new Set([
  'questionId',
  'question',
  'selectedOptions',
  'freeformText',
]);

/** A hosted `chat:cancel` names its scope, chat and the exact running turn. */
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
/** Worktree labels, work entry titles and group names. */
const MAX_NAME_LENGTH = 512;
const MAX_BRANCH_LENGTH = 256;
/** A worktree's `createdAt` as the computer reports it (an ISO timestamp). */
const MAX_TIMESTAMP_LENGTH = 64;
// eslint-disable-next-line no-control-regex -- matching control characters is the point.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/**
 * A deserialized object. Its prototype is not compared: structured clones are
 * created in the deserializing realm, which need not be this module's.
 */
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
    // These cases check shape only. The values of `providerType`,
    // `executionHarness` and `thinkingLevel` are enforced by the desktop's
    // chat command validation, which the hosted dispatcher runs before
    // dispatch (`createHostedChatDispatcher` calls `validate` first).
    case 'chat.set_model':
      return (
        isId(command.tabId) &&
        isId(command.model) &&
        isId(command.providerType) &&
        optionalId(command.executionHarness)
      );
    case 'chat.patch_tab_settings':
      return isId(command.tabId) && hostedTabPatchAllowed(command.patch);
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

/** A non-empty string of at most `maxLength` with no control characters. */
function isBoundedName(value: unknown, maxLength: number): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    !CONTROL_CHARACTERS.test(value)
  );
}

/**
 * A label, title or group name the hosted task channels accept. The web
 * checks `task_update` input with it before the first write.
 */
export function isHostedName(value: unknown): boolean {
  return isBoundedName(value, MAX_NAME_LENGTH);
}

/**
 * An ID the hosted task channels accept, such as a hook key. The web checks
 * a listed ID with it before the first write, since a computer may list IDs
 * longer than a hosted call may carry.
 */
export function isHostedId(value: unknown): boolean {
  return isId(value);
}

/**
 * A plain object with every required key present (not `undefined`) and no
 * key outside `required` and `optional`.
 */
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

/**
 * A chat's plugin selections: collection IDs plus skill, plugin and MCP
 * server references, at most 100 of each, with no other key. Never looser
 * than the desktop's own `isChatTabPluginSelections`.
 */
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

/**
 * Whether the hosted policy admits these plugin selections. The web checks
 * resolved selections with it before the first write, since the computer's
 * catalog allows longer IDs than a hosted command may carry.
 */
export function isHostedPluginSelections(value: unknown): boolean {
  return hostedPluginSelectionsAllowed(value);
}

/**
 * A hosted settings patch: at least one key, every key in
 * {@link HOSTED_TAB_PATCH_FIELDS}. One other key refuses the whole patch, so
 * plan review, pending plan exits, titles, proposal mode, auto archive and
 * deferred tools stay out of reach.
 */
function hostedTabPatchAllowed(patch: unknown): boolean {
  if (
    !isPlainRecord(patch) ||
    Object.keys(patch).length === 0 ||
    !onlyFields(patch, HOSTED_TAB_PATCH_FIELDS)
  )
    return false;
  if (
    patch.modelSelectionMode !== undefined &&
    patch.modelSelectionMode !== 'auto'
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

/**
 * Plain question answers: chosen option labels and an optional free text.
 * A one-window answer is held to the same bounds (CAN-7865).
 */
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

/** A hosted stop must name the exact turn; it never stops whatever runs. */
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

/** A new work entry in one project: no title, group or other field. */
function hostedWorkEntryCreateAllowed(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    onlyFields(value, new Set(['projectId'])) &&
    isId(value.projectId)
  );
}

/** `file:read-content` fields a hosted read may carry. */
const HOSTED_FILE_READ_FIELDS: ReadonlySet<string> = new Set([
  'absolutePath',
  'workspaceTarget',
  'file',
]);

/**
 * A hosted file read is always held to one worktree's roots: the host reads
 * an unscoped `file:read-content` (no `workspaceTarget`) straight from disk,
 * and `allowedRoot` opens another root. A read naming its `file` may omit
 * `absolutePath` (CAN-8398 R-a); one naming neither is refused.
 */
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

/**
 * The one-worktree file read every restricted controller is held to. Browser
 * and mobile reads use it directly; they are not held to the hosted Bot
 * project refusal, since the browser's Orchestrator panel reads its own files.
 */
export function scopedFileReadAllowed(args: readonly unknown[]): boolean {
  return args.length === 1 && hostedFileReadAllowed(args[0]);
}

/** `{projectId, worktreeId, chatId, entryId}`: one queued message. */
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

/**
 * Pause or resume exactly one named hook, or all of a worktree's hooks.
 * `all: false` is refused rather than read as "no target".
 */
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

/**
 * A branch name Git accepts as a ref (`git check-ref-format --branch`), with
 * no option-like `-` prefix. The desktop stores `baseBranch` as metadata
 * without checking it as a ref, and later Git reads use it, so the hosted
 * policy holds it to the ref rules: no whitespace or control characters, no
 * `~ ^ : ? * [ \\`, no `..`, `@{` or `//`, no component starting with `.` or
 * ending with `.lock`, no trailing `/` or `.`, and not `@` or `HEAD`. The web
 * checks `task_update` input with it before the first write.
 */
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

/** A sidebar scope addressing one workspace, never App Advisor. */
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

/**
 * The computer's own `createdAt` string for a worktree, as the web passes it
 * through unchanged: a bounded string with no control characters, so an ISO
 * timestamp's `:`, `.` and `+` are accepted.
 */
function isHostedTimestamp(value: unknown): boolean {
  return isBoundedName(value, MAX_TIMESTAMP_LENGTH);
}

/**
 * Whether the hosted policy admits this `expectedCreatedAt`. The web omits a
 * snapshot value it refuses rather than fail the archive locally.
 */
export function isHostedExpectedCreatedAt(value: unknown): boolean {
  return isHostedTimestamp(value);
}

/**
 * A locked worktree archive that keeps the branch: `projectId` or
 * `workspaceId` (by channel) and `worktreeId`, `lockAfterArchive: true`,
 * `deleteBranch: false` and an optional `expectedCreatedAt`. Both flags are
 * compared strictly. No `repoPath`, typed refusal, remaining-order or other
 * key.
 */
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

/**
 * Undefined for a channel that isn't a task channel. A task channel is
 * refused unless it has a case below, so one added without its policy fails
 * closed.
 */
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

/** Argument keys a hosted call names a project or workspace with. */
const PROJECT_ARGUMENT_KEYS: ReadonlySet<string> = new Set([
  'projectId',
  'workspaceId',
  'workspaceLocalId',
]);

/**
 * Deeper than any reviewed hosted argument (a plugin reference on a new chat
 * sits at depth 5). Anything nested further counts as naming a Bot project.
 */
const MAX_PROJECT_SCAN_DEPTH = 8;

/**
 * Whether a hosted call names a Bot project (the Orchestrator or another Bot)
 * anywhere in its arguments, at the top level or in a nested scope such as a
 * file read's `workspaceTarget` or a group's `scope` (CAN-7604). Fails
 * closed: a value too deep to scan counts as naming one.
 *
 * It reads only the `PROJECT_ARGUMENT_KEYS` names. Every reviewed hosted channel names
 * its project under one of them; a channel that takes a project under
 * another key or as a bare positional argument must add that key here, or
 * its Bot refusal is lost.
 */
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

/** The transcript read a hosted session's `chat.history` sends. */
export const HOSTED_TRANSCRIPT_PAGE_CHANNEL = 'chat:get-transcript-page';

/**
 * The reserved `worktreeId` a Slack session's Orchestrator send names
 * (CAN-7604). It is not a Work Entry ID: the computer resolves it to its own
 * Slack conversations entry, creating or recreating that entry as needed, so
 * the caller never names one.
 */
export const HOSTED_SLACK_CONVERSATIONS_TARGET =
  MESSAGING_CHANNELS.slack.conversationsTarget;

/** Where the turn a Slack message started stands. */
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
  /** The Work Entry holding the message's tab, when there is one. */
  readonly worktreeId?: string;
  /** The tab has closed; its transcript stays readable. */
  readonly closed?: true;
  /**
   * The tab's watcher facts for a settled turn (slack work tracking). Only a
   * desktop that can push thread-update wakes reports it; the web treats a
   * missing value as unknown, never as "nothing pending".
   */
  readonly watchers?: HostedSlackTurnWatchers;
  /**
   * The owner's named Bot whose Slack conversation holds the tab (CAN-9804),
   * so the reply's attribution line names it. Absent for the Orchestrator,
   * and from a desktop that predates Bot routing.
   */
  readonly agent?: HostedSlackTurnAgent;
  /**
   * The picture of the agent the status names, as its owner's cloud account
   * stores it: an absolute https URL, for the reply's attribution line. With
   * an `agent` it is that Bot's; without one, the Orchestrator's. It is sent
   * only when that avatar is an image its signed-in owner uploaded. It sits
   * beside `agent`, not inside it, because a web that predates it drops an
   * `agent` with an unknown field, and the line would name the Orchestrator;
   * a web that predates the Orchestrator's picture drops it without an
   * `agent`. The web uses it only when it is one of the owner's own Bot
   * pictures; otherwise the line shows the owner's.
   */
  readonly agentImageUrl?: string;
  /**
   * A follow-up's running turn has decided to reply (CAN-9846): it can no
   * longer end with only {@link SLACK_NO_REPLY_MARKER}, because it called a
   * tool or wrote other text. Only a running follow-up turn, or one waiting
   * on its owner, carries it. The web adds its pending mark on it, so a
   * desktop that predates it shows no mark on follow-ups.
   */
  readonly replying?: true;
}

/** The named Bot a Slack turn ran in (CAN-9804). */
export interface HostedSlackTurnAgent {
  readonly kind: 'bot';
  /** The Bot's name, as its owner wrote it. */
  readonly name: string;
}

/** The longest Bot name a turn status carries. */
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

/** The longest Bot picture URL a turn status carries. */
const HOSTED_SLACK_TURN_AGENT_IMAGE_URL_MAX = 2_048;

/** An absolute https URL within the cap, or null. */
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

/**
 * A malformed `agent` drops only that field and its picture: the line names
 * the Orchestrator with the owner's picture, never a Bot's. A malformed
 * `agentImageUrl` drops only itself. Without an `agent`, the picture is the
 * Orchestrator's.
 */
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

/** What a settled Slack turn left armed in its tab. */
export interface HostedSlackTurnWatchers {
  /** The turn created at least one watcher that targets this tab. */
  readonly armedThisTurn: boolean;
  /**
   * A watcher still targets the tab, or a watcher-started turn is queued,
   * starting or running there.
   */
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

/** Parses the computer's turn status reply, or null when unreadable. */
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
    // Anything but `true` drops only this field: no pending mark.
    ...(value.replying === true ? { replying: true } : {}),
  };
}

/** A malformed `watchers` drops only that field, never the whole status. */
function withWatchers(value: unknown): {
  readonly watchers?: HostedSlackTurnWatchers;
} {
  const watchers = parseHostedSlackTurnWatchers(value);
  return watchers === null ? {} : { watchers };
}

/**
 * What the session is, beyond its hosted kind. Only a session whose verified
 * delegation names a first-party client carries one; the hosted MCP tools
 * never do.
 */
export interface HostedInvocationProfile {
  readonly firstPartyClient?: HostedFirstPartyClient;
}

/** Every channel's reserved conversations target; no transcript read names one. */
const RESERVED_CONVERSATIONS_TARGETS: ReadonlySet<string> = new Set(
  MESSAGING_CHANNEL_IDS.map((id) => MESSAGING_CHANNELS[id].conversationsTarget),
);

/**
 * The calls a messaging channel's session may make (CAN-7604, generalized by
 * CAN-9004): a plain message to the Orchestrator through that channel's own
 * reserved conversations target (no model, plan mode, approval mode or
 * attachment, so the computer's own Orchestrator settings apply), a
 * transcript read in the Orchestrator project, and one message's turn status
 * through `turnStatusChannels`. The computer also holds those reads to the
 * channel's own conversations entries and refuses the send while that
 * channel's gate is off.
 */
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
  // Only Slack checks a post's relevance (CAN-9803).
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
      // Only Slack names an ambient turn (CAN-9801); every other channel's
      // send keeps its exact four fields.
      return (
        hasShape(
          command,
          ['type', 'chatId', 'userMessageId', 'text'],
          client === 'slack' ? ['turn'] : [],
        ) &&
        command.type === 'chat.send_message' &&
        isId(command.chatId) &&
        isId(command.userMessageId) &&
        isBoundedText(command.text, 1) &&
        (command.turn === undefined ||
          command.turn === HOSTED_SLACK_AMBIENT_TURN)
      );
    }
    case HOSTED_TRANSCRIPT_PAGE_CHANNEL:
      // This only keeps reads off the reserved targets. Holding a session to
      // its own channel's entries and chats is the computer's check
      // (`hostedOrchestratorFor`), the real boundary: never relax it.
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

/**
 * The calls the workflow webhook worker's session may make: the six binding
 * authority calls, each with exactly its versioned request shape, and
 * nothing else: no Orchestrator message, transcript, terminal, approval
 * answer, file or generic pipeline call. The computer serves them from its
 * binding authority, which holds every start to an approved revision.
 */
function workflowWebhookCallAllowed(
  channel: string,
  args: readonly unknown[],
): boolean {
  if (args.length !== 1 || !isWorkflowWebhookComputerChannel(channel))
    return false;
  return WORKFLOW_WEBHOOK_COMPUTER_REQUEST_SCHEMAS[channel].safeParse(args[0])
    .success;
}

/**
 * The Bot trigger delivery session's one call (CAN-10230, CAN-10220 R8):
 * `bot-triggers:deliver` with exactly one `{ schemaVersion: 1, events }`
 * request of 1-20 well-formed events with distinct keys. It names no Bot,
 * project, chat or path, so it can't steer the Orchestrator or another
 * Bot; the computer decides which Bot, if any, an event starts. Nothing
 * else: no message, transcript, file, terminal, approval or pipeline call.
 */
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

/** Slack keeps the turn status name it shipped with, beside the neutral one. */
const SLACK_TURN_STATUS_CHANNELS: ReadonlySet<string> = new Set([
  HOSTED_SLACK_TURN_STATUS_CHANNEL,
  HOSTED_MESSAGING_TURN_STATUS_CHANNEL,
]);

/** Every channel added after Slack reads its turn status by the neutral name. */
const MESSAGING_TURN_STATUS_CHANNELS: ReadonlySet<string> = new Set([
  HOSTED_MESSAGING_TURN_STATUS_CHANNEL,
]);

/**
 * The calls one first-party client's session may make. Each client has its
 * own reviewed case: adding a client to `HOSTED_FIRST_PARTY_CLIENTS` fails to
 * compile here until its profile is written and reviewed, and a client that
 * arrives unchecked makes no call.
 *
 * - `slack` (CAN-7604): the message, transcript and turn-status calls above,
 *   to `slack-conversations`, with either turn status name.
 *   CAN-9803 adds the relevance check, `{ text }` only.
 * - `telegram`, `discord`, `webhook` (CAN-9004): the same three calls, each to
 *   its own reserved target (`telegram-conversations` and so on), with the
 *   neutral turn status name only. Reviewed for CAN-9004 by Aaron Quirk.
 * - `bot-triggers` (CAN-10230): `bot-triggers:deliver` alone, see
 *   {@link botTriggersCallAllowed}.
 */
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
    // A Linear account link's connection (CAN-10227) never opens a session.
    case 'linear':
      return false;
    case 'bot-triggers':
      return botTriggersCallAllowed(channel, args);
    default: {
      // A new client fails to compile here until it has a reviewed profile,
      // and makes no calls if one ever arrives unchecked.
      const unreviewed: never = client;
      void unreviewed;
      return false;
    }
  }
}

/**
 * Argument-level policy for a hosted controller's invoke or send on a channel
 * its allowlist already admits. No hosted call may name a Bot project: the
 * Orchestrator and other Bots are never an ordinary hosted target (CAN-7604).
 * A first-party session is held to its client's reviewed calls alone
 * ({@link firstPartyCallAllowed}); a client without a reviewed profile gets
 * none.
 * Generic or argument-sensitive channels have
 * one: `chat:command` (new chats, messages, ordinary answers, a chat's model,
 * the reviewed settings patch keys, steering a queued message and archiving
 * one chat), `chat:cancel` (one exact turn), `work-entries:create` (its
 * project only), `file:read-content` (one worktree's roots only) and each
 * channel in {@link HOSTED_TASK_CHANNELS} and {@link HOSTED_ARCHIVE_CHANNELS}
 * (exactly its reviewed argument). Every other hosted channel has a single
 * effect.
 */
export function hostedInvocationAllowed(
  channel: string,
  args: readonly unknown[],
  profile: HostedInvocationProfile = {},
): boolean {
  // A first-party session makes only its own reviewed calls, nothing else; a
  // client without a reviewed profile makes none.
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

/**
 * Patterns for effects the hosted profile must never reach. The wire golden
 * checks the allowlist against them; a match needs an explicit effect review.
 */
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

/**
 * Hosted channels that match a {@link HOSTED_FORBIDDEN_CHANNEL_PATTERNS} entry
 * after an explicit effect review, with the reason. The patterns themselves
 * are never loosened; the wire golden holds the matches equal to this map.
 */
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

/*
 * Refusal reasons a paired computer returns for a Slack send (CAN-7604). The
 * web's Slack dispatch worker (CAN-7607) compares a `rejected` send's reason
 * with these values to pick what it tells the sender, so the text is a
 * contract between desktop and web: never edit a string, only add new ones.
 * An older computer keeps sending the text it shipped with.
 */

/** The computer's Slack gate is off. */
export const HOSTED_SLACK_REQUESTS_OFF_REFUSAL =
  "This computer isn't listening for Slack mentions. Turn it on in Settings → Integrations on this computer.";

/** The gate is unavailable. No setting to point at: the flag hides it there. */
export const HOSTED_SLACK_REQUESTS_UNAVAILABLE_REFUSAL =
  "This computer isn't listening for Slack mentions yet.";

/**
 * The computer's gate refusals for every messaging channel (CAN-9004): Slack
 * keeps the two strings above, which the web already compares; each later
 * channel has its own, which that channel's worker compares to choose its
 * notice. A computer keeps sending the text it shipped with, so an edited
 * string stops matching every computer released before the edit: never edit
 * one, only add new ones.
 */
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

/** The channel's flag is off on the computer: no setting to point at. */
export const HOSTED_MESSAGING_REQUESTS_UNAVAILABLE_REFUSALS: Readonly<
  Record<HostedMessagingFirstPartyClient, string>
> = {
  slack: HOSTED_SLACK_REQUESTS_UNAVAILABLE_REFUSAL,
  telegram: "This computer isn't listening for Telegram messages yet.",
  discord: "This computer isn't listening for Discord messages yet.",
  webhook: "This computer isn't listening for webhook messages yet.",
};

/** The Slack thread's chat is gone from the computer. */
export const SLACK_THREAD_REMOVED_REFUSAL =
  "This Slack thread's chat was removed from this computer.";

/**
 * The Slack thread's chat is a tab a CAN-9023 build opened beside the
 * Primary chat, which this computer has turned off. New threads land in the
 * Slack conversations entry.
 */
export const SLACK_THREAD_PRIMARY_UNAVAILABLE_REFUSAL =
  "This Slack thread's chat is in the Primary chat, which isn't available on this computer now.";

/** The Slack thread's chat closed while the send was checked; retry. */
export const SLACK_THREAD_JUST_CLOSED_REFUSAL =
  "This Slack thread's chat just closed. Send the message again.";

/** The Slack thread's chat is too long to check for a repeated message. */
export const SLACK_THREAD_TOO_LONG_REFUSAL =
  "This Slack thread's chat is too long to check for a repeated message.";

/**
 * The `turn` a Slack session's Orchestrator send names for an ambient turn
 * (CAN-9801): a message someone other than the computer's owner wrote in a
 * thread the owner's agent replied in. The computer runs it read-only, with
 * every approval denied and nothing that starts work, or refuses it with
 * {@link SLACK_AMBIENT_UNAVAILABLE_REFUSAL}. A computer that predates the
 * field refuses the whole send ({@link hostedInvocationAllowed} holds the
 * send to its exact shape), so an ambient turn never runs unrestricted.
 */
export const HOSTED_SLACK_AMBIENT_TURN = 'ambient';

/**
 * What an ambient Slack message's `userMessageId` starts with (CAN-9801). The
 * computer reads a turn as ambient from its message ID, which every retry,
 * resume and reload of the turn keeps, so no path that drops a request field
 * can run it unrestricted. A send names {@link HOSTED_SLACK_AMBIENT_TURN}
 * exactly when its ID has this prefix; the computer refuses any other pair.
 */
export const SLACK_AMBIENT_MESSAGE_ID_PREFIX = 'ambient-';

/** Whether a message ID is an ambient Slack message's (CAN-9801). */
export function isSlackAmbientMessageId(
  messageId: string | undefined,
): boolean {
  return (
    messageId !== undefined &&
    messageId.startsWith(SLACK_AMBIENT_MESSAGE_ID_PREFIX)
  );
}

/**
 * The computer can't hold an ambient turn to its restricted tools (its
 * Orchestrator runs on a harness without that policy), so it refuses the
 * send. The web drops the message silently.
 */
export const SLACK_AMBIENT_UNAVAILABLE_REFUSAL =
  "This computer can't answer Slack messages from other people.";

/*
 * The whole final answer an Orchestrator gives to a Slack thread follow-up
 * that isn't meant for it (CAN-7832). The web's reply worker posts nothing
 * when a follow-up's answer is exactly this marker; desktop guidance names it
 * in the Slack turn prompt. A contract between desktop and web: never edit it.
 */
export const SLACK_NO_REPLY_MARKER = '[[no-reply-needed]]';

/**
 * How the note an untagged Slack thread follow-up (CAN-7832) is sent with
 * starts. The computer reads it (CAN-9804): a follow-up never moves its
 * thread to another agent. A contract between desktop and web: never edit it.
 */
export const SLACK_FOLLOW_UP_NOTE_PREFIX = '[Slack follow-up:';

/**
 * How every note the web sends ahead of a Telegram message starts
 * (`[Telegram group: …]`, `[Telegram attachment: …]`), each its own
 * paragraph ending in `]`. The computer drops them before matching a Bot's
 * name (CAN-10498). A contract between desktop and web: never edit it.
 */
export const TELEGRAM_NOTE_PREFIX = '[Telegram ';

/**
 * The token an ambient Slack reply (CAN-9801) writes where it addresses the
 * computer's owner ("I can pick this up if [[owner]] gives the go-ahead").
 * The web's reply worker turns it into a mention of the owner, which the
 * Orchestrator can't write itself: its Markdown is escaped. A contract
 * between desktop and web: never edit it.
 */
export const SLACK_OWNER_MENTION_TOKEN = '[[owner]]';

/*
 * The first-line markers an Orchestrator puts on a watcher-started Slack
 * update turn (slack work tracking): the rest of that line is the status the
 * web writes into the request's status card, and anything after it is a
 * thread post. The web strips a leading marker from every Slack answer so
 * none reaches Slack raw. A contract between desktop and web: never edit them.
 */
export const SLACK_STATUS_MARKERS = {
  progress: '[[status]]',
  blocked: '[[status:blocked]]',
  done: '[[status:done]]',
} as const;
