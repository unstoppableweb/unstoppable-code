import { randomUUID } from 'node:crypto';
import {
  inputHistoryVerdict,
  isHistoryCandidate,
  isInputLedger,
  resolveInputHistoryNotDelivered,
  type InputLedger,
  type InputRow,
} from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import type { ChatStateCommit } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  MAIN_HOSTED_HISTORY_ATTEMPTS_MAX,
  type MainHostedHistoryVerdict,
} from '@canopy/protocol/canopy-core';
import { ChatTurnLaunchAttemptsView } from './chat-host-ports';
import { underOwnWorktreeId } from './chat-host-queue';
import { requeueAtHead } from './chat-host-requeue';
import { runWorkflowScopeHostWork } from './chat-host-workflow-scopes';
import { commitInputDelivery } from './chat-input-delivery-commit';
import type { DaemonChatMainHosted } from './chat-turn-main-hosted';

type State = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type Mutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type Tab = State['tabsFile']['tabs'][number];
type Attempt = InputRow['attempts'][number];

interface Target {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

interface UnsureChat {
  readonly target: Target;
  readonly asked: Set<string>;
  live: boolean;
  running: boolean;
  again: boolean;
  held: boolean;
  next: number;
}

export interface DaemonChatInputHistoryOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly mainHosted: Pick<
    DaemonChatMainHosted,
    'readHistory' | 'noteHistoryRead' | 'onLeasesChanged' | 'offersServed'
  >;
  readonly runsHere: (attemptRef: string) => boolean;
  readonly wakeQueue: (target: Target) => void | Promise<void>;
  readonly now?: () => number;
  readonly onError: (error: unknown, context: string) => void;
}

export interface DaemonChatInputHistory {
  committed(commit: ChatStateCommit): void;
  found(target: Target): void;
  turnEnded(target: Target): void;
  dispose(): void;
}

const LIVE: ReadonlySet<string> = new Set([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

const keyOf = ({ projectId, worktreeId, chatId }: Target): string =>
  JSON.stringify([projectId, worktreeId, chatId]);

const readable = (
  attempt: Attempt,
): attempt is Attempt & { target: NonNullable<Attempt['target']> } =>
  attempt.target !== undefined && attempt.pickedUpAt === undefined;

function unsureRows(ledger: unknown): readonly InputRow[] {
  return isInputLedger(ledger)
    ? ledger.rows.filter(
        (row) =>
          row.state === 'uncertain' &&
          row.currentAttemptId !== undefined &&
          isHistoryCandidate(row) &&
          row.attempts.some(readable),
      )
    : [];
}

const tabOf = (state: State, chatId: string): Tab | undefined =>
  state.tabsFile.tabs.find(({ id, kind }) => id === chatId && kind !== 'file');

function rowStill(
  state: State,
  chatId: string,
  asked: InputRow,
  epoch: number,
): { readonly ledger: InputLedger; readonly row: InputRow } | undefined {
  const ledger = tabOf(state, chatId)?.inputDelivery;
  if (!isInputLedger(ledger) || ledger.epoch !== epoch) return undefined;
  const row = ledger.rows.find(({ id }) => id === asked.id);
  if (!row) return undefined;
  return row.currentAttemptId === asked.currentAttemptId &&
    row.attempts.length === asked.attempts.length
    ? { ledger, row }
    : undefined;
}

export function createDaemonChatInputHistory(
  options: DaemonChatInputHistoryOptions,
): DaemonChatInputHistory {
  const now = options.now ?? Date.now;
  const chats = new Map<string, UnsureChat>();
  let reads: Promise<void> = Promise.resolve();
  let disposed = false;

  const savePickup = async (
    repository: ChatStateV2Repository,
    { chatId, ...scope }: Target,
    row: InputRow,
    attempt: Attempt,
    epoch: number,
  ): Promise<void> => {
    const run = attempt.rootUserMessageId ?? row.id;
    const mutationId = `history:${attempt.id}:${randomUUID()}`;
    let marks = false;
    let observed = false;
    const save = commitInputDelivery(
      {
        getRepository: () => repository,
        now,
        only: (current) => {
          const still = rowStill(current, chatId, row, epoch);
          marks =
            still !== undefined &&
            still.row.attempts.some(
              ({ id, pickedUpAt }) =>
                id === attempt.id && pickedUpAt === undefined,
            );
          if (marks) options.mainHosted.noteHistoryRead(attempt.id, true);
          return still !== undefined;
        },
      },
      { messageId: run },
      {
        scope,
        chatId,
        turnRunId: run,
        mutationId,
        event: {
          type: 'canopy_input_delivery',
          provider: attempt.provider,
          generation: attempt.generation,
          attemptId: attempt.id,
          phase: 'picked-up',
        },
        _meta: { idempotencyKey: mutationId },
      },
    );
    try {
      ({ observed } = await save);
    } finally {
      if (marks && !observed)
        options.mainHosted.noteHistoryRead(attempt.id, false);
    }
  };

  const saveNotDelivered = async (
    repository: ChatStateV2Repository,
    target: Target,
    asked: InputRow,
    epoch: number,
  ): Promise<void> => {
    const { chatId, ...scope } = target;
    let requeued = false;
    await repository.transactWith(
      scope,
      (current, _revision, { turnLaunchAttempts }): Mutation[] => {
        requeued = false;
        const still = rowStill(current, chatId, asked, epoch);
        if (still?.row.state !== 'uncertain') return [];
        const at = now();
        const settled = resolveInputHistoryNotDelivered(
          still.ledger,
          asked.id,
          asked.currentAttemptId ?? '',
          epoch,
          at,
        );
        if (settled === still.ledger) return [];
        const generated = settled.rows.some(
          ({ id, ordinaryContinuation }) =>
            id === asked.id && ordinaryContinuation !== undefined,
        );
        const ledger: InputLedger = {
          ...settled,
          rows: settled.rows.map((row) => {
            if (row.id !== asked.id) return row;
            const { ordinaryContinuation: _continuation, ...kept } = row;
            void _continuation;
            return kept;
          }),
        };
        const paired =
          asked.payload.remoteInput !== true ||
          turnLaunchAttempts?.forMessage(chatId, asked.id) !== undefined;
        const back =
          generated && paired && turnLaunchAttempts
            ? requeueAtHead(
                current,
                chatId,
                ledger,
                new Set([asked.id]),
                turnLaunchAttempts,
                at,
                options.mainHosted.offersServed,
              )
            : undefined;
        requeued = back !== undefined;
        return [
          {
            type: 'tab.metadata_patched',
            tabId: chatId,
            patch: { inputDelivery: back?.ledger ?? ledger },
          },
          ...(back
            ? [
                {
                  type: 'runtime.patched' as const,
                  chatId,
                  runtime: LIVE.has(back.runtime.status)
                    ? back.runtime
                    : { ...back.runtime, status: 'queued' as const },
                },
              ]
            : []),
        ];
      },
      { source: 'automation', chatIds: [chatId] },
    );
    if (requeued) await options.wakeQueue(target);
  };

  const readRow = async (
    repository: ChatStateV2Repository,
    chat: UnsureChat,
    tab: Tab,
    row: InputRow,
    epoch: number,
    limit: number,
  ): Promise<number | undefined> => {
    const { projectId, worktreeId, chatId } = chat.target;
    const attempts = row.attempts.filter(readable).slice(0, limit);
    const answers = await options.mainHosted.readHistory({
      scope: { workspaceId: projectId, worktreeId },
      chatId,
      messageId: row.id,
      ...(tab.interfaceMode && { interfaceMode: tab.interfaceMode }),
      ...(tab.selectedRepoId && { selectedRepoId: tab.selectedRepoId }),
      attemptCount: row.attempts.length,
      attempts: attempts.map((attempt) => ({
        attemptId: attempt.id,
        provider: attempt.provider,
        createdAtMs: attempt.createdAt,
        target:
          attempt.provider === 'codex' &&
          attempt.target.turnId === undefined &&
          attempt.providerTurnId !== undefined
            ? { ...attempt.target, turnId: attempt.providerTurnId }
            : attempt.target,
      })),
    });
    if (!answers) return undefined;
    if (row.currentAttemptId !== undefined)
      chat.asked.add(row.currentAttemptId);
    const results = new Map<string, MainHostedHistoryVerdict>(
      answers.map(({ attemptId, verdict }) => [attemptId, verdict]),
    );
    const verdict = inputHistoryVerdict(row, results);
    if (verdict.kind === 'not-found')
      await saveNotDelivered(repository, chat.target, row, epoch);
    if (verdict.kind === 'found')
      for (const attempt of attempts)
        if (results.get(attempt.id) === 'found')
          await savePickup(repository, chat.target, row, attempt, epoch);
    return attempts.length;
  };

  const joinsRunningTurn = (
    launches: ChatTurnLaunchAttemptsView,
    chatId: string,
    row: InputRow,
  ): boolean =>
    row.attempts.some((attempt) => {
      if (!readable(attempt) || attempt.rootUserMessageId === undefined)
        return false;
      const run = launches.forMessage(chatId, attempt.rootUserMessageId);
      return (
        run?.state === 'accepted' &&
        run.claim !== undefined &&
        run.claim.host === undefined &&
        options.runsHere(run.attemptRef)
      );
    });

  const readChat = async (key: string, chat: UnsureChat): Promise<void> => {
    const repository = disposed ? undefined : options.getRepository();
    if (!repository) return;
    const { chatId, ...scope } = chat.target;
    const tab = tabOf(
      await repository.getState(scope, { chatIds: [] }),
      chatId,
    );
    const ledger = tab?.inputDelivery;
    const unsure = unsureRows(ledger);
    if (!tab || !isInputLedger(ledger) || unsure.length === 0) {
      if (!chat.again) chats.delete(key);
      return;
    }
    chat.held = true;
    const launches = new ChatTurnLaunchAttemptsView(
      await repository.getTurnLaunchAttempts(scope),
      0,
    );
    const rows = unsure.filter(
      (row) => !joinsRunningTurn(launches, chatId, row),
    );
    chat.held = rows.length < unsure.length;
    if (rows.length === 0) return;
    let left = MAIN_HOSTED_HISTORY_ATTEMPTS_MAX;
    const first = chat.next % rows.length;
    for (const [offset, row] of [
      ...rows.slice(first),
      ...rows.slice(0, first),
    ].entries()) {
      if (disposed || left <= 0) return;
      const read = await readRow(
        repository,
        chat,
        tab,
        row,
        ledger.epoch,
        left,
      );
      if (read === undefined) return;
      left -= read;
      if (left <= 0) chat.next = (first + offset + 1) % rows.length;
    }
  };

  const read = (key: string, chat: UnsureChat): void => {
    if (disposed) return;
    if (chat.running) {
      chat.again = true;
      return;
    }
    chat.running = true;
    reads = reads.then(async () => {
      do {
        chat.again = false;
        await runWorkflowScopeHostWork([chat.target], () =>
          readChat(key, chat),
        ).catch((error: unknown) =>
          options.onError(error, 'chat-host:input-history'),
        );
      } while (chat.again && !disposed);
      chat.running = false;
    });
  };

  const note = (target: Target): UnsureChat => {
    const key = keyOf(target);
    const known = chats.get(key);
    if (known) return known;
    const chat: UnsureChat = {
      target,
      asked: new Set(),
      live: true,
      running: false,
      again: false,
      held: false,
      next: 0,
    };
    chats.set(key, chat);
    return chat;
  };

  const targetOf = (
    { projectId, worktreeId }: Omit<Target, 'chatId'>,
    chatId: string,
  ): Target => underOwnWorktreeId({ projectId, worktreeId, chatId });

  const offLeases = options.mainHosted.onLeasesChanged(() => {
    for (const [key, chat] of chats) read(key, chat);
  });

  return {
    committed: (commit) => {
      const due = new Map<string, UnsureChat>();
      for (const mutation of commit.record.mutations) {
        if (
          mutation.type !== 'tab.metadata_patched' ||
          mutation.patch.inputDelivery === undefined
        )
          continue;
        const rows = unsureRows(mutation.patch.inputDelivery);
        if (rows.length === 0) continue;
        const target = targetOf(commit, mutation.tabId);
        const chat = note(target);
        if (
          rows.some(
            ({ currentAttemptId }) =>
              currentAttemptId !== undefined &&
              !chat.asked.has(currentAttemptId),
          )
        )
          due.set(keyOf(target), chat);
      }
      if (chats.size > 0)
        for (const mutation of commit.record.mutations) {
          if (mutation.type !== 'runtime.patched') continue;
          const key = keyOf(targetOf(commit, mutation.chatId));
          const chat = chats.get(key);
          if (!chat) continue;
          const live = LIVE.has(mutation.runtime.status);
          if (chat.live && !live) due.set(key, chat);
          chat.live = live;
        }
      for (const [key, chat] of due) read(key, chat);
    },
    found: (target) => {
      const own = targetOf(target, target.chatId);
      read(keyOf(own), note(own));
    },
    turnEnded: (target) => {
      const key = keyOf(targetOf(target, target.chatId));
      const chat = chats.get(key);
      if (chat?.held) read(key, chat);
    },
    dispose: () => {
      disposed = true;
      offLeases();
      chats.clear();
    },
  };
}
