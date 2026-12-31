import { CanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { BACKGROUND_WORK_CHAT_REFUSAL } from '@canopy/core-runtime/node/agent/session';
import type {
  ChatCommandResult,
  ChatCoreMutation,
  ChatRuntimeState,
  PersistedChatTab,
  PersistedPendingQuestion,
} from '@canopy/desktop-shared/types';
import {
  initialChatTurnState,
  serializeChatTurnState,
} from '@canopy/agent-transcript/turn';
import { CANOPY_OVERLOAD_MESSAGE } from '@canopy/protocol/canopy-core';
import {
  installChatInterestLookup,
  isChatOnScreen,
  notifyShownChatsChanged,
} from '../../ipc/chat-interest-registry';
import { readCommittedChatTurns } from '../../lib/committed-chat-scope';
import {
  installDaemonChatAutoArchiver,
  type DaemonChatAutoArchiveDeps,
  type DaemonChatAutoArchiver,
} from '../../services/daemon-chat-auto-archive';
import {
  CHAT,
  QUIET_MS,
  SCOPE,
  eventually,
  launchOnDaemon,
  patch,
  pause,
  tab,
} from './daemon-chat-after-commit-suite';
import {
  LOST_ROW,
  UNSTORABLE,
  attempt,
  ended,
  launchOf,
  recordAttempt,
  withDaemonTurns,
  withoutRevision,
  type TurnHarness,
} from './daemon-chat-turn-ended-suite';
import { DaemonChatWorkUnavailableError } from '../daemon-chat-work';

const OTHERS = ['chat-two', 'chat-three', 'chat-four'];

const NO_WORK = {
  runningChatIds: [],
  queuedChatIds: [],
  backgroundWorkChatIds: [],
};

const question = (
  extra: Partial<PersistedPendingQuestion> = {},
): ChatCoreMutation => ({
  type: 'pending_question.upserted',
  question: {
    requestId: 'question-1',
    chatId: CHAT,
    delivery: 'async',
    questions: [],
    ...extra,
  },
});

interface ShownWindow {
  readonly focused?: readonly string[];
  readonly warm?: readonly string[];
  readonly remote?: 'may read' | 'may not read';
}

interface ArchiveHarness extends TurnHarness {
  readonly holds: Set<string>;
  readonly show: (windows: readonly ShownWindow[]) => void;
  readonly archives: string[];
  readonly workReads: () => number;
  readonly outcomesOf: (chatId: string) => string[];
  beforeArchive: (chatId: string) => Promise<ChatCommandResult | void>;
  afterArchive: () => Promise<void>;
  readonly mark: (messageId: string, chatId?: string) => Promise<void>;
  readonly start: (chatIds: readonly string[]) => Promise<void>;
  readonly shown: (chatId?: string) => Promise<'archived' | 'marked' | 'open'>;
}

async function withArchiver(
  run: (harness: ArchiveHarness) => Promise<void>,
  deps: Partial<DaemonChatAutoArchiveDeps> = {},
): Promise<void> {
  let archiver: DaemonChatAutoArchiver | undefined;
  const holds: ArchiveHarness['holds'] = new Set();
  const isDestroyed = (): boolean => false;
  let shownWindows: readonly ShownWindow[] = [];
  const show: ArchiveHarness['show'] = (shown) => {
    shownWindows = shown;
    notifyShownChatsChanged();
  };
  show([{ focused: ['chat-other'] }]);
  const refsOf = (
    chatIds: readonly string[] = [],
  ): Array<typeof SCOPE & { chatId: string }> =>
    chatIds.map((chatId) => ({ ...SCOPE, chatId }));
  const forgetWindows = installChatInterestLookup((contents) => {
    const { focused, warm } = shownWindows[contents.id] ?? {};
    return focused && { focused: refsOf(focused), warm: refsOf(warm) };
  });
  const archives: string[] = [];
  const outcomes = new Map<string, string[]>();
  let workReads = 0;
  const holdsChat = (name: string, chatId: string): boolean =>
    holds.has(chatId === CHAT ? name : `${name}:${chatId}`);
  try {
    await withDaemonTurns(
      async (harness) => {
        const own: ArchiveHarness = {
          ...harness,
          holds,
          show,
          archives,
          outcomesOf: (chatId) => outcomes.get(chatId) ?? [],
          workReads: () => workReads,
          beforeArchive: () => Promise.resolve(),
          afterArchive: () => Promise.resolve(),
          mark: async (messageId, chatId) => {
            const launched = await launchOf(messageId);
            await harness.commit(
              patch(
                {
                  autoArchive: true,
                  autoArchiveTurnId: launched?.claim?.turnRunId ?? null,
                },
                chatId,
              ),
            );
          },
          start: async (chatIds) => {
            for (const chatId of chatIds) {
              if (chatId !== CHAT) await harness.commit(tab(chatId));
              await launchOnDaemon(harness.instruct, SCOPE, chatId, chatId);
              await own.mark(chatId, chatId);
            }
          },
          shown: async (chatId = CHAT) => {
            const turns = await readCommittedChatTurns(SCOPE);
            const found = turns?.tabsFile.tabs.find(({ id }) => id === chatId);
            if (!found) return 'archived';
            return found.autoArchive === true ? 'marked' : 'open';
          },
        };
        const chatIds = async (
          list: 'snapshots' | 'runningTurns' | 'keptWork',
          params: object,
        ): Promise<string[]> => {
          const answer = (await harness.query('core.chat.queue.snapshot.get', {
            scope: {
              workspaceId: SCOPE.projectId,
              worktreeId: SCOPE.worktreeId,
            },
            ...params,
          })) as Record<string, Array<{ chatId: string }> | undefined>;
          return (answer[list] ?? []).map(({ chatId }) => chatId);
        };
        const work: DaemonChatAutoArchiveDeps['work'] = async () => {
          workReads += 1;
          if (holds.has('unanswered')) throw new Error('The daemon is away');
          const running = { runningTurnsOnly: true };
          return {
            queuedChatIds: [CHAT, ...OTHERS].filter((chatId) =>
              holdsChat('queued', chatId),
            ),
            runningChatIds: await chatIds('runningTurns', running),
            keptChatIds: await chatIds('keptWork', {
              ...running,
              keptWork: true,
            }),
            backgroundWorkChatIds: [],
          };
        };
        archiver = installDaemonChatAutoArchiver({
          work,
          writes: {
            write: async (routed, sending) => {
              sending.markReached();
              const { action } = routed.params;
              const chatId = 'tabId' in action ? action.tabId : '';
              const refusal = await own.beforeArchive(chatId);
              sending.markDispatched();
              const result =
                refusal ??
                ((await harness.instruct(
                  routed.operation,
                  routed.params,
                  routed.params.commandId,
                )) as ChatCommandResult);
              archives.push(result.outcome);
              outcomes.set(chatId, [...own.outcomesOf(chatId), result.outcome]);
              await own.afterArchive();
              return result as never;
            },
          },
          closeBlocked: ({ chatId }) => holdsChat('delegate', chatId),
          locked: ({ chatId }) => holdsChat('split', chatId),
          awaitsWatcher: ({ chatId }) =>
            Promise.resolve(holdsChat('watcher', chatId)),
          onScreen: (target) =>
            isChatOnScreen(
              shownWindows.map((_window, id) => ({
                isDestroyed,
                webContents: { id, isDestroyed },
              })),
              target,
              {
                isRemote: ({ id }) => shownWindows[id]?.remote !== undefined,
                mayRead: ({ id }) => shownWindows[id]?.remote === 'may read',
              },
            ),
          retryDelayMs: () => 20,
          minIntervalMs: 20,
          warn: () => undefined,
          ...deps,
        });
        await run(own);
      },
      { steps: { onScopeRead: (...read) => archiver?.noteScope(...read) } },
    );
  } finally {
    archiver?.stop();
    forgetWindows();
  }
}

const refusedFor = (reason: string): ChatCommandResult => ({
  commandId: 'refused',
  revision: 0,
  outcome: 'rejected',
  reason,
});

const OVERLOAD = new CanopyClientError({
  kind: 'resource_exhausted',
  message: CANOPY_OVERLOAD_MESSAGE,
  retry: { kind: 'same_request' },
});

async function withKeptSession(
  { daemon }: ArchiveHarness,
  messageId: string,
  run: (agent: {
    readonly starts: () => void;
    readonly ends: () => void;
  }) => Promise<void>,
  chatId = CHAT,
): Promise<void> {
  const holder = daemon.kept.daemonClaudeKeptSessions();
  const chat = { ...SCOPE, chatId };
  const work = new daemon.kept.ClaudeLiveWork();
  const agent = {
    type: 'system',
    parent_tool_use_id: null,
    task_id: 'agent-1',
  };
  try {
    holder.keep(
      chat,
      {
        destroy: () => undefined,
        interrupt: () => Promise.resolve(),
        setApprovalMode: () => Promise.resolve(),
      },
      {
        afterTurnRunId: (await launchOf(messageId))?.claim?.turnRunId ?? '',
        launchKey: 'kept',
        approvalMode: 'auto',
        work,
      },
    );
    await run({
      starts: () =>
        work.observe({
          ...agent,
          subtype: 'task_started',
          task_type: 'local_agent',
          is_backgrounded: true,
        }),
      ends: () =>
        holder.event(chat, {
          ...agent,
          subtype: 'background_tasks_changed',
          tasks: [],
        }),
    });
  } finally {
    await holder.close();
  }
}

type RunEnd = 'completed' | 'failed' | 'stopped' | 'empty' | 'lost-rows';

async function endUnmatched(
  { runs, emit, stop, commit }: ArchiveHarness,
  messageId: string,
  end: RunEnd = 'completed',
): Promise<void> {
  if (end === 'lost-rows') await emit(messageId, LOST_ROW, UNSTORABLE);
  if (end === 'empty')
    await emit(messageId, 1, {
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: 1,
      num_turns: 1,
      result: '',
      session_id: `session-${messageId}`,
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 0 },
    });
  if (end === 'stopped') await stop(messageId);
  else runs.get(messageId)?.end(end === 'failed' ? 'failed' : 'completed');
  await ended(messageId);
  await commit(patch({ customTitle: `${messageId} ended` }));
}

async function chatNow(chatId = CHAT): Promise<{
  readonly runtime: ChatRuntimeState;
  readonly turnEnds: PersistedChatTab['turnEnds'];
  readonly marker: boolean;
}> {
  const state = await readCommittedChatTurns(SCOPE);
  const found = state?.tabsFile.tabs.find(({ id }) => id === chatId);
  const runtime = state?.runtimeByChatId[chatId];
  if (!found || !runtime) throw new Error(`${chatId} is not open`);
  return {
    runtime,
    turnEnds: found.turnEnds,
    marker:
      found.autoArchiveTurnId !== undefined &&
      found.reducedRootTerminalTurnIds?.includes(found.autoArchiveTurnId) ===
        true,
  };
}

const waitingRow = (chatId: string): string => `waiting-row-${chatId}`;

async function queueMessage(
  { commit, repository }: ArchiveHarness,
  chatId: string,
  {
    status = 'queued',
    startedBy = 'core-daemon',
  }: {
    readonly status?: 'queued' | 'completed';
    readonly startedBy?: 'core-daemon' | 'the app' | 'unknown';
  } = {},
): Promise<void> {
  const id = waitingRow(chatId);
  const { runtime } = await chatNow(chatId);
  await commit({
    type: 'runtime.patched',
    chatId,
    runtime: {
      ...runtime,
      status,
      queuedMessageIds: [id],
      queuedMessages: [
        {
          id,
          origin: 'desktop',
          enqueuedAtMs: Date.now(),
          request: {
            ...SCOPE,
            chatId,
            userMessageId: 'waiting',
            text: 'Wait for this',
          },
        },
      ],
    },
  });
  if (startedBy === 'unknown') return;
  await recordAttempt(repository, {
    ...(startedBy === 'the app'
      ? {
          ...attempt('waiting', 500, 'admitted', undefined, chatId),
          queuedBehindHost: 'electron_main',
        }
      : {
          ...attempt('waiting', 500, 'accepted', undefined, chatId),
          state: 'parked',
          blockingTurnId: 'earlier-turn',
          queueRevision: 1,
        }),
    attemptRef: `attempt-${id}`,
    queueEntryId: id,
  });
}

async function cancelQueuedMessage(
  { instruct }: ArchiveHarness,
  chatId: string,
): Promise<void> {
  const commandId = `cancel-waiting-${chatId}`;
  await expect(
    instruct(
      'core.chat.queue.entry.cancel',
      {
        scope: { workspaceId: SCOPE.projectId, worktreeId: SCOPE.worktreeId },
        chatId,
        entryId: waitingRow(chatId),
        commandId,
      },
      commandId,
    ),
  ).resolves.toMatchObject({ outcome: 'applied' });
}

export function registerDaemonChatAutoArchiveSuite(): void {
  describe('main archives chats core-daemon owns only once nothing needs them (CAN-9905)', () => {
    const once = async (
      { archives, shown }: ArchiveHarness,
      count = 1,
    ): Promise<void> => {
      const applied = (): number =>
        archives.filter((outcome) => outcome === 'applied').length;
      await eventually(async () =>
        expect([await shown(), applied()]).toEqual(['archived', count]),
      );
      await pause(QUIET_MS);
      expect(applied()).toBe(count);
    };

    it('archives a marked chat once when its own turn completes, also one that ended while the app was closed', async () => {
      await withArchiver(async (harness) => {
        const { launch, finish, mark, shown, openPush, losePush } = harness;
        await launch('m-1');
        await mark('m-1');
        await finish('m-1', 'completed');
        await ended('m-1');
        await pause(QUIET_MS);
        expect(await shown()).toBe('marked');
        await openPush();
        await once(harness);
        losePush();
        await openPush();
        await once(harness);
      });
    });

    it('asks core-daemon about running work as often for many marked chats as for one', async () => {
      const chats = [CHAT, ...OTHERS];
      await withArchiver(
        async (harness) => {
          const { start, finish, commit, shown, holds, workReads } = harness;
          const readsDuring = async (
            change: () => Promise<void>,
          ): Promise<number> => {
            const before = workReads();
            await change();
            await pause(5 * QUIET_MS);
            return workReads() - before;
          };
          const rename = (name: string): Promise<void> =>
            commit(patch({ customTitle: name }));
          await harness.openPush();
          expect(
            await readsDuring(async () => {
              await start(chats);
              await rename('All chats are running');
            }),
          ).toBe(0);
          chats.forEach((chatId) =>
            holds.add(chatId === CHAT ? 'split' : `split:${chatId}`),
          );
          await readsDuring(async () => {
            for (const chatId of chats) await finish(chatId, 'completed');
            for (const chatId of chats) await ended(chatId);
          });
          expect(await readsDuring(() => rename('One'))).toBeLessThanOrEqual(1);
          expect(
            await readsDuring(async () => {
              for (let count = 0; count < 10; count += 1)
                await rename(`Burst ${count}`);
            }),
          ).toBeLessThanOrEqual(2);
          holds.clear();
          expect(
            await readsDuring(async () => {
              await rename('Last');
              for (const chatId of chats)
                await eventually(async () =>
                  expect(await shown(chatId)).toBe('archived'),
                );
            }),
          ).toBeLessThanOrEqual(1 + chats.length);
        },
        { retryDelayMs: () => 60_000, minIntervalMs: 2 * QUIET_MS },
      );
    });

    it('keeps a marked chat open and drops its marker when its turn failed, lost rows or was stopped', async () => {
      await withArchiver(async (harness) => {
        const { launch, finish, stop, emit, mark, shown, archives } = harness;
        await harness.openPush();
        for (const end of ['failed', 'lost-rows', 'stopped']) {
          await launch(end);
          await mark(end);
          if (end === 'lost-rows') await emit(end, LOST_ROW, UNSTORABLE);
          if (end === 'stopped') await stop(end);
          else await finish(end, end === 'failed' ? 'failed' : 'completed');
          await eventually(async () => expect(await shown()).toBe('open'));
        }
        expect(archives).toEqual([]);
      });
    });

    it('keeps a marked chat open for each thing that still needs it, and archives it by itself after the last', async () => {
      await withArchiver(async (harness) => {
        const { launch, finish, mark, shown, commit, holds, archives } =
          harness;
        const flags = ['queued', 'unanswered', 'delegate', 'split', 'watcher'];
        const during: Record<string, ChatCoreMutation> = {
          question: question(),
          plan: patch({
            pendingPlanExit: { plan: 'A plan', reviewMode: 'proposal' },
          }),
        };
        const after: Record<string, ChatCoreMutation> = {
          question: question({ dismissedAt: Date.now() }),
          plan: patch({ pendingPlanExit: null }),
        };
        const earlierCheckEnds = async (name: string): Promise<void> => {
          const before = harness.workReads();
          await commit(patch({ customTitle: `${name} starts` }));
          await eventually(() =>
            expect(harness.workReads()).toBeGreaterThan(before),
          );
        };
        let previous: string | undefined;
        const turn = async (on: boolean, name: string): Promise<void> => {
          const change = (on ? during : after)[name];
          if (change) await commit(change);
          else if (on) {
            holds.add(name);
            if (previous && !(previous in during)) await earlierCheckEnds(name);
          } else holds.delete(name);
        };
        await harness.openPush();
        await launch('m-1');
        await mark('m-1');
        for (const name of ['question', 'plan', ...flags]) {
          await turn(true, name);
          if (previous) await turn(false, previous);
          else await finish('m-1', 'completed');
          previous = name;
          await commit(patch({ customTitle: name }));
          await pause(QUIET_MS);
          expect([name, await shown(), archives]).toEqual([name, 'marked', []]);
        }
        await turn(false, 'watcher');
        await once(harness);
      });
    });

    it('archives nothing when a new turn starts between the check and the archive, and still archives the other chats', async () => {
      await withArchiver(async (harness) => {
        const { launch, finish, mark, start, shown, outcomesOf } = harness;
        await harness.openPush();
        await start(OTHERS);
        await launch('m-1');
        await mark('m-1');
        harness.beforeArchive = async (chatId): Promise<void> => {
          if (chatId === CHAT && outcomesOf(CHAT).length === 0)
            await launch('m-2');
        };
        await finish('m-1', 'completed');
        for (const chatId of OTHERS) await finish(chatId, 'completed');
        await eventually(() => expect(outcomesOf(CHAT)).toEqual(['conflict']));
        for (const chatId of OTHERS)
          await eventually(async () =>
            expect(await shown(chatId)).toBe('archived'),
          );
        expect(await shown()).toBe('open');
        await finish('m-2', 'completed');
        await pause(2 * QUIET_MS);
        expect([await shown(), outcomesOf(CHAT)]).toEqual([
          'open',
          ['conflict'],
        ]);
      });
    });

    it('archives the other finished chats while one is held, and that one by itself after its last hold', async () => {
      await withArchiver(async (harness) => {
        const { start, finish, shown, holds } = harness;
        const chats = [CHAT, ...OTHERS];
        const names = ['split', 'queued', 'delegate', 'watcher'];
        await harness.openPush();
        await start(chats);
        holds.add('split');
        for (const chatId of chats) await finish(chatId, 'completed');
        for (const chatId of OTHERS)
          await eventually(async () =>
            expect(await shown(chatId)).toBe('archived'),
          );
        for (const [index, name] of names.entries()) {
          holds.add(name);
          await pause(QUIET_MS);
          holds.delete(names[index - 1] ?? '');
          await pause(QUIET_MS);
          expect([name, await shown()]).toEqual([name, 'marked']);
        }
        holds.clear();
        await once(harness, chats.length);
      });
    });

    it('looks at each chat again right before archiving it, and waits for work that started since the check', async () => {
      await withArchiver(async (harness) => {
        const { start, finish, shown, holds, outcomesOf } = harness;
        const [later = ''] = OTHERS;
        await harness.openPush();
        await start([CHAT, later]);
        holds.add('split').add(`split:${later}`);
        harness.beforeArchive = (chatId): Promise<void> => {
          if (chatId === CHAT) holds.add(`queued:${later}`);
          return Promise.resolve();
        };
        for (const chatId of [CHAT, later]) await finish(chatId, 'completed');
        await pause(QUIET_MS);
        holds.clear();
        await harness.commit(patch({ customTitle: 'Both are finished' }));
        await eventually(() => expect(outcomesOf(CHAT)).toEqual(['applied']));
        await pause(QUIET_MS);
        expect([await shown(later), outcomesOf(later)]).toEqual(['marked', []]);
        holds.clear();
        await eventually(async () =>
          expect([await shown(later), outcomesOf(later)]).toEqual([
            'archived',
            ['applied'],
          ]),
        );
      });
    });

    it.each<
      [
        string,
        'REASON_CLOSE_ACTIVE_WORK' | 'REASON_CLOSE_WAITING_MESSAGE' | Error,
      ]
    >([
      ['active work', 'REASON_CLOSE_ACTIVE_WORK'],
      ['a waiting message', 'REASON_CLOSE_WAITING_MESSAGE'],
      ['an overload', OVERLOAD],
      ['a late answer', new CanopyOutcomeUnknownError()],
    ])(
      'never gives up on a chat core-daemon refuses to close for %s',
      async (_name, refusal) => {
        const reasons =
          await import('../../../../../core-daemon/src/chat-host-archive');
        await withArchiver(async (harness) => {
          let refusals = 0;
          harness.beforeArchive = (): Promise<ChatCommandResult | void> => {
            if ((refusals += 1) > 5) return Promise.resolve();
            return refusal instanceof Error
              ? Promise.reject(refusal)
              : Promise.resolve(refusedFor(reasons[refusal]));
          };
          await harness.openPush();
          await harness.start([CHAT]);
          await harness.finish(CHAT, 'completed');
          await once(harness);
          expect(refusals).toBeGreaterThan(5);
        });
      },
    );

    it.each<[string, number, ChatCommandResult | Error]>([
      ['a read', 1, OVERLOAD],
      ['an archive for an overload', 2, OVERLOAD],
      ['an archive for work', 2, refusedFor(BACKGROUND_WORK_CHAT_REFUSAL)],
    ])(
      'waits longer each time core-daemon refuses %s, however many changes arrive',
      async (_name, readsPerTry, refusal) => {
        const waits = [200, 400, 200];
        const refusedAt: number[] = [];
        let reads = 0;
        let refusing = true;
        const refuses = (step: number): boolean => {
          if (!refusing || step !== readsPerTry) return false;
          refusedAt.push(performance.now());
          return true;
        };
        await withArchiver(
          async (harness) => {
            harness.beforeArchive = (): Promise<ChatCommandResult | void> => {
              if (!refuses(2)) return Promise.resolve();
              return refusal instanceof Error
                ? Promise.reject(refusal)
                : Promise.resolve(refusal);
            };
            await harness.openPush();
            await harness.start([CHAT, ...OTHERS]);
            await harness.finish(CHAT, 'completed');
            for (let count = 0; refusedAt.length < 3; count += 1) {
              await harness.commit(patch({ customTitle: `Change ${count}` }));
              await pause(20);
            }
            expect(reads).toBe(3 * readsPerTry);
            refusedAt
              .slice(1)
              .forEach((at, index) =>
                expect(at - (refusedAt[index] ?? at)).toBeGreaterThanOrEqual(
                  waits[index] ?? 0,
                ),
              );
            refusing = false;
            await once(harness);
          },
          {
            retryDelayMs: (tries) => waits[tries] ?? 20,
            work: () => {
              reads += 1;
              return refuses(1)
                ? Promise.reject(new DaemonChatWorkUnavailableError(refusal))
                : Promise.resolve(NO_WORK);
            },
          },
        );
      },
    );

    it('asks core-daemon again only after a read it gave up on has ended', async () => {
      let end = (): void => undefined;
      let reads = 0;
      await withArchiver(
        async (harness) => {
          await harness.openPush();
          await harness.start([CHAT]);
          await harness.finish(CHAT, 'completed');
          await eventually(() => expect(reads).toBe(1));
          await harness.commit(patch({ customTitle: 'A change' }));
          await pause(QUIET_MS);
          expect([reads, await harness.shown()]).toEqual([1, 'marked']);
          end();
          await once(harness);
        },
        {
          work: () => {
            reads += 1;
            return reads > 1
              ? Promise.resolve(NO_WORK)
              : Promise.reject(
                  new DaemonChatWorkUnavailableError(
                    new Error('Too late'),
                    new Promise((resolve) => {
                      end = resolve;
                    }),
                  ),
                );
          },
        },
      );
    });

    it('closes no chat while its kept session runs a background agent, by itself or by hand (CAN-9909)', async () => {
      await withArchiver(async (harness) => {
        const { launch, finish, mark, shown, archives } = harness;
        await harness.openPush();
        await launch('m-1');
        await mark('m-1');
        await withKeptSession(harness, 'm-1', async (agent) => {
          agent.starts();
          await finish('m-1', 'completed');
          await ended('m-1');
          for (const [operation, action] of [
            ['core.chat.archive', { type: 'chat.archive_tab' }],
            ['core.chat.delete', { type: 'chat.close_tab', mode: 'archive' }],
          ] as const)
            await expect(
              harness.instruct(
                operation,
                {
                  ...SCOPE,
                  commandId: operation,
                  action: { ...action, tabId: CHAT },
                },
                operation,
              ),
            ).resolves.toMatchObject({
              outcome: 'rejected',
              reason: BACKGROUND_WORK_CHAT_REFUSAL,
            });
          await pause(QUIET_MS);
          expect([await shown(), archives]).toEqual(['marked', []]);
          agent.ends();
          await once(harness);
        });
      });
    });

    it('archives a chat after its background agent ends, however often one started right before the archive', async () => {
      await withArchiver(async (harness) => {
        const { launch, finish, mark, shown, archives } = harness;
        const refusals = 5;
        const refused = (): number =>
          archives.filter((outcome) => outcome === 'rejected').length;
        await harness.openPush();
        await launch('m-1');
        await mark('m-1');
        await withKeptSession(harness, 'm-1', async (agent) => {
          harness.beforeArchive = (): Promise<void> => {
            if (refused() < refusals) agent.starts();
            return Promise.resolve();
          };
          await finish('m-1', 'completed');
          for (let count = 1; count <= refusals; count += 1) {
            await eventually(() => expect(refused()).toBe(count));
            await pause(QUIET_MS);
            expect([await shown(), refused()]).toEqual(['marked', count]);
            agent.ends();
          }
          await once(harness);
        });
      });
    });

    it('archives finished chats whose last event was never matched to their turn, without a new message', async () => {
      const chats = [CHAT, ...OTHERS];
      await withArchiver(async (harness) => {
        await harness.start(chats);
        for (const chatId of chats) {
          await endUnmatched(harness, chatId);
          expect(await chatNow(chatId)).toMatchObject({
            marker: false,
            runtime: { status: 'completed' },
          });
        }
        await harness.openPush();
        await once(harness, chats.length);
        for (const chatId of chats)
          expect([chatId, harness.outcomesOf(chatId)]).toEqual([
            chatId,
            ['applied'],
          ]);
      });
    });

    it.each<[RunEnd]>([['failed'], ['stopped'], ['empty'], ['lost-rows']])(
      'keeps a chat open after a %s turn although its mark is still set',
      async (end) => {
        await withArchiver(async (harness) => {
          await harness.launch(end);
          await endUnmatched(harness, end, end);
          await harness.mark(end);
          await harness.openPush();
          await pause(2 * QUIET_MS);
          expect([await harness.shown(), harness.archives]).toEqual([
            'marked',
            [],
          ]);
          const { runtime } = await chatNow();
          for (const status of ['completed', 'idle'] as const) {
            await harness.commit({
              type: 'runtime.patched',
              chatId: CHAT,
              runtime: { ...runtime, status },
            });
            await pause(2 * QUIET_MS);
            expect([status, await harness.shown(), harness.archives]).toEqual([
              status,
              'marked',
              [],
            ]);
          }
        });
      },
    );

    it.each<[string, 'kept' | 'pruned', 'completed' | 'failed', boolean]>([
      ['archives a finished chat', 'pruned', 'completed', false],
      ['keeps open a chat with lost rows', 'kept', 'failed', false],
      ['keeps open a chat with lost rows', 'pruned', 'failed', false],
      ['keeps open a chat with lost rows', 'pruned', 'failed', true],
    ])(
      '%s when its launch record is %s and its saved end is %s (marker: %s)',
      async (_name, record, outcome, marker) => {
        await withArchiver(async (harness) => {
          await harness.launch('m-1');
          await harness.mark('m-1');
          await endUnmatched(harness, 'm-1');
          const launch = await launchOf('m-1');
          const id = launch?.claim?.turnRunId ?? '';
          const { runtime } = await chatNow();
          await harness.commit(
            patch({
              turnEnds: { 'm-1': { outcome, endedAt: Date.now() } },
              ...(marker && { reducedRootTerminalTurnIds: [id] }),
            }),
            {
              type: 'runtime.patched',
              chatId: CHAT,
              runtime: {
                ...runtime,
                turn: {
                  ...serializeChatTurnState(initialChatTurnState()),
                  lastEnded: {
                    id,
                    origin: 'user',
                    userMessageId: 'm-1',
                    startedAtMs: 1,
                    endedAtMs: 2,
                    pauses: [],
                    outcome: 'completed',
                  },
                },
              },
            },
          );
          if (record === 'pruned')
            for (let count = 1; count <= 64; count += 1)
              await recordAttempt(
                harness.repository,
                attempt(
                  `busy-${count}`,
                  1_000 + count,
                  'ended',
                  'completed',
                  'chat-busy',
                ),
              );
          else if (launch)
            await recordAttempt(harness.repository, {
              ...withoutRevision(launch),
              transcriptIncomplete: true,
            });
          expect((await launchOf('m-1')) === undefined).toBe(
            record === 'pruned',
          );
          await harness.openPush();
          if (outcome === 'completed') return once(harness);
          await pause(2 * QUIET_MS);
          expect([await harness.shown(), harness.archives]).toEqual([
            'marked',
            [],
          ]);
        });
      },
    );

    it.each(['completed', 'lost-rows'] as const)(
      'settles a %s turn after core-daemon stopped before closing it, and archives the chat only if nothing was lost',
      async (end) => {
        await withArchiver(
          async (harness) => {
            const { repository, daemon, emit, runs } = harness;
            const write = repository.transactWith.bind(repository);
            let stopping = false;
            const writes = jest
              .spyOn(repository, 'transactWith')
              .mockImplementation((...args) => {
                const { mutationId } = { mutationId: '', ...args[2] };
                if (!mutationId.startsWith('turn-run-end:'))
                  return write(...args);
                stopping = true;
                return new Promise<never>(() => undefined);
              });
            await harness.launch('m-1');
            await harness.mark('m-1');
            if (end === 'lost-rows') await emit('m-1', LOST_ROW, UNSTORABLE);
            runs.get('m-1')?.end('completed');
            await eventually(async () =>
              expect([stopping, (await chatNow()).turnEnds?.['m-1']]).toEqual([
                true,
                expect.objectContaining({
                  outcome: end === 'completed' ? 'completed' : 'failed',
                }),
              ]),
            );
            writes.mockRestore();
            expect((await launchOf('m-1'))?.state).toBe('accepted');
            await daemon.reconcile.reconcileDaemonChatScope(
              repository,
              SCOPE,
              Date.now(),
              {},
            );
            await ended('m-1');
            await harness.mark('m-1');
            await harness.openPush();
            if (end === 'completed') return once(harness);
            await pause(2 * QUIET_MS);
            expect([await harness.shown(), harness.archives]).toEqual([
              'marked',
              [],
            ]);
          },
          { work: () => Promise.resolve(NO_WORK) },
        );
      },
    );

    it('leaves a stuck chat open while a window may show it or it has a scheduled draft, also one whose last queued message was cancelled', async () => {
      const cancelled = [
        ['chat-two', { status: 'queued', startedBy: 'the app' }, 'idle'],
        ['chat-three', { status: 'completed' }, 'completed'],
        ['chat-four', { startedBy: 'unknown' }, 'idle'],
      ] as const;
      const stuck = [CHAT, ...cancelled.map(([chatId]) => chatId)];
      const other = { focused: ['chat-other'] };
      const mayShow: Array<[string, ShownWindow[]]> = [
        ['no window yet', []],
        ['a window is loading', [other, {}]],
        ['no chat was shown yet', [{ focused: [] }]],
        ['on screen', [other, { focused: stuck }]],
        ['behind the settings', [{ focused: [], warm: stuck }]],
        ['on a paired phone', [other, { focused: stuck, remote: 'may read' }]],
      ];
      const elsewhere: ShownWindow[] = [
        { ...other, warm: stuck },
        { focused: stuck, remote: 'may not read' },
      ];
      let onLookup = (): void => undefined;
      const awaitsWatcher = (): Promise<boolean> => {
        onLookup();
        return Promise.resolve(false);
      };
      await withArchiver(
        async (harness) => {
          const { show, shown, commit, archives } = harness;
          const staysOpen = async (why: string): Promise<void> => {
            await pause(2 * QUIET_MS);
            for (const chatId of stuck)
              expect([why, chatId, await shown(chatId), archives]).toEqual([
                why,
                chatId,
                'marked',
                [],
              ]);
          };
          show([]);
          await harness.start(stuck);
          await endUnmatched(harness, CHAT);
          for (const [chatId, waiting, status] of cancelled) {
            await harness.finish(chatId, 'completed');
            await ended(chatId);
            await queueMessage(harness, chatId, waiting);
            await cancelQueuedMessage(harness, chatId);
            expect(await chatNow(chatId)).toMatchObject({
              marker: true,
              runtime: { status },
            });
          }
          await harness.openPush();
          for (const [why, windows] of mayShow) {
            show(windows);
            await staysOpen(why);
          }
          await commit(
            ...stuck.map((chatId) =>
              patch(
                { scheduledSendDraft: { runAt: new Date().toISOString() } },
                chatId,
              ),
            ),
          );
          show(elsewhere);
          await staysOpen('scheduled draft');
          const opened = new Promise<void>((resolve) => {
            let lookups = 0;
            onLookup = (): void => {
              lookups += 1;
              if (lookups < 2) return;
              show([{ focused: stuck }]);
              resolve();
            };
          });
          await commit(
            ...stuck.map((chatId) =>
              patch({ scheduledSendDraft: null }, chatId),
            ),
          );
          await opened;
          await staysOpen('opened right before the archive');
          onLookup = (): void => undefined;
          const prepared = new Promise<void>((resolve) => {
            harness.beforeArchive = (): Promise<void> => {
              harness.beforeArchive = (): Promise<void> => Promise.resolve();
              show([{ focused: stuck }]);
              resolve();
              return Promise.resolve();
            };
          });
          show(elsewhere);
          await prepared;
          await staysOpen('opened while its archive was prepared');
          show(elsewhere);
          await once(harness, stuck.length);
        },
        { awaitsWatcher },
      );
    });

    it('archives stuck chats one at a time and leaves out those that got work since the first archive', async () => {
      const [queued = '', running = '', agent = ''] = OTHERS;
      const last = ['chat-five', 'chat-six'];
      const chats = [CHAT, ...OTHERS, ...last];
      await withArchiver(async (harness) => {
        const { shown, outcomesOf } = harness;
        await harness.start(chats);
        for (const chatId of chats) await endUnmatched(harness, chatId);
        await withKeptSession(
          harness,
          agent,
          async (background) => {
            harness.afterArchive = async (): Promise<void> => {
              harness.afterArchive = (): Promise<void> => Promise.resolve();
              expect(await shown()).toBe('archived');
              await queueMessage(harness, queued);
              await launchOnDaemon(
                harness.instruct,
                SCOPE,
                running,
                'new-turn',
              );
              background.starts();
            };
            await harness.openPush();
            for (const chatId of [CHAT, ...last])
              await eventually(async () =>
                expect([chatId, await shown(chatId)]).toEqual([
                  chatId,
                  'archived',
                ]),
              );
            await pause(2 * QUIET_MS);
            expect(await shown(queued)).toBe('marked');
            expect(await shown(running)).toBe('open');
            expect(await shown(agent)).toBe('marked');
            expect(chats.map(outcomesOf)).toEqual([
              ['applied'],
              [],
              [],
              [],
              ['applied'],
              ['applied'],
            ]);
            await cancelQueuedMessage(harness, queued);
            background.ends();
            for (const chatId of [queued, agent])
              await eventually(async () =>
                expect([await shown(chatId), outcomesOf(chatId)]).toEqual([
                  'archived',
                  ['applied'],
                ]),
              );
            expect(await shown(running)).toBe('open');
          },
          agent,
        );
      });
    });
  });
}
