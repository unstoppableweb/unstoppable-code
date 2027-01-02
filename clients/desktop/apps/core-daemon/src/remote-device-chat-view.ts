import { readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import { agentSecretsDirUnder } from '@canopy/core-runtime/node/agent/secrets';
import { safetyDenialMessage } from '@canopy/core-runtime/node/agent/approvals/safety-notice';
import type {
  ChatTurnStateChange,
  ChatTurnStateScope,
} from '@canopy/core-runtime/node/chat/queue/chat-turn-state-handoff';
import { unacceptedEndRowIds } from '@canopy/core-runtime/node/chat/state/services/provider-event-helpers';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  ENVIRONMENT_CONFIG_FILE_NAME,
  type UserEnvironmentFolders,
} from '@canopy/core-runtime/node/user-environment';
import {
  APPROVAL_CANCELLED_MESSAGE,
  APPROVAL_CHECK_FAILED_MESSAGE,
  FAIL_CLOSED_MESSAGE,
  OUTPUT_NOT_SHOWN_MESSAGE,
  POLICY_DENIED_FALLBACK_MESSAGE,
  safetyDenyReasonSchema,
  savedRuleDeniedMessage,
  USER_DENIED_MESSAGE,
} from '@canopy/protocol/approvals';
import {
  parseToolMessageSender,
  type AgentSentInfo,
} from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { parseChatAgentSentInfo } from '@canopy/protocol/remote-control/shell/input-delivery';
import { clampedCard } from './agent-claude-turn-approvals';
import {
  fixedWordsOf,
  SHOWN_SCHEMAS,
  shownQuestion,
  type ShownOperation,
} from './remote-device-chat-schemas';
import type { RemoteDeviceFileReadSource } from './remote-device-file-read';
import type { RemoteDeviceReplacedValues } from './remote-device-replaced-values';
import {
  createSecretScreen,
  isWhole,
  type SecretScreen,
} from './remote-device-secrets';

const LOAD_TIMEOUT_MS = 30_000;
const UNTITLED = 'Untitled chat';
const SUBAGENT_ENDS: ReadonlySet<unknown> = new Set([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
  'deadline_exceeded',
]);
const NO_ID = '00000000-0000-0000-0000-000000000000';
const NOBODY = { connectionId: NO_ID, userId: NO_ID, verified: false };
const SENDERS = {
  project: 'Another project',
  cloud_chat: 'A cloud chat',
  bot: 'A Bot',
  pipeline: 'A workflow',
};
const CUT_TITLE =
  /^(?:[\ud800-\udbff][\udc00-\udfff]|[^\ud800-\udbff]){40}$|^.{60}$|(?:\.{3}|\u2026)$/s;
const CHAT_TITLE =
  /^\/(?:(?:tabs\/)?items|archives|changes\/(?:patch|tab|archive))\/(?:title|storedTitle)$/;
const NOT_FOR_BROWSERS =
  /\/(?:contextProjectId|botModeOrigins|editToken|applyFailure|activityName|previousAccount|error\/apply|tabLabel|(?:final|partial)Text|agentsStates\/[^/]+\/message|(?:facts|archives|patch|stoppedBy)\/description)$/;
const MCP_SERVER_FILE = /^server-.+\.json$/i;
const MAX_PAGE_LENGTH = 256 * 1024;
const SAVED_WHOLE = /^(?:tool_result|turn_timer|image)$/;
const REFUSED_ENDS = unacceptedEndRowIds('');
const TYPED_ROW =
  /^\/(?:messages|latestHumanMessage|queue\/entries|(?:tabs|changes)\/\w+\/undeliveredInputs)$/;
const SHOWN_BLOCK =
  /^(?:text|thinking|tool_use|turn_timer|wake_boundary|file_references|voice_turn|live_share_\w+|\w+_(?:agent_call|info|warning|switch|skipped))$/;
const NO_PICTURE = { type: 'text', text: 'Picture not shown here.' };
const NO_OUTPUT = { type: 'text', text: OUTPUT_NOT_SHOWN_MESSAGE };
const DENIALS: ReadonlySet<unknown> = new Set([
  APPROVAL_CANCELLED_MESSAGE,
  APPROVAL_CHECK_FAILED_MESSAGE,
  FAIL_CLOSED_MESSAGE,
  POLICY_DENIED_FALLBACK_MESSAGE,
  USER_DENIED_MESSAGE,
  ...(['session', 'project', 'global', 'repository'] as const).map(
    savedRuleDeniedMessage,
  ),
  ...safetyDenyReasonSchema.options.map(safetyDenialMessage),
]);

type TurnState = Pick<
  ChatTurnStateChange['state'],
  'phase' | 'endedTurnIds' | 'background'
>;

export interface RemoteDeviceChatViewOptions {
  readonly secrets: {
    readonly stamp: () => string;
    readonly load: (
      signal: AbortSignal,
    ) => Promise<Iterable<string> | 'never_shown'>;
  };
  readonly replaced: Pick<RemoteDeviceReplacedValues, 'toHide' | 'isBlocked'>;
  readonly turn: (scope: ChatTurnStateScope) => TurnState | undefined;
  readonly onError: (error: unknown) => void;
}

const unavailable = (
  message: string,
  kind: 'never' | 'same_request',
): CanopyOperationError =>
  new CanopyOperationError({ kind: 'unavailable', message, retry: { kind } });

const unchecked = (kind: 'never' | 'same_request'): CanopyOperationError =>
  unavailable(
    "This computer can't check this chat for secrets, so its history isn't shown.",
    kind,
  );

export function createRemoteDeviceChatSecrets(
  { dataRoot, secureDataRoot }: UserEnvironmentFolders,
  source: Pick<
    RemoteDeviceFileReadSource,
    'vaultPaths' | 'vaultValues' | 'recordedValues'
  >,
): RemoteDeviceChatViewOptions['secrets'] {
  const folder = agentSecretsDirUnder(dataRoot);
  const stampOf = (path: string): string => {
    const found = statSync(path, { bigint: true, throwIfNoEntry: false });
    return found ? [path, found.ino, found.size, found.ctimeNs].join(':') : '';
  };
  const filesIn = (path: string): string[] =>
    stampOf(path)
      ? readdirSync(path, { recursive: true, encoding: 'utf8' })
          .sort()
          .map((name) => join(path, name))
      : [];
  return {
    stamp: () =>
      [
        join(secureDataRoot, ENVIRONMENT_CONFIG_FILE_NAME),
        join(dataRoot, ENVIRONMENT_CONFIG_FILE_NAME),
        join(dataRoot, 'user-environment.json'),
        ...source.vaultPaths(),
        folder,
        ...filesIn(folder),
        ...filesIn(join(dataRoot, 'mcp-servers')).filter((path) =>
          MCP_SERVER_FILE.test(basename(path)),
        ),
      ]
        .map(stampOf)
        .join('|'),
    load: async (signal) => {
      if ((await source.recordedValues()) !== 'absent') return 'never_shown';
      const values = await source.vaultValues(signal);
      return (await source.recordedValues()) === 'absent'
        ? values.values()
        : 'never_shown';
    },
  };
}

type Row = Record<string, unknown>;

const blocksOf = ({ blocks }: Row): Row[] =>
  Array.isArray(blocks) ? blocks.filter(isRecord) : [];

function shownBlock(block: unknown, role: unknown): unknown {
  if (!isRecord(block)) return NO_OUTPUT;
  const { type, toolUseId, toolName, isError, interruption, verbatim } = block;
  if (type === 'image') return NO_PICTURE;
  if (type === 'tool_result') {
    const status = { type, toolUseId, toolName, isError, interruption };
    const isDenial = DENIALS.has(block.output);
    return { ...status, output: isDenial ? block.output : NO_OUTPUT.text };
  }
  const isOutput = role === 'system' && verbatim === true;
  return SHOWN_BLOCK.test(String(type)) && !isOutput ? block : NO_OUTPUT;
}

const isStoredText = (entry: unknown): boolean =>
  isRecord(entry) && ('sha256' in entry || 'artifactId' in entry);

const isSubagents = (message: Row): boolean =>
  message.parentBlockId !== undefined || message.parentToolUseId !== undefined;

const isPersons = (message: Row): boolean =>
  message.role === 'user' &&
  message.watcherFired === undefined &&
  (message.userMessageSource ?? 'human') === 'human';

const isSentMidTurn = (message: Row): boolean =>
  blocksOf(message).some(
    ({ steering }) => isRecord(steering) && steering.startsTurn === false,
  );

const isTyped = (row: Row, path: string): boolean =>
  TYPED_ROW.test(path) &&
  (row.role ?? 'user') === 'user' &&
  (row.userMessageSource ?? row.promptSource ?? 'human') === 'human' &&
  row.agentSent === undefined &&
  row.generatedBy === undefined &&
  !isSubagents(row) &&
  blocksOf(row).every(
    (block) =>
      block.toolUseId === undefined && block.asyncQuestionAnswer === undefined,
  );

function withoutNames(from: AgentSentInfo): AgentSentInfo {
  if ('kind' in from)
    return from.kind === 'managed_delegate'
      ? { ...from, delegationId: 'hidden', title: 'A subagent' }
      : { ...from, ...NOBODY, clientName: 'An app' };
  const { sender } = from;
  const projectLabel = SENDERS[sender.kind];
  if (sender.kind === 'pipeline') {
    const workflow = { kind: sender.kind, automationId: 'hidden' };
    return { sender: workflow, chatTitle: projectLabel, projectLabel };
  }
  const shown = { chatTitle: UNTITLED, projectLabel };
  const ids = { taskId: 'hidden', chatId: 'hidden' };
  if (sender.kind !== 'bot')
    return { ...shown, sender: { ...sender, projectId: 'hidden', ...ids } };
  const bot = { ...sender, botId: 'hidden', ...ids };
  return { ...shown, sender: bot, botName: projectLabel };
}

const stillRuns = (
  { parentToolUseId, parentBlockId, codexThreadId }: Row,
  { native, managed }: TurnState['background'],
  finished: ReadonlySet<unknown>,
): boolean =>
  native.some(
    ({ id, toolUseId }) =>
      id === JSON.stringify(['child', codexThreadId]) ||
      (parentToolUseId !== undefined &&
        (toolUseId ?? parentToolUseId) === parentToolUseId),
  ) ||
  (parentBlockId !== undefined &&
    codexThreadId === undefined &&
    !finished.has(parentBlockId) &&
    managed.live + managed.queued > 0);

const timerOf = (message: Row): Row | undefined =>
  isSubagents(message) ||
  REFUSED_ENDS.some((end) => String(message.id).endsWith(end))
    ? undefined
    : blocksOf(message).find(({ type }) => type === 'turn_timer');

function finishedOnly(
  messages: readonly Row[],
  states: ReadonlyArray<TurnState | undefined>,
): Row[] {
  const answered = new Set<unknown>();
  const finished = new Set<unknown>();
  const ids = new Set(messages.map(({ id }) => id));
  const isRefused = ({ id }: Row): boolean =>
    unacceptedEndRowIds(String(id)).some((end) => ids.has(end));
  let [askedAt, openFrom] = [0, 0];
  messages.forEach((message, at) => {
    if (
      message.role === 'user' &&
      !isSubagents(message) &&
      !isRefused(message)
    ) {
      askedAt = at;
      if (!isSentMidTurn(message)) openFrom = Math.min(openFrom, at);
    }
    for (const { type, toolUseId, agentBlockId, status } of blocksOf(message)) {
      if (type === 'tool_result') answered.add(toolUseId);
      if (SUBAGENT_ENDS.has(status)) finished.add(agentBlockId);
    }
    const timer = timerOf(message);
    if (timer)
      openFrom =
        typeof timer.completedAt === 'number'
          ? Infinity
          : Math.max(askedAt, Math.min(openFrom, at));
  });
  return messages.filter(
    (message, at) =>
      message.role === 'user' ||
      isWhole(message) ||
      (at < openFrom &&
        !states.some(
          (state) => state && stillRuns(message, state.background, finished),
        )) ||
      blocksOf(message).every(({ type, toolUseId }) =>
        type === 'tool_use'
          ? answered.has(toolUseId)
          : SAVED_WHOLE.test(String(type)),
      ),
  );
}

function newestOf(messages: readonly Row[]): readonly Row[] {
  let size = 0;
  const fitting = [...messages].reverse().findIndex((message) => {
    const blocks = blocksOf(message).map((one) =>
      shownBlock(one, message.role),
    );
    size += Buffer.byteLength(JSON.stringify({ ...message, blocks }));
    return size > MAX_PAGE_LENGTH;
  });
  return fitting < 0 ? messages : messages.slice(-Math.max(1, fitting));
}

const fittingCard = (card: unknown): unknown =>
  isRecord(card) && isRecord(card.presentation)
    ? { ...card, presentation: clampedCard(card.presentation) }
    : card;

export function finishedPage(
  turn: RemoteDeviceChatViewOptions['turn'],
  { workspaceId, worktreeId, chatId }: Row,
  isOlder: boolean,
  show: (page: unknown) => unknown,
): (page: unknown) => unknown {
  const scope = {
    projectId: String(workspaceId),
    worktreeId: String(worktreeId),
    chatId: String(chatId),
  };
  const before = turn(scope);
  return (page) => {
    if (!isRecord(page) || !Array.isArray(page.messages)) return undefined;
    const after = turn(scope);
    const isIdle =
      [before, after].every((one) => (one?.phase ?? 'idle') === 'idle') &&
      before?.endedTurnIds.slice(-1)[0] === after?.endedTurnIds.slice(-1)[0];
    const all = page.messages.filter(isRecord);
    const finished = isIdle ? all : finishedOnly(all, [before, after]);
    const kept = new Set(finished);
    const open = isOlder
      ? all.map((row) => kept.has(row)).lastIndexOf(false) + 1
      : 0;
    if (open > 0 && open === all.length)
      throw unavailable(
        'This chat is still being written. Try again.',
        'same_request',
      );
    const readable = isOlder ? all.slice(open) : finished;
    const newest = newestOf(readable);
    const cut = newest.length < readable.length ? all.indexOf(newest[0]) : open;
    const older = all.slice(open, cut);
    const canCut =
      isIdle || finishedOnly(older, [before, after]).length === older.length;
    const messages = canCut ? newest : readable;
    const start = canCut ? cut : open;
    const isGapless = messages.length === all.length - start;
    const first = Number(page.before ?? 0);
    const places = isRecord(page.messageOrdinals)
      ? page.messageOrdinals
      : Object.fromEntries(all.map(({ id }, at) => [String(id), first + at]));
    const from = start > 0 ? places[String(all[start].id)] : undefined;
    if (start > 0 && typeof from !== 'number') return undefined;
    const { latestHumanMessage, ...rest } = page;
    const asked =
      latestHumanMessage ??
      (messages.some(isPersons)
        ? undefined
        : all.slice(0, start).reverse().find(isPersons));
    return show({
      ...rest,
      messages,
      ...(!isOlder && asked !== undefined && { latestHumanMessage: asked }),
      ...(start > 0 && { before: from }),
      ...(!isGapless && { messageOrdinals: places }),
    });
  };
}

export function createRemoteDeviceChatScreen({
  secrets,
  replaced,
  onError,
}: Pick<RemoteDeviceChatViewOptions, 'secrets' | 'replaced' | 'onError'>): {
  readonly refresh: () => Promise<void>;
  readonly assertReady: () => void;
  readonly screened: (
    operation: ShownOperation,
    value: unknown,
    approves: (projectId: string) => boolean,
  ) => unknown;
} {
  let current: string | undefined;
  let screen: SecretScreen | undefined;
  let refused = '';
  let [started, shownLoad] = [0, 0];
  let running: { stamp: string; done: Promise<void> } | undefined;

  const loadFor = async (stamp: string): Promise<void> => {
    try {
      started += 1;
      const load = started;
      const signal = AbortSignal.timeout(LOAD_TIMEOUT_MS);
      const loaded = await Promise.race([
        secrets.load(signal),
        new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () =>
            reject(new Error('Reading the saved values took too long.')),
          );
        }),
      ]);
      const isOlder = load < shownLoad;
      shownLoad = Math.max(load, shownLoad);
      if (loaded === 'never_shown') {
        if (!isOlder) refused = stamp;
        return;
      }
      screen = replaced.toHide([...loaded], isOlder, createSecretScreen);
      if (!isOlder) current = stamp;
    } catch (error) {
      if (!(error instanceof CanopyOperationError)) onError(error);
    }
  };
  const refresh = async (): Promise<void> => {
    try {
      const stamp = secrets.stamp();
      if (stamp === current && (screen || replaced.isBlocked())) return;
      current = undefined;
      if (running?.stamp !== stamp) {
        const done = loadFor(stamp).finally(() => {
          if (running?.done === done) running = undefined;
        });
        running = { stamp, done };
      }
      await running.done;
    } catch (error) {
      if (!(error instanceof CanopyOperationError)) onError(error);
    }
  };
  const screenNow = (): SecretScreen => {
    let stamp: string | undefined;
    try {
      stamp = secrets.stamp();
      if (screen && stamp === current) return screen;
    } catch (error) {
      onError(error);
    }
    void refresh();
    const isFinal = stamp === refused || replaced.isBlocked();
    throw unchecked(isFinal ? 'never' : 'same_request');
  };

  return {
    refresh,
    assertReady: () => void screenNow(),
    screened: (operation, value, approves) => {
      const field: Parameters<SecretScreen>[1] = (name, entry, owner, path) => {
        if (NOT_FOR_BROWSERS.test(path) || isStoredText(entry))
          return undefined;
        if (path.endsWith('/steeringDelivery/reason')) return 'Not shown here.';
        if (path.endsWith('/blocks/account')) return 'another account';
        if ('watcherFired' in owner && isRecord(owner.watcherFired)) {
          if (name === 'watcherFired')
            return { kind: String(owner.watcherFired.kind).split(' (')[0] };
          if (name === 'blocks')
            return blocksOf({ blocks: entry }).flatMap(({ steering }) =>
              steering === undefined
                ? []
                : [{ type: 'text', text: '', steering }],
            );
          if (name === 'text' || name === 'draft') return '';
        }
        if (path === '/pendingQuestions' && Array.isArray(entry))
          return entry.map(shownQuestion);
        if (name === 'blocks' && Array.isArray(entry))
          return entry.map((block) =>
            shownBlock(block, 'role' in owner ? owner.role : undefined),
          );
        if (CHAT_TITLE.test(path) && CUT_TITLE.test(String(entry))) {
          const cut = String(entry).replace(/(?<!\S)\S*$/, '');
          return /[^\s.\u2026]/.test(cut) ? `${cut}...` : UNTITLED;
        }
        if (name !== 'agentSent') return entry;
        const chat = parseChatAgentSentInfo(entry);
        const place = chat?.sender;
        if (place && 'projectId' in place && approves(place.projectId))
          return { ...chat, chatTitle: UNTITLED };
        const from = chat ?? parseToolMessageSender(entry);
        return from ? withoutNames(from) : undefined;
      };
      const fixed = fixedWordsOf(operation);
      const shown = fittingCard(screenNow()(value, field, fixed, isTyped));
      const { data, error } = SHOWN_SCHEMAS[operation].safeParse(shown);
      if (!error) return data;
      const at = error.issues[0]?.path.join('/');
      onError(new Error(`${operation} no longer fits its schema at ${at}.`));
      throw unchecked('never');
    },
  };
}
