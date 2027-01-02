import { readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  CODE_REVIEW_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { RETIRED_CODE_REVIEW_CHAT_MESSAGE } from '@canopy/protocol/retired-chat-scopes';
import {
  arm,
  armChatWatcher,
  chatIn,
  COWORK,
  DEFAULTS_PROJECT,
  DEFAULTS_WORKTREE,
  ORGANIZATION,
  PROJECT,
  storedWatchers,
  TASK,
  TIMEOUT_MS,
  useDaemonChats,
  WORKTREE,
  type ArmHost,
  type Chat,
} from './watcher-chat-owners';

const scope = { projectId: PROJECT, worktreeId: WORKTREE };
const UNCHECKED = "Couldn't check this watcher. Try again.";
const STOPPED = 'The watcher was stopped and will be removed.';
const LONG_AGO = new Date(0).toISOString();
const GITHUB_RUN = {
  kind: 'workflow_run' as const,
  repository: 'acme/app',
  runId: '42',
};

type StoredRow = Awaited<ReturnType<typeof storedWatchers>>[number];
interface Service {
  enqueueMutation(step: () => Promise<void>): Promise<void>;
  readFile(): Promise<{ watchers: StoredRow[] }>;
  readSharedWatchers(): Promise<unknown[]>;
  writeFile(file: { watchers: StoredRow[] }): Promise<void>;
  writeStoreCopy(...args: unknown[]): Promise<void>;
  deliverWatcher(row: StoredRow): Promise<void>;
  deliverWatcherMessageToChat(...args: unknown[]): Promise<unknown>;
  replayedDeliveryWasCommitted(row: StoredRow, id: string): Promise<boolean>;
  retryPendingDelivery(id: string, deliveryId: string): Promise<void>;
  applyGitHubWorkflowObservation(seen: {
    observations: object[];
  }): Promise<ReadonlySet<string>>;
  deliverPendingGitHubWatcher(id: string): Promise<void>;
  resumePendingGitHubDeliveries(): Promise<void>;
  reconcileLocalWatchers(generation: number, ids: Set<string>): Promise<void>;
  sendChatWindowCommandWithRetry(): Promise<boolean>;
  isOwnChat(): Promise<boolean>;
  retryWatcherRecovery(
    key: string,
    generation: number,
    run: () => Promise<void>,
  ): void;
  restoreInterruptedLocalCancellations(): Promise<unknown>;
  readonly blockedLocalScopes: Set<string>;
  readonly localScopeFenceWatchers: Map<string, Set<string>>;
  readonly localScopeFenceHolders: Map<string, unknown>;
  readonly pendingScopeReleases: Set<() => Promise<void>>;
  localSchedulerStep(
    id: string,
    mutate: (watcher: StoredRow) => void,
  ): Promise<unknown>;
  readonly surfaces: { deliverWatcherMessage(): Promise<string> };
  readonly configurationGeneration: number;
  readonly pipelineFinishes: Map<string, unknown>;
  readonly presenterHeldWatcherIds: Set<string>;
  readonly githubAdmissionRetryAt: Map<string, number>;
  readonly unsavedGitHubDeliveries: Map<string, unknown>;
  readonly localScheduler: {
    enabled: boolean;
    scanning: boolean;
    generation: number;
    cancel(id: string): Promise<void>;
    rescan(): Promise<void>;
    advance(
      row: unknown,
      signal: AbortSignal,
      generation: number,
    ): Promise<void>;
    deps: {
      list(): Promise<unknown[]>;
      run(): Promise<unknown>;
      modeRefusal?(row: StoredRow): Promise<string | null>;
      deliver(...args: unknown[]): Promise<void>;
    };
  };
}
const serviceOf = ({ watchers }: ArmHost): Service =>
  watchers as unknown as Service;

const trigger = (host: ArmHost): Promise<void> =>
  host.watchers.handleHookTriggeredEvent({
    ...scope,
    triggerName: 'pr:create',
    paused: false,
    configured: true,
    variables: {},
    triggeredAt: new Date().toISOString(),
  });

type ChatRef = Pick<Chat, 'projectId' | 'chatId'>;
async function rowOf(
  { watchers }: ArmHost,
  { projectId, chatId }: ChatRef,
): Promise<StoredRow> {
  const row = (await storedWatchers(watchers)).find(
    ({ destination }) =>
      destination.projectId === projectId && destination.chatId === chatId,
  );
  if (!row) throw new Error('Missing watcher');
  return row;
}
const wakesOf = (host: ArmHost, { projectId, chatId }: ChatRef): number =>
  host.woken.filter(
    (chat) => chat.projectId === projectId && chat.chatId === chatId,
  ).length;
const sendsOf = (host: ArmHost, id: string): number =>
  host.sent.filter((sent) => sent.id === id).length;

async function armed(
  host: ArmHost,
  kind: string,
  chatId: string,
): Promise<Chat> {
  const chat = { ...scope, chatId };
  await host.storeChats(scope, { [chatId]: {} });
  expect(await arm(host.watchers, kind, chat)).toBe('created');
  return chat;
}
const botChat = async (host: ArmHost): Promise<Chat> => ({
  projectId: await host.createBot(),
  worktreeId: BOT_PRIMARY_SCOPE_ID,
  chatId: chatIn(BOT_PRIMARY_SCOPE_ID, 'open'),
});

async function whileOffline(
  host: ArmHost,
  run: () => Promise<void>,
): Promise<void> {
  host.beforeWrite(() => Promise.reject(new Error('offline')));
  try {
    await run();
  } finally {
    host.beforeWrite();
  }
}
async function whileBotsUnreadable(
  host: ArmHost,
  run: () => Promise<void>,
  breakNow = true,
): Promise<void> {
  const bytes = await readFile(host.registryPath);
  try {
    if (breakNow) await writeFile(host.registryPath, '{');
    await run();
  } finally {
    await writeFile(host.registryPath, bytes);
    await host.reloadBots();
  }
}
async function whileScheduling(
  host: ArmHost,
  run: (advance: (row: StoredRow) => Promise<void>) => Promise<void>,
): Promise<void> {
  const { localScheduler: scheduler } = serviceOf(host);
  const { enabled } = scheduler;
  scheduler.enabled = true;
  scheduler.scanning = true;
  try {
    await run((row) =>
      scheduler.advance(
        row,
        new AbortController().signal,
        scheduler.generation,
      ),
    );
  } finally {
    scheduler.enabled = enabled;
    scheduler.scanning = false;
  }
}

async function startsWhenDue(host: ArmHost, row: StoredRow): Promise<boolean> {
  const { localScheduler: scheduler } = serviceOf(host);
  const { enabled } = scheduler;
  const list = jest.spyOn(scheduler.deps, 'list').mockResolvedValue([row]);
  const advance = jest.spyOn(scheduler, 'advance').mockResolvedValue();
  scheduler.enabled = true;
  try {
    await scheduler.rescan();
    await scheduler.cancel(row.id);
    return advance.mock.calls.length > 0;
  } finally {
    scheduler.enabled = enabled;
    list.mockRestore();
    advance.mockRestore();
  }
}

async function whileHoldingRetries(
  host: ArmHost,
  prefix: string,
  run: (retries: ReadonlyArray<() => Promise<void>>) => Promise<void>,
): Promise<void> {
  const service = serviceOf(host);
  const retries: Array<() => Promise<void>> = [];
  const schedule = service.retryWatcherRecovery.bind(service);
  const retry = jest
    .spyOn(service, 'retryWatcherRecovery')
    .mockImplementation((key, generation, again) => {
      if (key.startsWith(prefix)) retries.push(again);
      else schedule(key, generation, again);
    });
  try {
    await run(retries);
  } finally {
    retry.mockRestore();
  }
}
const finishTurn = async (host: ArmHost, chatId: string): Promise<void> => {
  const occurredAt = new Date(Date.now() + 2000).toISOString();
  await host.watchers.handleCanonicalChatTerminalEvent({
    kind: 'terminal',
    eventId: `finished-${chatId}`,
    address: { projectId: PROJECT, taskId: WORKTREE, chatId },
    sourceInputId: 'opening',
    sourceInputAcceptedAt: '',
    occurredAt,
    observedAt: occurredAt,
    evidence: { sourceOwner: { kind: 'personal' } },
    disposition: 'completed',
  });
};

async function waitingOf({ watchers }: ArmHost, id: string): Promise<unknown> {
  const rows = await watchers.list(undefined, 'other', 'waiting');
  return rows.find((row) => row.id === id)?.waiting;
}

async function gitHubWatcher(
  host: ArmHost,
  chat: Chat,
  eventId?: string,
): Promise<{ id: string; row: () => Promise<StoredRow> }> {
  const service = serviceOf(host);
  const { id } = await rowOf(host, chat);
  const run = {
    repository: GITHUB_RUN.repository,
    runId: GITHUB_RUN.runId,
    runAttempt: 1,
  };
  await service.enqueueMutation(async () => {
    const file = await service.readFile();
    const row = file.watchers.find((entry) => entry.id === id);
    if (!row) throw new Error('Missing watcher');
    row.trigger = 'github_workflow_runs_changed';
    row.status = eventId ? 'firing' : 'active';
    row.target = {
      kind: 'github_workflow_runs',
      items: [GITHUB_RUN],
      notifyOn: { statuses: [], conclusions: ['success'], jobConclusions: [] },
      display: { repositories: [GITHUB_RUN.repository], sample: [] },
    };
    row.runtimeState = {
      kind: 'github_workflow_runs',
      items: [
        {
          key: `${GITHUB_RUN.repository}/${GITHUB_RUN.runId}/`,
          runAttempt: 1,
          last: {
            state: { kind: 'intermediate', status: 'in_progress' },
            runAttempt: 1,
            htmlUrl: 'https://github.com/acme/app/actions/runs/42',
            observedAt: LONG_AGO,
          },
        },
      ],
      ...(eventId && {
        pendingDelivery: {
          eventId,
          attempts: 0,
          observedAt: LONG_AGO,
          events: [
            {
              kind: 'workflow_run_transition',
              ...run,
              previous: { kind: 'intermediate', status: 'in_progress' },
              current: { kind: 'terminal', conclusion: 'success' },
              url: 'https://github.com/acme/app/actions/runs/42',
            },
          ],
          consumeAfterDelivery: true,
          nextAttemptAt: LONG_AGO,
        },
      }),
    };
    await service.writeFile(file);
  });
  return { id, row: () => rowOf(host, chat) };
}

export function registerWatcherDeliveryGolden(): void {
  describe('CAN-9905: watcher delivery into chats core-daemon owns', () => {
    const opened = useDaemonChats({ delivery: true });

    it(
      'recognizes a committed delivery before replaying its outbox',
      async () => {
        const host = opened();
        const chat = { ...scope, chatId: 'replay' };
        await host.storeChats(scope, {
          [chat.chatId]: {
            messages: [
              {
                role: 'user',
                id: 'watcher-receipt',
                blocks: [{ type: 'text', text: 'already here' }],
                timestamp: Date.now(),
              },
            ],
          },
        });
        expect(await arm(host.watchers, 'wakeup', chat)).toBe('created');
        const row = await rowOf(host, chat);
        const service = serviceOf(host);
        const wholeChat = jest.spyOn(host.turnReads, 'transcript');
        try {
          expect(
            await service.replayedDeliveryWasCommitted(row, 'receipt'),
          ).toBe(true);
          expect(
            await service.replayedDeliveryWasCommitted(row, 'not-sent'),
          ).toBe(false);
          await expect(
            service.replayedDeliveryWasCommitted(
              {
                ...row,
                destination: { ...row.destination, chatId: 'unlisted' },
              },
              'not-sent',
            ),
          ).rejects.toThrow('The destination chat is gone.');
          const unread = jest
            .spyOn(host.turnReads, 'committed')
            .mockResolvedValueOnce(null);
          expect(
            await service.replayedDeliveryWasCommitted(row, 'not-sent'),
          ).toBe(false);
          unread.mockRestore();
          expect(wholeChat).not.toHaveBeenCalled();
        } finally {
          wholeChat.mockRestore();
        }
        const { projectId: workspaceId, worktreeId } = scope;
        expect(
          await host.readExpiredInQueue(chat, 'core.chat.snapshot.get', {
            scope: { workspaceId, worktreeId },
          }),
        ).toMatchObject({ runtimeCause: 'deadline' });
        jest.useFakeTimers({
          advanceTimers: true,
          doNotFake: ['Date', 'nextTick', 'queueMicrotask', 'setImmediate'],
        });
        try {
          const reached = host.stallNextChatRead();
          const timedOut = expect(
            service.replayedDeliveryWasCommitted(row, 'receipt'),
          ).rejects.toMatchObject({
            cause: { message: 'Watcher delivery receipt read timed out.' },
          });
          const { signal, metadata } = await reached;
          expect(signal.aborted).toBe(false);
          const left = Date.parse(metadata.deadlineAt ?? '') - Date.now();
          expect(left).toBeGreaterThan(0);
          expect(left).toBeLessThanOrEqual(10_000);
          await jest.advanceTimersByTimeAsync(10_000);
          await timedOut;
          expect(signal.aborted).toBe(true);
        } finally {
          jest.useRealTimers();
        }
        expect(await service.replayedDeliveryWasCommitted(row, 'receipt')).toBe(
          true,
        );
      },
      TIMEOUT_MS,
    );

    it(
      'stores the authorized context before the chat takes the message',
      async () => {
        const host = opened();
        const chat = { ...scope, chatId: 'hook-context' };
        await host.storeChats(scope, {
          [chat.chatId]: {
            executionContext: `org:${ORGANIZATION}`,
            title: 'Keep this title',
          },
        });
        expect(await arm(host.watchers, 'hook', chat)).toBe('created');
        await trigger(host);
        expect(host.sent).toHaveLength(1);
        expect(host.sent[0]?.id).toEqual(expect.any(String));
        expect(host.sent[0]?.context).toBe('personal');
        expect(await host.readTab(chat)).toMatchObject({
          title: 'Keep this title',
          executionContext: 'personal',
        });
      },
      TIMEOUT_MS,
    );

    it(
      'refuses a Bot removed after main checked it but before the daemon writes',
      async () => {
        const host = opened();
        const chat = await botChat(host);
        expect(await arm(host.watchers, 'hook', chat)).toBe('created');
        const removed = jest.fn(() => host.removeBot(chat.projectId));
        const start = host.sent.length;
        host.beforeWrite(removed);
        try {
          await trigger(host);
        } finally {
          host.beforeWrite();
        }
        expect(removed).toHaveBeenCalledTimes(1);
        expect(host.sent).toHaveLength(start);
        expect((await host.readTab(chat))?.executionContext).toBeUndefined();
      },
      TIMEOUT_MS,
    );

    it.each(['timeout', 'disconnected session'])(
      'keeps the original delivery through a %s and retries once under its id',
      async (failure) => {
        const host = opened();
        const chat = await armed(
          host,
          'hook',
          'retry-' + failure.replaceAll(' ', '-'),
        );
        const start = host.sent.length;
        const offline = new Error('Daemon disconnected');
        const recover =
          failure === 'disconnected session'
            ? host.failSessions(offline)
            : undefined;
        host.beforeWrite(() =>
          failure === 'timeout'
            ? new Promise<void>(() => undefined)
            : Promise.reject(offline),
        );
        try {
          await trigger(host);
        } finally {
          host.beforeWrite();
          recover?.();
        }
        expect(host.sent).toHaveLength(start);
        const id = (await rowOf(host, chat)).pendingLocalDelivery?.deliveryId;
        expect(id).toEqual(expect.any(String));
        const until = performance.now() + 30_000;
        while (host.sent.length === start && performance.now() < until)
          await new Promise((resolve) => setTimeout(resolve, 50));
        await host.watchers.drain();
        expect(host.sent.slice(start)).toEqual([{ id, context: 'personal' }]);
        expect((await rowOf(host, chat)).status).toBe('fired');
      },
      TIMEOUT_MS,
    );

    it(
      'saves the Bot hook and delivers its sibling during a registry outage',
      async () => {
        const host = opened();
        const bot = await botChat(host);
        expect(await arm(host.watchers, 'hook', bot)).toBe('created');
        const sibling = await armed(host, 'hook', 'hook-sibling');
        await whileBotsUnreadable(host, async () => {
          await trigger(host);
          expect(wakesOf(host, sibling)).toBe(1);
          expect(wakesOf(host, bot)).toBe(0);
        });
        const row = await rowOf(host, bot);
        if (!row.pendingLocalDelivery) throw new Error('Missing deferred hook');
        const id = row.pendingLocalDelivery.deliveryId;
        await serviceOf(host).retryPendingDelivery(row.id, id);
        await serviceOf(host).retryPendingDelivery(row.id, id);
        expect(sendsOf(host, id)).toBe(1);
      },
      TIMEOUT_MS,
    );

    it.each(['two replays follow', 'the app quits'])(
      'delivers a GitHub update once when its save fails and %s',
      async (next) => {
        const host = opened();
        const service = serviceOf(host);
        const chatId = 'github-' + next.replaceAll(' ', '-');
        const eventId = `${chatId}-event`;
        const chat = await armed(host, 'hook', chatId);
        const { id, row } = await gitHubWatcher(host, chat, eventId);
        const save = jest
          .spyOn(service, 'writeStoreCopy')
          .mockRejectedValueOnce(new Error('The save was refused.'));
        try {
          await expect(service.deliverPendingGitHubWatcher(id)).rejects.toThrow(
            'The save was refused.',
          );
        } finally {
          save.mockRestore();
        }
        expect(sendsOf(host, eventId)).toBe(1);
        expect((await row()).status).toBe('firing');
        service.githubAdmissionRetryAt.delete(id);
        if (next === 'the app quits') {
          service.unsavedGitHubDeliveries.clear();
          const receipt = jest
            .spyOn(service, 'replayedDeliveryWasCommitted')
            .mockResolvedValue(true);
          try {
            await service.deliverPendingGitHubWatcher(id);
            expect(receipt).toHaveBeenCalled();
          } finally {
            receipt.mockRestore();
          }
        } else
          await Promise.all([
            service.resumePendingGitHubDeliveries(),
            service.resumePendingGitHubDeliveries(),
          ]);
        expect((await row()).status).toBe('fired');
        expect(sendsOf(host, eventId)).toBe(1);
      },
      TIMEOUT_MS,
    );

    it(
      "keeps a GitHub change read while its Bot can't be read, and sends it once",
      async () => {
        const host = opened();
        const service = serviceOf(host);
        const chat = await botChat(host);
        expect(await arm(host.watchers, 'hook', chat)).toBe('created');
        const { id, row } = await gitHubWatcher(host, chat);
        const change = {
          ...GITHUB_RUN,
          kind: 'snapshot',
          subscriberIds: [id],
          pinnedRunAttempt: 1,
          snapshot: {
            state: { kind: 'terminal', conclusion: 'success' },
            runAttempt: 1,
            htmlUrl: 'https://github.com/acme/app/actions/runs/42',
            observedAt: new Date().toISOString(),
          },
        };
        await whileBotsUnreadable(host, async () => {
          const seen = { observations: [change] };
          const untaken = await service.applyGitHubWorkflowObservation(seen);
          expect(untaken.has(id)).toBe(false);
        });
        const { runtimeState } = await row();
        const eventId =
          runtimeState?.kind === 'github_workflow_runs' &&
          runtimeState.pendingDelivery?.eventId;
        if (!eventId) throw new Error('Missing GitHub delivery');
        expect(sendsOf(host, eventId)).toBe(0);
        service.githubAdmissionRetryAt.delete(id);
        expect(await waitingOf(host, id)).toBeUndefined();
        await service.deliverPendingGitHubWatcher(id);
        expect((await row()).status).toBe('fired');
        expect(sendsOf(host, eventId)).toBe(1);

        const other = await botChat(host);
        expect(await arm(host.watchers, 'hook', other)).toBe('created');
        const unwanted = await gitHubWatcher(host, other, 'github-unwanted');
        const deliver = service.deliverWatcherMessageToChat.bind(service);
        const sending = jest
          .spyOn(service, 'deliverWatcherMessageToChat')
          .mockImplementationOnce((...args) => {
            host.failRead(other.projectId, 1);
            return deliver(...args);
          })
          .mockRejectedValueOnce(new Error('No answer.'));
        const clock = jest.spyOn(Date, 'now');
        const start = Date.now();
        for (const later of [0, 60_000]) {
          clock.mockReturnValue(start + later);
          await service.deliverPendingGitHubWatcher(unwanted.id);
          expect(await waitingOf(host, unwanted.id)).toBe(true);
          expect((await unwanted.row()).deliveryError).toEqual(
            later ? undefined : expect.any(String),
          );
        }
        expect(sending).toHaveBeenCalledTimes(2);
        sending.mockRestore();
        expect(await host.watchers.deleteWatcher(unwanted.id)).toBe(true);
        expect(
          (await storedWatchers(host.watchers)).some(
            (each) => each.id === unwanted.id,
          ),
        ).toBe(false);
        clock.mockReturnValue(start + 180_000);
        await service.deliverPendingGitHubWatcher(unwanted.id);
        clock.mockRestore();
        expect(sendsOf(host, 'github-unwanted')).toBe(0);
      },
      TIMEOUT_MS,
    );

    it.each([
      ['keeps', 'a person', 'before', UNCHECKED, 'true'],
      [
        'keeps',
        'a worktree',
        'before',
        'Could not read the Bot registry.',
        'undefined',
      ],
      ['stops and later removes', 'a Bot archive', 'during', STOPPED, ''],
      ['stops and later removes', 'an agent', 'during', 'busy', ''],
      [
        'keeps',
        'an agent whose stop fails',
        'during',
        'Stop failed',
        'deleted',
      ],
      ['keeps', 'a person whose stop fails', 'during', 'Stop failed', 'true'],
    ] as const)(
      '%s a watcher and says so when %s ends it and the Bot list breaks %s the stop',
      async (outcome, who, when, refused, removed) => {
        const host = opened();
        const { watchers } = host;
        const { pendingScopeReleases: queue } = serviceOf(host);
        const earlier = new Set(queue);
        const removals = (): Array<() => Promise<void>> =>
          Array.from(queue).filter((retry) => !earlier.has(retry));
        const chat = await botChat(host);
        const [projectId, worktreeId] = [DEFAULTS_PROJECT, DEFAULTS_WORKTREE];
        expect(
          await arm(watchers, 'command', chat, { projectId, worktreeId }),
        ).toBe('created');
        const { id } = await rowOf(host, chat);
        const remove = async (): Promise<unknown> => {
          if (who.startsWith('a person')) return watchers.deleteWatcher(id);
          if (who === 'a worktree') {
            await watchers.cancelLocalScope(projectId, worktreeId);
            return watchers.commitLocalScopeCancellation(projectId, worktreeId);
          }
          if (who !== 'a Bot archive')
            return (
              await watchers.deleteAgentWatchers({ watcherIds: [id] }, chat)
            ).results[0]?.status;
          const botId = botIdForProjectId(chat.projectId);
          if (!botId) throw new Error('Missing Bot');
          const { beginBotActivityStops } =
            await import('../../bots/archive-host');
          const { signal } = new AbortController();
          const stops = beginBotActivityStops({ ...chat, botId }, signal);
          return stops.find(({ kind }) => kind === 'watchers')?.stop();
        };
        const answer = (): Promise<string> =>
          remove().then(String, (error: unknown) =>
            error instanceof Error ? error.message : String(error),
          );
        const cancel = jest.spyOn(serviceOf(host).localScheduler, 'cancel');
        const breakDuringStop = async (): Promise<void> => {
          await writeFile(host.registryPath, '{');
          if (who.endsWith('whose stop fails')) throw new Error(refused);
        };
        if (when === 'during') cancel.mockImplementationOnce(breakDuringStop);
        const refuses = async (): Promise<void> => {
          expect(await answer()).toBe(refused);
          expect(removals()).toHaveLength(outcome === 'keeps' ? 0 : 1);
          for (const retry of removals())
            await expect(retry()).rejects.toThrow(UNCHECKED);
        };
        try {
          await whileBotsUnreadable(host, refuses, when === 'before');
        } finally {
          cancel.mockRestore();
          await watchers.releaseLocalScopeFence(projectId, worktreeId);
        }
        const kept = await rowOf(host, chat);
        expect(kept.status).toBe('active');
        expect(await startsWhenDue(host, kept)).toBe(outcome === 'keeps');
        if (outcome === 'keeps') {
          expect(kept.runtimeState).not.toHaveProperty('cancellationPending');
          expect(await answer()).toBe(removed);
        } else {
          expect(kept.runtimeState).toHaveProperty('cancellationPending', {
            previousStatus: 'active',
          });
          for (const retry of removals()) {
            await retry();
            queue.delete(retry);
          }
        }
        await expect(rowOf(host, chat)).rejects.toThrow('Missing watcher');
        expect(wakesOf(host, chat)).toBe(0);
      },
      TIMEOUT_MS,
    );

    it(
      'delivers a pipeline finish once when it comes as its pause is refused',
      async () => {
        const host = opened();
        const chat = await armed(host, 'pipeline', 'pause-refused');
        const send = jest
          .spyOn(serviceOf(host).surfaces, 'deliverWatcherMessage')
          .mockImplementationOnce(async () => {
            await host.finishPipeline();
            throw Object.assign(new Error('Refused'), { outcome: 'not_sent' });
          });
        try {
          await host.finishPipeline('paused');
          expect(send).toHaveBeenCalledTimes(2);
          expect((await rowOf(host, chat)).status).toBe('fired');
          await host.finishPipeline();
          expect(wakesOf(host, chat)).toBe(1);
        } finally {
          send.mockRestore();
        }
      },
      TIMEOUT_MS,
    );

    it(
      'restarts without a window and recovers the finish from the run on disk',
      async () => {
        const host = opened();
        const service = serviceOf(host);
        const chat = await armed(host, 'pipeline', 'restart-held-pause');
        const send = jest
          .spyOn(service.surfaces, 'deliverWatcherMessage')
          .mockResolvedValueOnce('terminal_presenter')
          .mockResolvedValueOnce('terminal_presenter');
        const window = jest
          .spyOn(service, 'sendChatWindowCommandWithRetry')
          .mockResolvedValue(false);
        try {
          await host.finishPipeline('paused');
          const held = await rowOf(host, chat);
          if (!held.pendingLocalDelivery) throw new Error('Missing pause');
          await host.finishPipeline();
          expect(
            service.pipelineFinishes.has(held.pendingLocalDelivery.deliveryId),
          ).toBe(true);
          service.pipelineFinishes.clear();
          service.presenterHeldWatcherIds.clear();
          await service.reconcileLocalWatchers(
            service.configurationGeneration,
            new Set([held.id]),
          );
          expect(send).toHaveBeenCalledTimes(2);
          expect((await rowOf(host, chat)).pendingLocalDelivery).toEqual(
            held.pendingLocalDelivery,
          );
          await host.watchers.resumePresenterHeldDeliveries();
          expect(wakesOf(host, chat)).toBe(2);
          expect((await rowOf(host, chat)).status).toBe('fired');
        } finally {
          send.mockRestore();
          window.mockRestore();
        }
      },
      TIMEOUT_MS,
    );

    it.each([TASK, 'home'])(
      'rechecks migrated chat delivery authority at %s',
      async (taskId) => {
        const host = opened();
        const { watchers } = host;
        const saved = {
          projectId: STANDALONE_CHAT_PROJECT_ID,
          worktreeId: 'old-cowork',
        };
        const source = { ...scope, chatId: 'ingress-source-' + taskId };
        const recipient = { ...scope, chatId: 'ingress-recipient-' + taskId };
        await host.storeChats(scope, {
          [source.chatId]: {},
          [recipient.chatId]: {},
        });
        expect(await armChatWatcher(watchers, recipient, source)).toBe(
          'created',
        );
        const row = await rowOf(host, recipient);
        const read = jest.spyOn(serviceOf(host), 'readSharedWatchers');
        try {
          await host.mapWorkspace({ [saved.worktreeId]: COWORK });
          const chatId = 'migrated-' + taskId;
          await host.storeChats(
            { projectId: COWORK, worktreeId: taskId },
            { [chatId]: {} },
          );
          read.mockResolvedValue([
            {
              ...row,
              destination: { ...saved, chatId },
              chatDeliveryId: 'migration',
            },
          ]);
          const address = { projectId: COWORK, taskId, chatId };
          expect(
            await watchers.checkDeliveryIngress('migration', address),
          ).toEqual({ allowed: true });
          expect(
            await watchers.checkDeliveryIngress('migration', {
              ...address,
              taskId: 'elsewhere',
            }),
          ).toMatchObject({ allowed: false, reason: 'owner_boundary' });
        } finally {
          read.mockRestore();
          await host.mapWorkspace({});
        }
      },
      TIMEOUT_MS,
    );

    it(
      'ends a saved watcher into an old code review chat with the reason, and still delivers to an ordinary chat (CAN-3166)',
      async () => {
        const host = opened();
        const service = serviceOf(host);
        const { id } = await rowOf(
          host,
          await armed(host, 'hook', 'moved-to-review'),
        );
        const ordinary = await armed(host, 'hook', 'beside-review');
        const github = await gitHubWatcher(
          host,
          await armed(host, 'hook', 'github-to-review'),
          'review-event',
        );
        await service.enqueueMutation(async () => {
          const file = await service.readFile();
          for (const row of file.watchers)
            if (row.id === id || row.id === github.id)
              row.destination = {
                ...row.destination,
                projectId: CODE_REVIEW_CHAT_PROJECT_ID,
                worktreeId: 'cr2-1review-1wt',
              };
          await service.writeFile(file);
        });
        const start = host.sent.length;
        const wakes = wakesOf(host, ordinary);
        for (let fired = 0; fired < 2; fired += 1) {
          await trigger(host);
          await service.deliverPendingGitHubWatcher(github.id);
          const stored = await storedWatchers(host.watchers);
          for (const each of [id, github.id])
            expect(stored.find((row) => row.id === each)).toMatchObject({
              status: 'delivery_failed',
              deliveryError: RETIRED_CODE_REVIEW_CHAT_MESSAGE,
            });
        }
        expect(host.sent.length).toBe(start + 1);
        expect(wakesOf(host, ordinary)).toBeGreaterThanOrEqual(wakes);
      },
      TIMEOUT_MS,
    );

    it(
      'retains an uncertain outbox past four attempts and recovers once',
      async () => {
        const host = opened();
        const service = serviceOf(host);
        const before = host.sent.length;
        const chat = await armed(host, 'hook', 'outage');
        let id: string | undefined;
        await whileOffline(host, async () => {
          await trigger(host);
          const pending = (await rowOf(host, chat)).pendingLocalDelivery;
          id = pending?.deliveryId;
          expect(id).toEqual(expect.any(String));
          for (let attempt = 1; attempt < 5; attempt++) {
            await service.deliverWatcher(await rowOf(host, chat));
            expect((await rowOf(host, chat)).pendingLocalDelivery).toEqual(
              pending,
            );
          }
          expect(host.sent).toHaveLength(before);
        });
        await service.deliverWatcher(await rowOf(host, chat));
        expect(host.sent.slice(before)).toEqual([{ id, context: 'personal' }]);
        expect((await rowOf(host, chat)).status).toBe('fired');
      },
      TIMEOUT_MS,
    );

    it.each(['account', 'membership'])(
      'refuses a send after %s changes during the context write',
      async (change) => {
        const host = opened();
        const chat = await armed(host, 'hook', 'recheck-' + change);
        const epoch = jest.spyOn(host.workspace, 'accountEpoch');
        const policy = jest.spyOn(host.policy, 'decide');
        const changed = jest.fn(() => {
          if (change === 'account')
            epoch.mockReturnValue(host.workspace.accountEpoch() + 1);
          else
            policy.mockResolvedValue({
              allow: false,
              reason: 'access-removed',
            });
          return Promise.resolve();
        });
        host.beforeWrite(changed);
        try {
          await trigger(host);
          expect(changed).toHaveBeenCalled();
          expect(wakesOf(host, chat)).toBe(0);
        } finally {
          host.beforeWrite();
          epoch.mockRestore();
          policy.mockRestore();
        }
      },
      TIMEOUT_MS,
    );

    it.each(['is back', 'went with its project'])(
      'keeps a saved standalone delivery until its Work Entry list %s, then sends it to the owning entry or ends it',
      async (list) => {
        const host = opened();
        const service = serviceOf(host);
        const chatId = 'saved-standalone-' + list.replaceAll(' ', '-');
        const entry = { projectId: COWORK, worktreeId: TASK };
        await host.storeChats(entry, { [chatId]: {} });
        await host.storeChats(
          { projectId: COWORK, worktreeId: 'home' },
          { [chatId + '-sibling']: {} },
        );
        await armed(host, 'hook', chatId);
        await whileOffline(host, () => trigger(host));
        const read = service.readFile.bind(service);
        const saved = jest
          .spyOn(service, 'readFile')
          .mockImplementation(async () => {
            const file = await read();
            for (const row of file.watchers)
              if (row.destination.chatId === chatId)
                Object.assign(row.destination, {
                  projectId: STANDALONE_CHAT_PROJECT_ID,
                  worktreeId: COWORK,
                });
            return file;
          });
        const receipt = jest.spyOn(host.turnReads, 'committed');
        const project = dirname(host.entriesPath);
        const manifest = join(project, 'workspace.json');
        const index = join(dirname(project), 'index.json');
        const files = [host.entriesPath, manifest, index];
        const bytes = await Promise.all(files.map((file) => readFile(file)));
        try {
          const standalone = { projectId: STANDALONE_CHAT_PROJECT_ID, chatId };
          const row = await rowOf(host, standalone);
          expect(row.pendingLocalDelivery).toBeDefined();
          if (list !== 'is back') {
            await host.mapWorkspace({ 'legacy-cowork': COWORK });
            const unlisted = String(bytes[2]).replaceAll(COWORK, 'another');
            await writeFile(index, unlisted);
          }
          for (const damage of ['broken', 'missing']) {
            if (damage === 'missing') await unlink(host.entriesPath);
            else await writeFile(host.entriesPath, '{');
            await service.deliverWatcher(row);
            expect(await rowOf(host, standalone)).toMatchObject({
              status: 'firing',
              pendingLocalDelivery: row.pendingLocalDelivery,
            });
            expect(wakesOf(host, { ...entry, chatId })).toBe(0);
          }
          if (list !== 'is back') {
            await unlink(manifest);
            await service.deliverWatcher(row);
            const ended = await rowOf(host, standalone);
            expect(ended.status).toBe('delivery_failed');
            expect(ended.pendingLocalDelivery).toBeUndefined();
            expect(wakesOf(host, { ...entry, chatId })).toBe(0);
            return;
          }
          await writeFile(host.entriesPath, bytes[0]);
          await service.deliverWatcher(row);
          expect(receipt).toHaveBeenCalledWith(entry);
          expect(host.woken.filter((chat) => chat.chatId === chatId)).toEqual([
            { ...entry, chatId },
          ]);
          expect(
            (await host.readTab({ ...entry, chatId }))?.executionContext,
          ).toBe('personal');
        } finally {
          for (const [i, file] of files.entries())
            await writeFile(file, bytes[i]);
          await host.mapWorkspace({});
          saved.mockRestore();
          receipt.mockRestore();
        }
      },
      TIMEOUT_MS,
    );

    it(
      'treats a durable queued watcher ID as a receipt before any transcript frame',
      async () => {
        const host = opened();
        const chatId = 'queued-receipt';
        await host.storeChats(scope, { [chatId]: {} });
        const state = await host.turnReads.committed(scope);
        if (!state) throw new Error('Missing chat');
        const { daemonHasTranscriptMessage } =
          await import('../../services/daemon-chat-turn-outcome');
        const messageId = 'watcher-in-queue';
        expect(
          await daemonHasTranscriptMessage(scope, chatId, messageId, {
            ...host.turnReads,
            committed: () =>
              Promise.resolve({
                ...state,
                runtimeByChatId: {
                  [chatId]: {
                    status: 'idle' as const,
                    queuedMessageIds: ['queue-id'],
                    queuedMessages: [
                      {
                        id: 'queue-id',
                        origin: 'desktop' as const,
                        enqueuedAtMs: 1,
                        request: {
                          ...scope,
                          chatId,
                          userMessageId: messageId,
                          text: 'watcher',
                        },
                      },
                    ],
                  },
                },
              }),
          }),
        ).toBe(true);
      },
      TIMEOUT_MS,
    );

    it.each([
      ['the app closed before its turn', 'admitted', undefined, 'sent'],
      ['the app closed after the claim', 'ended', 'interrupted', 'sent'],
      ['its turn completed', 'ended', 'completed', 'received'],
    ] as const)(
      "sends a due wakeup's saved message again unless its turn completed: %s (review r8-1, r9-1)",
      async (_name, state, outcome, answer) => {
        const host = opened();
        const service = serviceOf(host);
        const { turnReads } = host;
        const key = outcome ? `${state}-${outcome}` : state;
        const eventId = `event-${key}`;
        const messageId = `watcher-${eventId}`;
        const chat = await armed(host, 'wakeup', `unstarted-${key}`);
        const { chatId } = chat;
        await service.localSchedulerStep(
          (await rowOf(host, chat)).id,
          (current) => {
            if (current.runtimeState?.kind !== 'local_watcher')
              throw new Error('Expected a wakeup');
            current.status = 'firing';
            current.runtimeState.pendingDelivery = {
              eventId,
              attempts: 1,
              event: {
                type: 'local_watcher_resolved',
                outcome: 'success',
                reason: 'scheduled_wakeup',
                attempts: 0,
                completedAt: new Date().toISOString(),
              },
            };
          },
        );
        const stored = await turnReads.committed(scope);
        if (!stored) throw new Error('Missing chat');
        const spies = [
          jest.spyOn(turnReads, 'committed').mockResolvedValue({
            ...stored,
            launchAttempts: [
              {
                attemptRef: `ref-${key}`,
                chatId,
                messageId,
                eventNamespace: 'initial',
                admissionGeneration: 1,
                state,
                ...(outcome && { outcome }),
              },
            ] as never,
          }),
          jest.spyOn(turnReads, 'holdsMessage').mockResolvedValue(true),
        ];
        const before = host.sent.length;
        try {
          await whileScheduling(host, async (advance) => {
            for (let step = 0; step < 6; step += 1) {
              const current = await rowOf(host, chat);
              if (current.status !== 'firing') break;
              await advance(current);
            }
          });
          expect(host.sent.slice(before).map(({ id }) => id)).toEqual(
            answer === 'sent' ? [eventId] : [],
          );
          expect((await rowOf(host, chat)).status).toBe('fired');
        } finally {
          for (const spy of spies) spy.mockRestore();
        }
      },
      TIMEOUT_MS,
    );

    it(
      "saves a finished command's result while its Bot's chat cannot be read and says why it waits (review r8-4)",
      async () => {
        const host = opened();
        const chat = await botChat(host);
        expect(await arm(host.watchers, 'command', chat)).toBe('created');
        const service = serviceOf(host);
        const { deps } = service.localScheduler;
        const deliver = deps.deliver.bind(deps);
        const sending = jest
          .spyOn(deps, 'deliver')
          .mockImplementationOnce((...args) => {
            host.failRead(chat.projectId, 1);
            return deliver(...args);
          });
        const run = jest.spyOn(deps, 'run').mockImplementation(() => {
          host.failRead(chat.projectId, 1);
          const none = { byteSize: 0, lineCount: 0, text: '' };
          const output = { kind: 'inline', complete: true, ...none };
          return Promise.resolve({ exitCode: 0, signal: null, output });
        });
        try {
          await whileScheduling(host, async (advance) => {
            await advance(await rowOf(host, chat));
            expect(run).toHaveBeenCalledTimes(1);
            const held = await rowOf(host, chat);
            expect(held.runtimeState).toMatchObject({
              running: false,
              pendingDelivery: {
                attempts: 0,
                event: { outcome: 'success', reason: 'exit_zero' },
                heldSince: expect.any(String) as unknown,
              },
            });
            expect(held.deliveryError).toEqual(expect.any(String));
            expect(await waitingOf(host, held.id)).toBe(true);
            for (const cancellationPending of [
              { previousStatus: 'firing' },
              undefined,
            ]) {
              await service.enqueueMutation(async () => {
                const file = await service.readFile();
                const row = file.watchers.find(({ id }) => id === held.id);
                if (!row?.runtimeState) throw new Error('Missing command');
                Object.assign(row.runtimeState, { cancellationPending });
                await service.writeFile(file);
              });
              expect(await waitingOf(host, held.id)).toBe(
                cancellationPending ? undefined : true,
              );
            }
            const before = host.sent.length;
            await advance(held);
            expect(run).toHaveBeenCalledTimes(1);
            expect(host.sent).toHaveLength(before + 1);
            expect((await rowOf(host, chat)).status).toBe('fired');
          });
        } finally {
          sending.mockRestore();
          run.mockRestore();
        }
      },
      TIMEOUT_MS,
    );

    it(
      "F1 asks again whether the event came from the watcher's own chat before sending",
      async () => {
        const host = opened();
        const watched = { ...scope, chatId: 'f1-own-watched' };
        const recipient = { ...scope, chatId: 'f1-own' };
        await host.storeChats(scope, {
          [watched.chatId]: {},
          [recipient.chatId]: {},
        });
        expect(await armChatWatcher(host.watchers, recipient, watched)).toBe(
          'created',
        );
        const own = jest
          .spyOn(serviceOf(host), 'isOwnChat')
          .mockRejectedValueOnce(new Error('The list could not be read.'))
          .mockResolvedValueOnce(true);
        try {
          await whileHoldingRetries(host, '["chat"', async (retries) => {
            await finishTurn(host, watched.chatId);
            expect(retries).toHaveLength(1);
            await retries[0]();
            await host.watchers.whenChatDeliveriesSettled();
            expect(own).toHaveBeenCalledTimes(2);
            expect(retries).toHaveLength(1);
            expect(wakesOf(host, recipient)).toBe(0);
          });
        } finally {
          own.mockRestore();
        }
      },
      TIMEOUT_MS,
    );

    it(
      'F1 keeps a chat event for a Bot whose list is unreadable without holding up the others',
      async () => {
        const host = opened();
        const { watchers } = host;
        const watched = { ...scope, chatId: 'f1-watched' };
        const ordinary = { ...scope, chatId: 'f1-ordinary' };
        await host.storeChats(scope, {
          [watched.chatId]: {},
          [ordinary.chatId]: {},
        });
        const bot = {
          projectId: await host.createBot(),
          worktreeId: TASK,
          chatId: chatIn(TASK, 'open'),
        };
        for (const chat of [bot, ordinary])
          expect(await armChatWatcher(watchers, chat, watched)).toBe('created');
        await whileHoldingRetries(host, '["chat"', async (retries) => {
          await whileBotsUnreadable(host, async () => {
            await finishTurn(host, watched.chatId);
            await watchers.whenChatDeliveriesSettled();
            expect(wakesOf(host, ordinary)).toBe(1);
            expect(retries).toHaveLength(1);
            await retries[0]();
            expect(retries).toHaveLength(2);
            expect(wakesOf(host, bot)).toBe(0);
            const row = await rowOf(host, bot);
            expect(row.status).toBe('active');
            expect(row).not.toHaveProperty('deniedChatEventsThrough');
          });
          await retries[1]();
          await retries[0]();
          await watchers.whenChatDeliveriesSettled();
          expect(wakesOf(host, bot)).toBe(1);
          expect(wakesOf(host, ordinary)).toBe(1);
        });
      },
      TIMEOUT_MS,
    );

    it(
      'starts no command again after the app closed on it while its chat cannot be read (review r8-4)',
      async () => {
        const host = opened();
        const service = serviceOf(host);
        const chat = await botChat(host);
        await arm(host.watchers, 'command', chat);
        await service.localSchedulerStep(
          (await rowOf(host, chat)).id,
          (current) => {
            if (current.runtimeState?.kind === 'local_watcher')
              current.runtimeState.running = true;
          },
        );
        const run = jest.spyOn(service.localScheduler.deps, 'run');
        try {
          await whileScheduling(host, async (advance) => {
            const before = await rowOf(host, chat);
            expect(before.runtimeState).toMatchObject({ running: true });
            const restore = host.failRead(chat.projectId, 1);
            try {
              await advance(before);
            } finally {
              expect(restore()).toBe(true);
            }
            expect(run).not.toHaveBeenCalled();
            expect((await rowOf(host, chat)).runtimeState).toEqual(
              before.runtimeState,
            );
          });
        } finally {
          run.mockRestore();
        }
      },
      TIMEOUT_MS,
    );

    it.each(['still there', 'deleted'])(
      "F2 checks Bot access before it settles a cancellation startup couldn't, with its Task %s",
      async (entry) => {
        const host = opened();
        const { watchers } = host;
        const service = serviceOf(host);
        const chat = {
          projectId: await host.createBot(),
          worktreeId: TASK,
          chatId: chatIn(TASK, 'open'),
        };
        expect(await arm(watchers, 'wakeup', chat)).toBe('created');
        const { id } = await rowOf(host, chat);
        const saved = async (): Promise<StoredRow | undefined> =>
          (await storedWatchers(watchers)).find((row) => row.id === id);
        const entriesPath = host.entriesPathOf(chat.projectId);
        const entries = await readFile(entriesPath, 'utf8');
        const registry = JSON.parse(entries) as {
          entries: Array<{ id: string }>;
        };
        const kept = registry.entries.filter((task) => task.id !== TASK);
        expect(kept).toHaveLength(registry.entries.length - 1);
        try {
          await whileHoldingRetries(
            host,
            `cancellation:${id}`,
            async (retries) => {
              await watchers.cancelLocalScope(chat.projectId, chat.worktreeId);
              service.blockedLocalScopes.clear();
              service.localScopeFenceWatchers.clear();
              service.localScopeFenceHolders.clear();
              await writeFile(entriesPath, '{');
              await service.restoreInterruptedLocalCancellations();
              await writeFile(
                entriesPath,
                entry === 'deleted'
                  ? JSON.stringify({ ...registry, entries: kept })
                  : entries,
              );
              expect(retries).toHaveLength(1);
              await whileBotsUnreadable(host, async () => {
                await expect(retries[0]()).rejects.toThrow();
                expect((await saved())?.runtimeState).toHaveProperty(
                  'cancellationPending',
                );
              });
              await retries[0]();
            },
          );
        } finally {
          await writeFile(entriesPath, entries);
        }
        const row = await saved();
        if (entry === 'deleted') {
          expect(row).toBeUndefined();
          return;
        }
        expect(row?.status).toBe('active');
        expect(row?.runtimeState).not.toHaveProperty('cancellationPending');
        expect(await watchers.deleteWatcher(id)).toBe(true);
      },
      TIMEOUT_MS,
    );
  });

  describe('the Bots saved with a watcher', () => {
    const opened = useDaemonChats({ delivery: true });

    it(
      'CAN-9910: fires a watcher of a Bot turn with its saved Bots, and not once they are lost',
      async () => {
        const host = opened();
        const bot = `bot_${'0'.repeat(26)}` as const;
        const { surfaces, localScheduler } = serviceOf(host);
        const deliver = jest.spyOn(surfaces, 'deliverWatcherMessage');
        const refusal = (row: StoredRow): Promise<string | null> | undefined =>
          localScheduler.deps.modeRefusal?.(row);
        try {
          for (const [chatId, saved] of [
            ['kept', [bot]],
            ['missing', undefined],
            ['empty', []],
            ['garbled', 'floor'],
          ] as const) {
            const chat = { ...scope, chatId: `bots-${chatId}` };
            await host.storeChats(scope, { [chat.chatId]: {} });
            expect(
              await arm(host.watchers, 'hook', chat, undefined, [bot]),
            ).toBe('created');
            const service = serviceOf(host);
            await service.enqueueMutation(async () => {
              const file = await service.readFile();
              const row = file.watchers.find(
                ({ destination }) => destination.chatId === chat.chatId,
              );
              expect(row?.botModeOrigins).toEqual([bot]);
              if (!row) throw new Error('Missing watcher');
              if (saved === undefined) delete row.botModeOrigins;
              else row.botModeOrigins = saved;
              await service.writeFile(file);
            });
            deliver.mockClear();
            const row = await rowOf(host, chat);
            const lost = chatId !== 'kept';
            expect((await refusal(row)) !== null).toBe(lost);
            await trigger(host);
            expect(wakesOf(host, chat)).toBe(lost ? 0 : 1);
            if (lost) {
              expect(await rowOf(host, chat)).toMatchObject({
                status: 'delivery_failed',
              });
            } else
              expect(deliver).toHaveBeenCalledWith(
                expect.objectContaining({ botModeOrigins: [bot] }),
              );
          }
        } finally {
          deliver.mockRestore();
        }
      },
      TIMEOUT_MS,
    );
  });
}
