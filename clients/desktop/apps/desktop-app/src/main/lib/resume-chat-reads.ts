import {
  isTerminalBackedInterfaceMode,
  type ChatTabsFile,
  type PersistedChatMessage,
  type PersistedChatTab,
  type ResumeQueueEntry,
  type UsageLimitedChatTarget,
} from '@canopy/desktop-shared/types';
import {
  isRootUserTurnBoundary,
  unsentPromptErrorId,
} from '@canopy/agent-transcript/lib/turn-boundary';
import {
  computeUsageLimitResumePrompt,
  messageHasAgentActivity,
  USAGE_LIMIT_RESUME_CONTINUE_PROMPT,
} from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import { worktreeRowFor } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { isChatTabFieldRead } from '../canopy-runtime/daemon-chat-tab-fields';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import {
  isTransientResumeQueueError,
  ResumeQueueEntryRetryError,
} from '../services/resume-queue-service';
import {
  daemonChatTurnActive,
  readSessionChatScope,
  type SessionDaemonChatScope,
} from '../services/session-chat-scope-reads';
import { readChatTabsFile } from './chat-tabs-reader';
import { logMainProcessWarn } from './main-process-logging';

export function resumeChatsOnDaemon(): boolean {
  return !isChatStateConstructionAdmitted();
}

export const RESUME_UNREAD =
  'This resume waits until the background service can read the chat.';
const RESUME_AFTER_MESSAGES =
  'This resume waits for the messages queued in this chat. Send or remove them first.';
const RESUME_AFTER_START =
  'This resume waits while the chat may be starting a turn.';

export class ResumeChatUnreadError extends Error {
  readonly failure: unknown;
  constructor(
    failure: unknown,
    readonly waitsFor: string = RESUME_UNREAD,
  ) {
    super('The background service could not read this chat.');
    this.name = 'ResumeChatUnreadError';
    this.failure = failure;
  }

  get away(): boolean {
    return (
      this.failure instanceof DaemonAwayError ||
      isTransientResumeQueueError(this.failure)
    );
  }
}

class DaemonAwayError extends Error {}

class NoAnswerError extends Error {}

export class ResumeChatBusyError extends ResumeChatUnreadError {
  constructor(waitsFor: string) {
    super(new Error(waitsFor), waitsFor);
    this.message = waitsFor;
    this.name = 'ResumeChatBusyError';
  }

  override get away(): boolean {
    return true;
  }
}

class ResumeChatExpiredError extends ResumeChatUnreadError {
  constructor() {
    super(undefined);
    this.message =
      'This chat’s session has expired, so it cannot be resumed. Open the chat to continue in a new session.';
  }
}

const passingRefusals = new WeakSet<Error>();

export function passes<E extends Error>(refusal: E): E {
  passingRefusals.add(refusal);
  return refusal;
}

const personRefusals = new WeakSet<Error>();

export function needsPerson<E extends Error>(refusal: E): E {
  personRefusals.add(refusal);
  return refusal;
}

export function resumeEndOf(error: unknown): string | undefined {
  return error instanceof Error && personRefusals.has(error)
    ? error.message
    : undefined;
}

export async function expiredResumeSession(
  target: UsageLimitedChatTarget,
): Promise<string | undefined> {
  const { tabsFile, daemon } = await orResumeChatUnread(
    readResumeScope(target.projectId, target.worktreeId),
  );
  const row = tabsFile.tabs.find(({ id }) => id === target.chatId);
  return row &&
    daemon?.staleChatIds.has(target.chatId) &&
    isChatTabFieldRead(row, 'description')
    ? new ResumeChatExpiredError().message
    : undefined;
}

export function resumeRetryOf(
  error: unknown,
): ResumeQueueEntryRetryError | undefined {
  if (error instanceof ResumeQueueEntryRetryError) return error;
  if (error instanceof ResumeChatExpiredError) return undefined;
  if (error instanceof ResumeChatUnreadError)
    return new ResumeQueueEntryRetryError(error.waitsFor, !error.away);
  return error instanceof Error && passingRefusals.has(error)
    ? new ResumeQueueEntryRetryError(error.message, false)
    : undefined;
}

export interface ReadProgress {
  answered(): void;
}

export const RESUME_READ_LIMIT = { ms: 10_000 };
let limitReachedAt = 0;

export function withinReadLimit<T>(
  read: Promise<T>,
  progress?: ReadProgress,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    const restart = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        limitReachedAt = Date.now();
        if (progress) progress.answered = (): void => undefined;
        reject(new NoAnswerError('The background service gave no answer.'));
      }, RESUME_READ_LIMIT.ms);
    };
    restart();
    if (progress) progress.answered = restart;
  });
  return Promise.race([read, limit]).finally(() => {
    if (progress) progress.answered = (): void => undefined;
    clearTimeout(timer);
  });
}

export function unreadAsAnswer(error: unknown): 'unread' {
  if (error instanceof ResumeChatUnreadError) return 'unread';
  throw error;
}

export async function orResumeChatUnread<T>(
  read: Promise<T>,
  progress?: ReadProgress,
): Promise<T> {
  try {
    return await (resumeChatsOnDaemon()
      ? withinReadLimit(read, progress)
      : read);
  } catch (error) {
    if (!resumeChatsOnDaemon() || error instanceof ResumeChatUnreadError)
      throw error;
    throw new ResumeChatUnreadError(error);
  }
}

export interface ResumeChatRows {
  readonly tabs: readonly PersistedChatTab[];
  readonly runningChatIds?: ReadonlySet<string>;
}

interface FoundTask {
  readonly entryId: string | null;
  readonly archivedInEntryId: string | null;
}

function readResumeScope(
  projectId: string,
  worktreeId: string,
): ReturnType<typeof readSessionChatScope> {
  return readSessionChatScope(projectId, worktreeId, undefined, {
    withoutQuestions: true,
    askOnce: true,
  });
}

export async function scopeHoldsResumeChat({
  projectId,
  worktreeId,
  chatId,
}: UsageLimitedChatTarget): Promise<boolean> {
  const { tabsFile } = await orResumeChatUnread(
    readResumeScope(projectId, worktreeId),
  );
  return tabsFile.tabs.some(({ id }) => id === chatId);
}

const foundTasks = new Map<string, string>();
const MAX_FOUND_TASKS = 512;
const taskSearches = new Map<string, Promise<FoundTask>>();

export async function findResumeTask(
  projectId: string,
  chatId: string,
  search: (progress?: ReadProgress) => Promise<FoundTask>,
  afresh = false,
): Promise<FoundTask> {
  if (!resumeChatsOnDaemon()) return search();
  const key = JSON.stringify([projectId, chatId]);
  const known = foundTasks.get(key);
  if (known !== undefined) {
    foundTasks.delete(key);
    const held = await scopeHoldsResumeChat({
      projectId,
      worktreeId: known,
      chatId,
    }).catch((error: unknown) => {
      if (
        error instanceof ResumeChatUnreadError &&
        !error.away &&
        !(error.failure instanceof NoAnswerError)
      )
        return false;
      throw error;
    });
    if (held) {
      foundTasks.set(key, known);
      return { entryId: known, archivedInEntryId: null };
    }
  }
  let running = afresh ? undefined : taskSearches.get(key);
  if (!running) {
    const progress: ReadProgress = { answered: () => undefined };
    running = orResumeChatUnread(search(progress), progress)
      .then((found) => {
        if (found.entryId !== null) foundTasks.set(key, found.entryId);
        const [oldest] = foundTasks.keys();
        if (foundTasks.size > MAX_FOUND_TASKS && oldest !== undefined)
          foundTasks.delete(oldest);
        return found;
      })
      .finally(() => {
        if (taskSearches.get(key) === running) taskSearches.delete(key);
      });
    taskSearches.set(key, running);
  }
  return running;
}

function daemonTurnRuns(
  daemon: SessionDaemonChatScope,
  chatId: string,
): boolean {
  return (
    daemonChatTurnActive(daemon, chatId) ||
    daemon.runtimeByChatId[chatId]?.status === 'awaiting_input'
  );
}

function snapshotNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('payload' in error))
    return false;
  const { payload } = error;
  return (
    typeof payload === 'object' &&
    payload !== null &&
    'kind' in payload &&
    payload.kind === 'not_found' &&
    'code' in payload &&
    payload.code === 'core.chat.snapshot.notFound'
  );
}

async function worktreeIsGone(
  projectId: string,
  worktreeId: string,
): Promise<boolean> {
  if (worktreeRowFor(projectId, worktreeId)) return false;
  const { readWorkspaceConfigDetailed, readWorkspaceWorktreesDetailed } =
    await import('./workspace-persistence');
  const workspace = await readWorkspaceConfigDetailed(projectId);
  if (workspace.authority !== 'ok' || workspace.config.type === 'cowork')
    return false;
  const { authority, worktrees } = await readWorkspaceWorktreesDetailed(
    projectId,
    { persistRemovalCleanup: false },
  );
  if (authority !== 'ok')
    throw new Error('The worktree list could not be read in full.');
  return !worktrees.some(
    ({ uuid, storageKey }) => uuid === worktreeId || storageKey === worktreeId,
  );
}

export async function listResumeChatRows(
  projectId: string,
  worktreeId: string,
): Promise<ResumeChatRows & { readonly saved: boolean }> {
  if (!resumeChatsOnDaemon()) {
    const { tabs } = await readChatTabsFile(projectId, worktreeId);
    return { tabs, saved: true };
  }
  const {
    tabsFile: { tabs, revision },
    daemon,
  } = await readResumeScope(projectId, worktreeId);
  return {
    tabs,
    saved: (revision ?? 0) > 0,
    ...(daemon && {
      runningChatIds: new Set(
        tabs.map(({ id }) => id).filter((id) => daemonTurnRuns(daemon, id)),
      ),
    }),
  };
}

export async function readResumeChatRows(
  projectId: string,
  worktreeId: string,
): Promise<ResumeChatRows | undefined> {
  try {
    return await listResumeChatRows(projectId, worktreeId);
  } catch (error) {
    if (!resumeChatsOnDaemon()) throw error;
    logMainProcessWarn(
      '[resume-chat-reads] Kept chats in the resume list that could not be read',
      error,
    );
    return undefined;
  }
}

type TranscriptPages = NonNullable<
  DesktopCanopyDispatcher['daemonChatStatePort']
>['getTranscriptPage'];

async function daemonTranscriptPages(): Promise<TranscriptPages> {
  const { getActiveDesktopRuntimeIfAccepting } =
    await import('../canopy-runtime/desktop-runtime');
  const port = getActiveDesktopRuntimeIfAccepting()?.daemonChatStatePort;
  if (!port)
    throw new DaemonAwayError('The desktop daemon is not reachable now.');
  return (request) => port.getTranscriptPage(request);
}

const MAX_TURN_PAGES = 40;

const MAX_NAMED_READS = 3;

export interface ResumeCheck {
  readonly ids: ReadonlySet<string>;
  interrupted(): Promise<string | null | undefined>;
}

function holdsResume(
  messages: readonly PersistedChatMessage[],
  ids: ReadonlySet<string>,
  interrupted: string | null | undefined,
): boolean {
  const has = (wanted: string): boolean =>
    messages.some(({ id }) => id === wanted);
  if (interrupted && has(interrupted)) return true;
  const sent = messages.filter(({ id }) => ids.has(id));
  if (sent.length === 0) return !interrupted;
  return sent.every(({ autoResume }) => {
    const source = autoResume?.resumesUserMessageId;
    return (
      !autoResume?.resendsUserMessage || source === undefined || has(source)
    );
  });
}

const rowOrdinals = new WeakMap<PersistedChatMessage, number>();

const chatEnds = new WeakSet<PersistedChatMessage>();

const contextRows = new WeakSet<PersistedChatMessage>();

const withoutContext = (
  messages: readonly PersistedChatMessage[],
): PersistedChatMessage[] =>
  messages.filter((message) => !contextRows.has(message));

class TooManyPagesError extends Error {}

function newestRows(
  { projectId, worktreeId, chatId }: UsageLimitedChatTarget,
  progress: ReadProgress,
  sameRevision: boolean,
  view?: 'turns',
): (
  enough: (messages: readonly PersistedChatMessage[]) => boolean,
) => Promise<PersistedChatMessage[]> {
  let messages: PersistedChatMessage[] = [];
  let before: number | undefined;
  let revision: number | undefined;
  let pages = 0;
  return async (enough) => {
    const readPage = await daemonTranscriptPages();
    while (pages === 0 || (before !== undefined && !enough(messages))) {
      if (pages === MAX_TURN_PAGES)
        throw new TooManyPagesError('The latest turn is too long to read.');
      const page = await readPage({
        projectId,
        worktreeId,
        chatId,
        ...(view && { view }),
        ...(before === undefined ? {} : { before }),
        ...(sameRevision &&
          before !== undefined && { transcriptRevision: revision }),
      });
      progress.answered();
      if (sameRevision && pages > 0 && page.transcriptRevision !== revision)
        throw new Error('The chat changed while it was read.');
      revision = page.transcriptRevision;
      pages += 1;
      const start = page.before ?? 0;
      const { messageOrdinals: places } = page;
      const placed = places
        ? page.messages.every(({ id }) => places[id] !== undefined)
        : page.before === undefined &&
          page.messages.length === page.totalMessages;
      page.messages.forEach((message, at) => {
        const ordinal = places?.[message.id] ?? start + at;
        rowOrdinals.set(message, ordinal);
        if (ordinal < start) contextRows.add(message);
        if (placed && ordinal === page.totalMessages - 1) chatEnds.add(message);
      });
      messages = [...page.messages, ...withoutContext(messages)];
      before = page.before;
    }
    return messages;
  };
}

const holdsLatestTurn = (messages: readonly PersistedChatMessage[]): boolean =>
  messages.some(isRootUserTurnBoundary);

export async function readResumePreviewMessages(
  target: UsageLimitedChatTarget,
): Promise<PersistedChatMessage[] | undefined> {
  if (resumeChatsOnDaemon()) {
    const progress: ReadProgress = { answered: () => undefined };
    return newestRows(target, progress, false)(holdsLatestTurn);
  }
  const file = await readChatTabsFile(target.projectId, target.worktreeId, {
    chatIds: [target.chatId],
    fullTranscript: true,
  });
  return file.tabs.find((tab) => tab.id === target.chatId)?.messages;
}

interface DaemonResumeRow {
  readonly tab: PersistedChatTab;
  readonly turnRuns: boolean;
  readonly running: string | undefined;
  readonly queued: boolean;
}

async function readDaemonResumeRow({
  projectId,
  worktreeId,
  chatId,
}: UsageLimitedChatTarget): Promise<DaemonResumeRow | undefined> {
  const scope = await orResumeChatUnread(
    readResumeScope(projectId, worktreeId),
  ).catch(async (error: unknown) => {
    if (
      error instanceof ResumeChatUnreadError &&
      snapshotNotFound(error.failure) &&
      (await orResumeChatUnread(worktreeIsGone(projectId, worktreeId)))
    )
      return undefined;
    throw error;
  });
  const tab = scope?.tabsFile.tabs.find(({ id }) => id === chatId);
  if (!scope || !tab) return undefined;
  if (await orResumeChatUnread(worktreeIsGone(projectId, worktreeId)))
    return undefined;
  const { daemon } = scope;
  if (daemon?.runtimeByChatId[chatId]?.status === 'starting')
    throw new ResumeChatUnreadError(new Error('The chat is starting a turn.'));
  if (!isChatTabFieldRead(tab, 'interfaceMode'))
    throw new ResumeChatUnreadError(new Error("The chat's mode is not known."));
  if (daemon?.staleChatIds.has(chatId))
    throw isChatTabFieldRead(tab, 'description')
      ? new ResumeChatExpiredError()
      : new ResumeChatUnreadError(new Error('The chat is out of date.'));
  return {
    tab,
    turnRuns: daemon !== undefined && daemonTurnRuns(daemon, chatId),
    running: daemon?.runningMessageIds?.[chatId],
    queued:
      daemon?.runtimeByChatId[chatId]?.status === 'queued' ||
      daemon?.queue.some(
        (entry) => entry.chatId === chatId && entry.queue.length > 0,
      ) === true,
  };
}

const isChildRow = (message: PersistedChatMessage): boolean =>
  !!message.parentBlockId || !!message.parentToolUseId;

function followsHidden(
  messages: readonly PersistedChatMessage[],
  at: number,
): boolean {
  const [before, row] = [messages[at - 1], messages[at]].map(
    (message) => message && rowOrdinals.get(message),
  );
  return before !== undefined && row !== undefined && row !== before + 1;
}

const showsUnsent = (
  messages: readonly PersistedChatMessage[],
  prompt: string,
): boolean => messages.some(({ id }) => id === unsentPromptErrorId(prompt));

const wasRefused = (
  { unacceptedTurnEnds }: Pick<PersistedChatTab, 'unacceptedTurnEnds'>,
  messages: readonly PersistedChatMessage[],
  prompt: string,
): boolean =>
  unacceptedTurnEnds?.[prompt] !== undefined || showsUnsent(messages, prompt);

export async function daemonResumeChatSkips(
  target: UsageLimitedChatTarget,
  interrupted: string | undefined,
): Promise<boolean> {
  if (!resumeChatsOnDaemon()) return false;
  const row = await readDaemonResumeRow(target);
  if (!row) return true;
  const accepted = row.tab.lastAcceptedUserMessageId;
  return (
    row.turnRuns &&
    interrupted !== undefined &&
    accepted !== undefined &&
    accepted !== interrupted
  );
}

export async function daemonResumeChatBusy(
  target: UsageLimitedChatTarget,
  aheadOfQueue: boolean,
): Promise<boolean> {
  const row = await readDaemonResumeRow(target);
  if (!row) return false;
  if (row.turnRuns) return true;
  if (row.queued && !aheadOfQueue)
    throw new ResumeChatBusyError(RESUME_AFTER_MESSAGES);
  const { readDaemonStartingTurns } =
    await import('../canopy-runtime/daemon-chat-work');
  const turns = await orResumeChatUnread(readDaemonStartingTurns(target));
  if (
    !turns ||
    turns.anyChatLaunching ||
    turns.launchingChatIds.includes(target.chatId)
  )
    throw new ResumeChatBusyError(RESUME_AFTER_START);
  return turns.runningChatIds.includes(target.chatId);
}

export async function daemonResumeChatRuns(
  resolve: () => Promise<UsageLimitedChatTarget | null>,
): Promise<boolean> {
  if (!resumeChatsOnDaemon()) return false;
  const target = await resolve().catch(unreadAsAnswer);
  if (!target || target === 'unread') return false;
  const rows = await readResumeChatRows(target.projectId, target.worktreeId);
  return rows?.runningChatIds?.has(target.chatId) === true;
}

export async function readDaemonResumeTabs(
  target: UsageLimitedChatTarget,
): Promise<ChatTabsFile> {
  const row = await readDaemonResumeRow(target);
  return { version: 1, activeTabId: '', tabs: row ? [row.tab] : [] };
}

function isAnswered(
  messages: readonly PersistedChatMessage[],
  prompt: number,
): boolean {
  for (let at = prompt + 1; at < messages.length; at += 1) {
    const message = messages[at];
    if (
      !message ||
      isRootUserTurnBoundary(message) ||
      followsHidden(messages, at)
    )
      return false;
    if (!isChildRow(message) && messageHasAgentActivity(message)) return true;
  }
  return false;
}

function leavesGap(
  messages: readonly PersistedChatMessage[],
  prompt: number,
): boolean {
  for (let at = prompt + 1; at < messages.length; at += 1) {
    if (followsHidden(messages, at)) return true;
    const message = messages[at];
    if (message && isRootUserTurnBoundary(message)) return false;
  }
  return false;
}

function takenPrompt(
  { tab, running }: DaemonResumeRow,
  messages: readonly PersistedChatMessage[],
): string | undefined {
  return running !== undefined &&
    !showsUnsent(messages, running) &&
    messages.some((row) => row.id === running && isRootUserTurnBoundary(row))
    ? running
    : tab.lastAcceptedUserMessageId;
}

const answeredPrompt = (
  { tab }: DaemonResumeRow,
  messages: readonly PersistedChatMessage[],
): number =>
  messages.reduce(
    (last, message, at) =>
      isRootUserTurnBoundary(message) &&
      !wasRefused(tab, messages, message.id) &&
      isAnswered(messages, at)
        ? at
        : last,
    -1,
  );

function isLastPrompt(
  { tab }: DaemonResumeRow,
  messages: readonly PersistedChatMessage[],
  at: number,
): boolean {
  const last = messages[messages.length - 1];
  return (
    last !== undefined &&
    chatEnds.has(last) &&
    !messages.some(
      (message, next) =>
        next > at &&
        (followsHidden(messages, next) ||
          (isRootUserTurnBoundary(message) &&
            !wasRefused(tab, messages, message.id))),
    )
  );
}

function lastTakenPrompt(
  row: DaemonResumeRow,
  messages: readonly PersistedChatMessage[],
  namedBefore: boolean,
): string | undefined {
  const named = row.tab.lastAcceptedUserMessageId;
  const at = answeredPrompt(row, messages);
  const answered = messages[at]?.id;
  if (answered === undefined) return named;
  const isLast =
    isLastPrompt(row, messages, at) &&
    (!row.turnRuns || row.running === answered);
  if (named === undefined) return isLast ? answered : undefined;
  const place = messages.findIndex(({ id }) => id === named);
  if (place < 0) return namedBefore && isLast ? answered : named;
  if (place >= at) return named;
  return isLast ? answered : undefined;
}

export const RESUME_UNCERTAIN =
  'Canopy could not confirm that this resume ran as it was sent. Check the chat before you try again.';

function turnFrom(
  messages: readonly PersistedChatMessage[],
  start: number,
): PersistedChatMessage[] {
  const next = messages.findIndex(
    (message, at) => at > start && isRootUserTurnBoundary(message),
  );
  return messages
    .slice(start, next < 0 ? undefined : next)
    .filter((message) => !isChildRow(message));
}

function isPartOf(message: PersistedChatMessage): boolean {
  return (
    Reflect.get(message, 'hasAttachments') === true ||
    !!message.attachmentPaths?.length ||
    !!message.attachmentPromptContexts?.length ||
    message.blocks.some(
      (block) =>
        block.type === 'file_references' ||
        (block.type === 'text' && block.textRef !== undefined),
    )
  );
}

function resumeTextAt(
  messages: readonly PersistedChatMessage[],
  at: number,
): string | undefined {
  const resume = messages[at]?.autoResume;
  if (!resume) return undefined;
  if (!resume.resendsUserMessage) return USAGE_LIMIT_RESUME_CONTINUE_PROMPT;
  const source = messages.findIndex(
    ({ id }) => id === resume.resumesUserMessageId,
  );
  if (source < 0 || source >= at) return undefined;
  const turn = turnFrom(messages, source);
  const built = computeUsageLimitResumePrompt(turn);
  const asked = turn.filter(({ role }) => role === 'user').pop();
  return built.resendsUserMessage && asked && !isPartOf(asked)
    ? built.text
    : undefined;
}

const checksText = (tab: PersistedChatTab): boolean =>
  resumeChatsOnDaemon() && !isTerminalBackedInterfaceMode(tab.interfaceMode);

export async function readResumeReceiptOf(
  tab: PersistedChatTab,
  check: ResumeCheck,
): Promise<ReturnType<typeof resumeReceiptOf>> {
  return resumeReceiptOf(
    tab,
    check.ids,
    checksText(tab) ? await check.interrupted() : undefined,
  );
}

export function resumeReceiptOf(
  tab: PersistedChatTab,
  ids: ReadonlySet<string>,
  interrupted: string | null | undefined,
): 'accepted' | 'saved' | 'uncertain' | undefined {
  const { messages, lastAcceptedUserMessageId: last } = tab;
  if (!checksText(tab))
    return (last !== undefined && ids.has(last)) ||
      (isTerminalBackedInterfaceMode(tab.interfaceMode) &&
        messages.some(({ id }) => ids.has(id)))
      ? 'accepted'
      : undefined;
  let found: 'saved' | 'uncertain' | undefined;
  for (const [at, message] of messages.entries()) {
    if (!ids.has(message.id)) continue;
    const named = message.autoResume?.resumesUserMessageId;
    const texts = message.blocks.flatMap((block) =>
      block.type === 'text' ? [block.text] : [],
    );
    const asSent =
      named !== undefined &&
      (interrupted === undefined || named === interrupted) &&
      !isPartOf(message) &&
      texts.length === 1 &&
      texts[0] === resumeTextAt(messages, at);
    if (!asSent) found = 'uncertain';
    else if (
      !wasRefused(tab, messages, message.id) &&
      (message.id === last || isAnswered(messages, at))
    )
      return 'accepted';
    else found ??= 'saved';
  }
  return found;
}

export async function readDaemonResumeChat(
  target: UsageLimitedChatTarget,
  check?: ResumeCheck,
): Promise<ChatTabsFile> {
  const progress: ReadProgress = { answered: () => undefined };
  const readRows = (
    readBack: ReturnType<typeof newestRows>,
    enough: (messages: readonly PersistedChatMessage[]) => boolean,
  ): Promise<
    | { readonly messages: PersistedChatMessage[] }
    | { readonly error: unknown; readonly messages?: undefined }
  > =>
    orResumeChatUnread(readBack(enough), progress).then(
      (messages) => ({ messages }),
      (error: unknown) => {
        if (
          error instanceof ResumeChatUnreadError &&
          error.failure instanceof NoAnswerError
        )
          throw error;
        return { error };
      },
    );
  const turns = newestRows(target, progress, check !== undefined, 'turns');
  let rows = await readRows(turns, () => true);
  let row = await readDaemonResumeRow(target);
  if (check && rows.messages && row && checksText(row.tab)) {
    const interrupted = await check.interrupted();
    const enough = (messages: readonly PersistedChatMessage[]): boolean => {
      const reached = withoutContext(messages);
      return (
        holdsLatestTurn(reached) && holdsResume(reached, check.ids, interrupted)
      );
    };
    if (!enough(rows.messages)) {
      rows = await readRows(turns, enough);
      row = await readDaemonResumeRow(target);
    }
    const { messages } = rows;
    const taken = row && takenPrompt(row, messages ?? []);
    if (
      messages?.some(
        ({ id }, at) =>
          check.ids.has(id) &&
          id !== taken &&
          !isAnswered(messages, at) &&
          leavesGap(messages, at),
      )
    ) {
      const every = await readRows(newestRows(target, progress, true), enough);
      row = await readDaemonResumeRow(target);
      if (
        every.messages ||
        !(every.error instanceof ResumeChatUnreadError) ||
        !(every.error.failure instanceof TooManyPagesError)
      )
        rows = every;
    }
  }
  let namedBefore = false;
  for (
    let reads = 0;
    !check && !namedBefore && reads < MAX_NAMED_READS && row && rows.messages;
    reads += 1
  ) {
    const named: string | undefined = row.tab.lastAcceptedUserMessageId;
    if (
      named === undefined ||
      rows.messages.some(({ id }) => id === named) ||
      answeredPrompt(row, rows.messages) < 0
    )
      break;
    rows = await readRows(
      newestRows(target, progress, false, 'turns'),
      () => true,
    );
    row = await readDaemonResumeRow(target);
    namedBefore = row?.tab.lastAcceptedUserMessageId === named;
  }
  if (!row) return { version: 1, activeTabId: '', tabs: [] };
  if (!rows.messages)
    throw rows.error instanceof ResumeChatUnreadError
      ? rows.error
      : new ResumeChatUnreadError(rows.error);
  const { messages } = rows;
  const { tab } = row;
  const accepted = check
    ? takenPrompt(row, messages)
    : lastTakenPrompt(row, messages, namedBefore);
  return {
    version: 1,
    activeTabId: '',
    tabs: [
      {
        ...tab,
        messages,
        lastAcceptedUserMessageId: accepted,
        ...(tab.transcript && {
          transcript: {
            ...tab.transcript,
            lastMessageAt: messages.reduce(
              (latest, { timestamp }) => Math.max(latest, timestamp),
              0,
            ),
          },
        }),
      },
    ],
  };
}

const UNREAD_RETRY_MS = 30_000;
interface FailedResumeRead {
  readonly attempt: number;
  readonly away: boolean;
  readonly waitsFor: string;
}
const unread = new Map<string, FailedResumeRead & { until: number }>();
let attempts = 0;

const readKey = ({
  projectId,
  worktreeId,
  chatId,
}: UsageLimitedChatTarget): string =>
  JSON.stringify([projectId, worktreeId, chatId]);

export function failedResumeRead(
  target: UsageLimitedChatTarget,
): FailedResumeRead | undefined {
  return unread.get(readKey(target));
}

export async function readBeforeResumeStart<Answer>(
  target: UsageLimitedChatTarget,
  read: () => Promise<Answer>,
): Promise<Answer | 'unread' | undefined> {
  if (!resumeChatsOnDaemon()) return read();
  const key = readKey(target);
  const before = unread.get(key);
  if (before && before.until > Date.now()) return 'unread';
  try {
    const answer = await read();
    unread.delete(key);
    return answer;
  } catch (error) {
    if (
      !(error instanceof ResumeChatUnreadError) ||
      error instanceof ResumeChatExpiredError
    ) {
      unread.delete(key);
      return undefined;
    }
    unread.set(key, {
      until: Date.now() + UNREAD_RETRY_MS,
      attempt: (attempts += 1),
      away: error.away,
      waitsFor: error.waitsFor,
    });
    logMainProcessWarn(
      '[resume-chat-reads] A queued resume waits: its chat could not be read',
      error.failure,
    );
    return 'unread';
  }
}

export const RESUME_UNCHECKED =
  'This resume waits until the background service can check what happened to it.';

type ReconciledResume = {
  status: 'waiting' | 'resumed' | 'skipped' | 'failed';
  error?: string;
};

export async function reconcileResumeOrWait(
  entry: ResumeQueueEntry,
  reconcile: (entry: ResumeQueueEntry) => Promise<ReconciledResume>,
): Promise<ReconciledResume> {
  if (Date.now() - limitReachedAt < 1_000)
    return { status: 'waiting', error: RESUME_UNCHECKED };
  try {
    return await reconcile(entry);
  } catch (error) {
    if (error instanceof ResumeChatExpiredError)
      return { status: 'failed', error: error.message };
    if (!(error instanceof ResumeChatUnreadError)) throw error;
    return { status: 'waiting', error: RESUME_UNCHECKED };
  }
}

export async function dispatchCheckedResume(
  entry: ResumeQueueEntry,
  reconcile: (entry: ResumeQueueEntry) => Promise<ReconciledResume>,
  dispatch: (entry: ResumeQueueEntry) => Promise<'resumed' | 'skipped'>,
): Promise<'resumed' | 'skipped'> {
  const unchecked = entry.error === RESUME_UNCHECKED;
  try {
    if (unchecked) {
      const { status, error } = await reconcile(entry);
      if (status === 'failed') throw new Error(error);
      if (status !== 'waiting') return status;
    }
    return await dispatch(entry);
  } catch (error) {
    const retry = resumeRetryOf(error);
    if (!retry) throw error;
    throw unchecked
      ? new ResumeQueueEntryRetryError(RESUME_UNCHECKED, retry.counts)
      : retry;
  }
}
