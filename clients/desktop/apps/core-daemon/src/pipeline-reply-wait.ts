import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readChatSecretPresence } from '@canopy/core-runtime/node/agent/secrets';
import {
  answerReplyWait,
  ChatStateUnreadableError,
  createChatReplyWaitDeps,
  launchedChatInput,
  launchedTurnEnd,
  launchedTurnState,
  readLaunchAttempts,
  readRecordedReply,
  recordedActiveInput,
  recordedTurnOutcome,
  replyDeadlineFailure,
  replyTimeoutFailure,
  resumesAfterToolSignIn,
  resolveTurnSuccession,
  type AgentReplyWaitDeps,
  type ReplyRepository,
  type ReplyResult,
  type ReplySource,
  type LaunchedTurns,
  type ReplyTarget,
} from '@canopy/core-runtime/node/chat/reply-wait';
import { isWorkspaceId } from '@canopy/core-runtime/node/identifiers';
import {
  readPipelineAccess,
  type PipelineHostSettlement,
  type PipelineNoAppRun,
} from '@canopy/core-runtime/node/pipeline/host';
import {
  hostArtifactsDir,
  REPLY_READ_MARGIN_MINUTES,
} from '@canopy/core-runtime/node/pipeline/host/step-artifacts';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  readWorkspaceIndex,
  readWorktreeList,
} from '@canopy/core-runtime/node/workspace/read-formats';
import type { WorkerPipelineHostRequest } from '@canopy/protocol/canopy-core';
import {
  classifyChatScopeProject,
  COWORK_HOME_WORKTREE_ID,
} from '@canopy/protocol/chat-targets';
import {
  isOrgDefaultCoworkWorkspaceId,
  orgDefaultCoworkWorkspaceId,
} from '@canopy/protocol/ui-labels';
import {
  isSameWorkspaceContext,
  parseWorkspaceContext,
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { classifyPersistedWorkspaceOwner } from '@canopy/protocol/workspace-owner';
import { isDaemonWorkflowChatScope } from './chat-host-events';
import type { DaemonPipelineNoAppOwnerOptions } from './pipeline-no-app-owner';
import { PipelineNoAppRefusal as Refusal } from './pipeline-no-app-refusal';
import {
  atomicWriteFile,
  findWorkEntryInDataRoot,
  readConfinedFileUtf8,
} from './telemetry-sync/data-root-readers';

type Action = Extract<
  WorkerPipelineHostRequest['request'],
  { action: 'wait-for-agent-reply' }
>;
type ProjectChat = Extract<Action['chat'], { kind: 'project' }>;
type Outputs = Record<string, string>;

function needsDesktop(): Refusal {
  return new Refusal('needs_desktop', 'This step needs the desktop app.');
}

function emptyOutputs(): Outputs {
  return {
    reply_state: '',
    reply_message_id: '',
    turn_id: '',
    reply_text: '',
    reply_truncated: 'false',
    reply_file: '',
    billing_owner: '',
  };
}

function settlement(
  result:
    | ReplyResult
    | {
        status: 'failure';
        failureReason: Refusal['reason'] | null;
        error: string;
        outputs: Outputs;
      },
  finalized = false,
): PipelineHostSettlement {
  const { reply_file = '', ...outputs } = result.outputs;
  return {
    kind: 'settled',
    result:
      result.status === 'success'
        ? { status: 'success', outputs }
        : {
            status: 'failure',
            failureReason: result.failureReason,
            message: result.error.slice(0, 4096),
            outputs,
            ...('creditsRefusal' in result &&
              result.creditsRefusal && {
                creditsRefusal: result.creditsRefusal,
              }),
          },
    values: {
      pathOutputs: { reply_file },
      timeout: finalized ? 'finalized' : 'none',
    },
  };
}

function uncheckedProject(projectId: string): Refusal {
  return new Refusal(
    'owner_context_unavailable',
    `Project \`${projectId}\` can't be checked right now. Try again.`,
  );
}

async function resolveChatTask(
  options: DaemonPipelineNoAppOwnerOptions,
  chat: ProjectChat,
  owner: WorkspaceContext,
): Promise<{ target: ReplyTarget; binding: string }> {
  const { dataRoot } = options;
  const { projectId, taskId, chatId } = chat;
  const hidden = new Refusal(
    'not_found',
    `Project \`${projectId}\` isn't available to this pipeline`,
  );
  const unchecked = uncheckedProject(projectId);
  const missing = new Refusal(
    'not_found',
    `Task \`${taskId}\` isn't in project \`${projectId}\``,
  );
  if (
    !isWorkspaceId(projectId) ||
    classifyChatScopeProject(projectId) !== 'workspace' ||
    isDaemonWorkflowChatScope(projectId, taskId)
  )
    throw hidden;
  const read = async (...parts: string[]): Promise<string> => {
    try {
      return await readConfinedFileUtf8(
        dataRoot,
        join(dataRoot, 'workspaces', ...parts),
        4 * 1024 * 1024,
      );
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT')
        throw parts.includes('worktrees.json') ? missing : hidden;
      throw unchecked;
    }
  };
  const index = readWorkspaceIndex(
    { state: 'present', raw: await read('index.json') },
    () => undefined,
  );
  if (index.authority !== 'ok') throw unchecked;
  const entries = index.entries.filter((entry) => entry.id === projectId);
  const entry = entries[0];
  if (entries.length !== 1 || !entry) throw hidden;
  const raw = await read(projectId, 'workspace.json');
  let manifest: unknown;
  try {
    manifest = JSON.parse(raw);
  } catch {
    throw unchecked;
  }
  if (
    !isRecord(manifest) ||
    manifest.version !== 1 ||
    (manifest.id !== undefined && manifest.id !== projectId) ||
    manifest.type !== entry.type
  )
    throw unchecked;
  const saved = classifyPersistedWorkspaceOwner(manifest.owner);
  if (saved.kind === 'malformed') throw unchecked;
  if (
    saved.kind === 'organization' &&
    (owner.kind !== 'organization' ||
      saved.owner.organizationId !== owner.organizationId)
  )
    throw hidden;
  if (
    isOrgDefaultCoworkWorkspaceId(projectId) &&
    (saved.kind !== 'organization' ||
      orgDefaultCoworkWorkspaceId(saved.owner.organizationId) !== projectId)
  )
    throw hidden;
  const work = await options.workOwnership(projectId);
  if (work.kind === 'unknown') throw unchecked;
  if (!isSameWorkspaceContext(work, owner)) throw hidden;
  const access = await options.canAccess(work);
  if (access === undefined) throw unchecked;
  if (!access) throw hidden;
  if (saved.kind === 'organization') {
    const eligible = await options.eligibleOrganization?.(
      saved.owner.organizationId,
      entry.type === 'cowork',
    );
    if (eligible === undefined) throw unchecked;
    if (!eligible) throw hidden;
  }
  if (taskId === COWORK_HOME_WORKTREE_ID) throw missing;
  let worktreeId = taskId;
  let createdAt: string | undefined;
  if (entry.type === 'cowork') {
    const row = await findWorkEntryInDataRoot(dataRoot, projectId, taskId);
    if (row === 'unreadable') throw unchecked;
    if (row === 'missing') throw missing;
    createdAt = row.createdAt;
  } else {
    const list = readWorktreeList(
      { state: 'present', raw: await read(projectId, 'worktrees.json') },
      projectId,
    );
    if (list.authority !== 'ok' || !list.complete) throw unchecked;
    const rows = list.worktrees.filter(
      (item) => item.uuid === taskId || item.storageKey === taskId,
    );
    const row = rows[0];
    if (rows.length !== 1 || !row || row.hidden === true) throw missing;
    worktreeId = row.uuid;
    createdAt = row.createdAt;
  }
  if (isDaemonWorkflowChatScope(projectId, worktreeId)) throw hidden;
  return {
    target: { projectId, worktreeId, chatId },
    binding: JSON.stringify([
      projectId,
      entry.type,
      saved,
      worktreeId,
      createdAt,
      owner,
    ]),
  };
}

const UNREADABLE_RETRY_MS = 1_000;

async function untilReadable<T>(
  signal: AbortSignal,
  read: () => Promise<T>,
): Promise<T> {
  for (;;) {
    signal.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      if (!(error instanceof ChatStateUnreadableError)) throw error;
    }
    await delay(UNREADABLE_RETRY_MS, undefined, { signal });
  }
}

async function ifUnreadable<T, U>(
  read: Promise<T>,
  unknown: U,
): Promise<T | U> {
  try {
    return await read;
  } catch (error) {
    if (error instanceof ChatStateUnreadableError) return unknown;
    throw error;
  }
}

function replyFileIn(dir: string): string {
  return join(dir, 'reply.md');
}

async function removeReply(dir: string, withdrawn: AbortSignal): Promise<void> {
  if (withdrawn.aborted) return;
  await rm(replyFileIn(dir), { force: true }).catch(() => undefined);
}

interface Pin {
  binding: string;
  chatId: string;
  messageId?: string;
  queuedUserMessageId?: string;
  turnId?: string;
}

async function readAttempt(
  root: string,
  file: string,
  initial: Pin,
): Promise<Pin> {
  let value: unknown;
  try {
    value = JSON.parse(await readConfinedFileUtf8(root, file, 64 * 1024));
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return initial;
    throw error;
  }
  if (
    !isRecord(value) ||
    value.binding !== initial.binding ||
    value.chatId !== initial.chatId ||
    value.messageId !== initial.messageId ||
    (value.turnId !== undefined &&
      (typeof value.turnId !== 'string' || !value.turnId)) ||
    (value.queuedUserMessageId !== undefined &&
      (typeof value.queuedUserMessageId !== 'string' ||
        !value.queuedUserMessageId))
  )
    throw needsDesktop();
  return {
    ...initial,
    ...(value.turnId && { turnId: value.turnId }),
    ...(value.queuedUserMessageId && {
      queuedUserMessageId: value.queuedUserMessageId,
    }),
  };
}

async function waitForChat(
  options: DaemonPipelineNoAppOwnerOptions,
  source: ReplySource,
  chat: ProjectChat,
  owner: WorkspaceContext,
  action: Action,
  dir: string,
  outputs: Outputs,
  startedAt: number,
  deadlineAt: number,
  signal: AbortSignal,
  withdrawn: AbortSignal,
  admitProject: (projectId: string) => Promise<void>,
): Promise<ReplyResult> {
  const { dataRoot } = options;
  await admitProject(chat.projectId);
  const { target, binding } = await resolveChatTask(options, chat, owner);
  const { projectId, worktreeId, chatId } = target;
  const gone = new Refusal(
    'not_found',
    `Chat \`${chatId}\` isn't in task \`${worktreeId}\``,
  );
  const notKnownYet = (error: unknown): Error => {
    signal.throwIfAborted();
    return error instanceof Refusal &&
      error.reason !== 'owner_context_unavailable'
      ? error
      : new ChatStateUnreadableError(uncheckedProject(projectId).message, {
          cause: error,
        });
  };
  const checkTask = async (): Promise<void> => {
    const current = await resolveChatTask(options, chat, owner).catch(
      (error: unknown) => {
        throw notKnownYet(error);
      },
    );
    if (current.binding !== binding) throw gone;
  };
  let removed = false;
  const failedReads = new Set<keyof ReplyRepository>();
  let createdAt: string | undefined;
  const readable = async <T>(
    name: keyof ReplyRepository,
    read: () => Promise<T>,
  ): Promise<T> => {
    if (failedReads.has(name)) await checkTask();
    try {
      const value = await read();
      failedReads.delete(name);
      return value;
    } catch (error) {
      signal.throwIfAborted();
      if (removed) throw gone;
      if (error instanceof Refusal) throw error;
      failedReads.add(name);
      throw new ChatStateUnreadableError("The chat can't be read right now.", {
        cause: error,
      });
    }
  };
  const repository: ReplyRepository = {
    getState: (...args) =>
      readable('getState', () => source.repository.getState(...args)),
    getTurnLaunchAttempts: (...args) =>
      readable('getTurnLaunchAttempts', () =>
        source.repository.getTurnLaunchAttempts(...args),
      ),
    hasMessage: (...args) =>
      readable('hasMessage', () => source.repository.hasMessage(...args)),
    page: (...args) => readable('page', () => source.repository.page(...args)),
  };
  type State = Awaited<ReturnType<ReplyRepository['getState']>>;
  const snapshot = async (
    full = false,
  ): Promise<{
    state: State;
    tab: State['tabsFile']['tabs'][number];
    runtime: State['runtimeByChatId'][string] | undefined;
  }> => {
    signal.throwIfAborted();
    if (removed) throw gone;
    const state = await repository.getState(
      target,
      full ? { chatIds: [chatId], fullTranscript: true } : {},
      { initializeIfMissing: false },
    );
    signal.throwIfAborted();
    const tab = state.tabsFile.tabs.find((row) => row.id === chatId);
    if (
      removed ||
      !tab ||
      tab.kind === 'file' ||
      !tab.createdAt ||
      (createdAt !== undefined && createdAt !== tab.createdAt)
    )
      throw gone;
    if (tab.interfaceMode === 'claude-code' || tab.interfaceMode === 'auto')
      throw needsDesktop();
    if (tab.executionContext !== undefined) {
      const recorded = parseWorkspaceContext(tab.executionContext);
      if (!recorded || !isSameWorkspaceContext(recorded, owner)) throw gone;
    }
    createdAt = tab.createdAt;
    return { state, tab, runtime: state.runtimeByChatId[chatId] };
  };
  const authorize = (): Promise<void> =>
    untilReadable(signal, async () => {
      for (let retry = false; ; retry = true) {
        signal.throwIfAborted();
        let allowed: boolean;
        try {
          const current = await readPipelineAccess(
            options.guardAccess,
            signal,
            async () => {
              await admitProject(chat.projectId);
              await checkTask();
              await snapshot();
            },
            () => uncheckedProject(projectId),
            retry,
          );
          allowed = current();
        } catch (error) {
          throw notKnownYet(error);
        }
        if (allowed) return;
      }
    });
  const launched = async (): Promise<
    Awaited<ReturnType<typeof snapshot>> & {
      turns: LaunchedTurns;
      attemptsDropped: boolean;
    }
  > => {
    signal.throwIfAborted();
    const { launchAttempts, attemptsDropped } = await readable(
      'getTurnLaunchAttempts',
      async () =>
        readLaunchAttempts(
          await repository.getTurnLaunchAttempts(target, {
            initializeIfMissing: false,
          }),
        ),
    );
    const current = await snapshot();
    const { runtimeByChatId } = current.state;
    return {
      ...current,
      turns: { launchAttempts, runtimeByChatId },
      attemptsDropped,
    };
  };
  const checkSecrets = async (): Promise<void> => {
    const presence = await readChatSecretPresence({ dataRoot, scope: target });
    if (
      [
        presence.current,
        presence.allChats,
        presence.files,
        presence.ambient,
      ].some((value) => value !== 'absent')
    )
      throw needsDesktop();
  };
  const checkContent = async (): Promise<void> => {
    await checkSecrets();
    await authorize();
  };
  const attemptFile = join(dir, 'binding.json');
  const replyFile = replyFileIn(dir);
  const write = async (file: string, text: string): Promise<void> => {
    signal.throwIfAborted();
    await atomicWriteFile(file, text, { dataRoot, durable: true });
  };
  const initial = await untilReadable(signal, snapshot);
  const pin = await readAttempt(dataRoot, attemptFile, {
    binding: JSON.stringify([binding, initial.tab.createdAt]),
    chatId,
    ...(action.messageId !== undefined && { messageId: action.messageId }),
  });
  const save = (): Promise<void> => write(attemptFile, JSON.stringify(pin));
  const chatDeps = createChatReplyWaitDeps(
    { scope: { workspaceId: projectId, worktreeId, chatId } },
    {
      ...(pin.queuedUserMessageId && {
        queuedUserMessageId: pin.queuedUserMessageId,
      }),
      onQueued: async (id) => {
        pin.queuedUserMessageId = id;
        await save();
      },
      readSnapshot: async () => (await snapshot()).state,
      activeInput: async () => {
        const { tab, runtime, turns } = await launched();
        return (
          launchedChatInput(turns, chatId, Date.now) ??
          recordedActiveInput(tab, runtime) ??
          (runtime?.turn?.current || runtime?.queuedMessageIds.length
            ? { state: 'unknown' }
            : { state: 'idle' })
        );
      },
      latestSettledTurnId: async () => {
        const page = await repository.page(
          target,
          chatId,
          undefined,
          undefined,
          { view: 'turns' },
        );
        const { tab, turns, attemptsDropped } = await launched();
        const newestFirst = [...(page.turns ?? [])].sort(
          (a, b) => b.start - a.start || b.end - a.end,
        );
        for (const turn of newestFirst) {
          if (turn.complete) return turn.id;
          const end =
            launchedTurnState(turns, tab, turn.id, Date.now) ??
            (attemptsDropped ? 'open' : undefined);
          if (end === 'ended') return turn.id;
          if (end === 'open') return undefined;
        }
        return null;
      },
      chatState: {
        subscribe: (listener) =>
          source.subscribe((event) => {
            if (
              event.projectId !== projectId ||
              event.worktreeId !== worktreeId
            )
              return;
            if (
              event.changes.some(
                (change) =>
                  change.type === 'tab.removed' && change.tabId === chatId,
              )
            )
              removed = true;
            listener(event);
          }),
        hasTranscriptMessage: (_scope, _chat, id) =>
          repository.hasMessage(target, chatId, id),
        settledTurn: async ({ userMessageId }) => {
          const { tab, runtime, turns, attemptsDropped } = await launched();
          const ended = resolveTurnSuccession(
            tab.interruptedTurns,
            userMessageId,
          );
          const end =
            ended.abandoned || ended.awaitingResume
              ? undefined
              : resumesAfterToolSignIn(
                    turns,
                    tab,
                    ended.userMessageId,
                    Date.now(),
                  )
                ? ({ outcome: 'pending' } as const)
                : launchedTurnEnd(turns, tab, ended.userMessageId);
          const lost = !end && !ended.abandoned && attemptsDropped;
          const outcome =
            end?.outcome ??
            (lost
              ? 'pending'
              : await recordedTurnOutcome(
                  tab,
                  runtime,
                  userMessageId,
                  (id) => Promise.resolve(source.holdsUserMessage(target, id)),
                  async () => (await snapshot(true)).tab.messages,
                ));
          const endedAt = tab.turnEnds?.[ended.userMessageId]?.endedAt;
          return {
            outcome,
            userMessageId: ended.userMessageId,
            abandoned: ended.abandoned || end?.abandoned === true,
            ...(endedAt !== undefined && { endedAt }),
            acceptanceUnrecorded:
              !ended.awaitingResume &&
              !end &&
              !lost &&
              tab.lastAcceptedUserMessageId === undefined,
          };
        },
      },
    },
  );
  const deps: AgentReplyWaitDeps = {
    ...chatDeps,
    settle: (turnId) =>
      ifUnreadable(chatDeps.settle(turnId), {
        outcome: 'pending',
        endedTurnId: turnId,
        abandoned: false,
      } as const),
    creditRefused: (turnId) =>
      untilReadable(
        signal,
        async () => (await chatDeps.creditRefused?.(turnId)) === true,
      ),
    refusalSignInProvider: (turnId) =>
      untilReadable(
        signal,
        async () => await chatDeps.refusalSignInProvider?.(turnId),
      ),
    refusalBillingOwner: (turnId) =>
      untilReadable(
        signal,
        async () => await chatDeps.refusalBillingOwner?.(turnId),
      ),
  };
  try {
    await checkSecrets();
    const result = await answerReplyWait(
      {
        ...action,
        chatId,
        runOwner: owner,
        startedAt,
        deadlineAt,
        signal,
        recheckMs: 5000,
        ...(pin.turnId && { pinnedTurnId: pin.turnId }),
        pin: async (id) => {
          pin.turnId = id;
          await save();
        },
        billingOwner: () => Promise.resolve(serializeWorkspaceContext(owner)),
        read: async (turnId) => {
          await checkContent();
          const reply = await ifUnreadable(
            readRecordedReply(repository, target, turnId, signal, async () => {
              const { tab, turns } = await launched();
              return (
                launchedTurnState(turns, tab, turnId, Date.now) === 'ended'
              );
            }),
            { kind: 'not_settled' } as const,
          );
          await checkContent();
          return reply;
        },
        writeReply: async (text) => {
          await write(replyFile, text);
          return replyFile;
        },
      },
      deps,
      outputs,
    );
    await authorize();
    return result;
  } catch (error) {
    await removeReply(dir, withdrawn);
    throw error;
  }
}

export async function answerDaemonReplyWait(
  options: DaemonPipelineNoAppOwnerOptions,
  run: PipelineNoAppRun,
  request: WorkerPipelineHostRequest,
  action: Action,
  withdrawn: AbortSignal,
  admitProject: (projectId: string) => Promise<void>,
): Promise<PipelineHostSettlement> {
  const startedAt = Date.now();
  const outputs = emptyOutputs();
  const stop = new AbortController();
  const { chat, replyTimeoutMinutes } = action;
  const deadlineAt = Date.parse(request.deadlineAt);
  const replyEndsAt =
    startedAt +
    replyTimeoutMinutes * 60_000 +
    (options.replyReadMarginMs ?? REPLY_READ_MARGIN_MINUTES * 60_000);
  const endsAt = Math.min(deadlineAt, replyEndsAt);
  let dir: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = (): void => stop.abort();
  const signal = stop.signal;
  const timedOut = async (): Promise<PipelineHostSettlement> => {
    if (dir !== undefined) await removeReply(dir, withdrawn);
    const kept = { ...emptyOutputs(), turn_id: outputs.turn_id ?? '' };
    return replyEndsAt < deadlineAt && Date.now() < deadlineAt
      ? settlement(replyTimeoutFailure(kept, chat.chatId, replyTimeoutMinutes))
      : settlement(replyDeadlineFailure(kept, chat.chatId), true);
  };
  try {
    withdrawn.throwIfAborted();
    if (!Number.isFinite(deadlineAt) || deadlineAt <= Date.now())
      return await timedOut();
    const owner = parseWorkspaceContext(run.identity.owner);
    if (
      !owner ||
      request.owner !== run.identity.owner ||
      !isWorkspaceId(request.executionId)
    )
      throw new Refusal(
        'owner_context_unavailable',
        chat.kind === 'project'
          ? `Project \`${chat.projectId}\` can't be checked right now. Try again.`
          : 'This step needs the desktop app.',
      );
    const source = options.replySource?.();
    if (chat.kind !== 'project' || !source) throw needsDesktop();
    dir = hostArtifactsDir(
      join(options.dataRoot, 'pipeline-executions'),
      request.executionId,
      request.requestId,
    );
    const interrupted = new Promise<never>((_, reject) => {
      signal.addEventListener(
        'abort',
        () => reject(new Error('The wait was cancelled.')),
        { once: true },
      );
      withdrawn.addEventListener('abort', abort, { once: true });
      timer = setTimeout(
        abort,
        Math.min(2_147_483_647, Math.max(0, endsAt - Date.now())),
      );
    });
    const result = await Promise.race([
      waitForChat(
        options,
        source,
        chat,
        owner,
        action,
        dir,
        outputs,
        startedAt,
        deadlineAt,
        signal,
        withdrawn,
        admitProject,
      ),
      interrupted,
    ]);
    return Date.now() >= endsAt ? await timedOut() : settlement(result);
  } catch (error) {
    withdrawn.throwIfAborted();
    if (signal.aborted) return await timedOut();
    return settlement({
      status: 'failure',
      failureReason: error instanceof Refusal ? error.reason : null,
      error:
        error instanceof Refusal
          ? error.message
          : 'The background service could not finish this step.',
      outputs: emptyOutputs(),
    });
  } finally {
    withdrawn.removeEventListener('abort', abort);
    clearTimeout(timer);
    stop.abort();
  }
}
