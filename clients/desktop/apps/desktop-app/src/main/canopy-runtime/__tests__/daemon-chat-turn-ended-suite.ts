import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  CHAT_TURN_LAUNCH_ATTEMPTS_PER_SCOPE,
  type ChatTurnLaunchAttemptRecord,
  type ChatTurnRunOutcome,
} from '@canopy/core-runtime/node/chat/storage/chat-turn-launch-attempts';
import {
  TOOL_SIGN_IN_WAIT_MS,
  toolSignInWaitId,
} from '@canopy/protocol/auth-recovery';
import {
  CoreChatMessageSendResultSchema,
  CoreChatScopeDeletionBeginResultSchema,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';
import * as chatWatcherAccess from '../../app-advisor/chat-watcher-access';
import { getAppAdvisorWatcherService } from '../../app-advisor/watchers';
import {
  markApprovalSettled,
  registerPendingApproval,
  resetPendingApprovalsForTests,
} from '../../approvals/pending-approvals';
import { EMPTY_BOT_TRIGGER_LEDGER } from '../../bots/bot-trigger-ledger';
import {
  desktopTurn,
  runBotTriggerReplyPass,
} from '../../bots/bot-trigger-reply';
import { readCommittedChatTurns } from '../../lib/committed-chat-scope';
import {
  waitForAgentReplyTurn,
  type AgentReplyWaitResult,
} from '@canopy/core-runtime/node/chat/reply-wait';
import {
  createChatReplyWaitDeps,
  desktopChatReplyWaitServices,
} from '../../pipelines/agent-reply-wait-chat';
import type { ChatReadContext } from '../../project-discovery/chat-target';
import { readTurnReplyInScope } from '../../project-discovery/reads/turn-reply';
import * as backgroundContext from '../../services/background-execution-context';
import { listWorktreeChatSummaries } from '../../services/chat-service';
import { onDaemonChatTurnEnded } from '../../services/daemon-chat-turn-ends';
import {
  awaitedDaemonTurn,
  electronDaemonTurnReads,
  recordedDaemonTurnEnd,
  settledDaemonTurn,
  type DaemonTurnReads,
} from '../../services/daemon-chat-turn-outcome';
import * as watcherSource from '../../services/daemon-chat-watcher-source';
import * as planReviewList from '../daemon-chat-plan-review-list';
import * as chatSession from '../daemon-chat-session';
import * as desktopRuntime from '../desktop-runtime';
import {
  peekDesktopCanopyRuntime,
  setDesktopCanopyRuntime,
} from '../desktop-runtime-access';
import {
  CHAT,
  CREATED_AT,
  QUIET_MS,
  SCOPE,
  daemonForTests,
  eventually,
  launchOnDaemon,
  message,
  pause,
  runtime,
  tab,
  withDaemonChats,
  type DaemonChatRepository,
  type Harness,
  type HarnessOptions,
  type RunStatus,
} from './daemon-chat-after-commit-suite';

export const ANSWER = 'The build is green again.';
export const LOST_ROW = 100;
export const UNSTORABLE = { type: 'canopy_delegation' };
const WATCHER_TASK = '00000000-0000-4000-8000-000000009906';
const WIRE = { workspaceId: SCOPE.projectId, worktreeId: SCOPE.worktreeId };

export const attempt = (
  messageId: string,
  generation: number,
  state: ChatTurnLaunchAttemptRecord['state'],
  outcome?: ChatTurnRunOutcome,
  chatId = CHAT,
): Omit<ChatTurnLaunchAttemptRecord, 'revision'> => ({
  attemptRef: `attempt-${generation}`,
  admissionGeneration: generation,
  chatId,
  messageId,
  eventNamespace: 'initial',
  state,
  ...((state === 'accepted' || state === 'ended') && {
    claim: {
      launchRequestId: `launch-${generation}`,
      intentDigest: 'digest',
      turnRunId: `run-${generation}`,
    },
  }),
  ...(outcome === undefined ? {} : { outcome }),
});

export async function recordAttempt(
  repository: DaemonChatRepository,
  record: Omit<ChatTurnLaunchAttemptRecord, 'revision'>,
  scope: { readonly projectId: string; readonly worktreeId: string } = SCOPE,
): Promise<void> {
  await repository.transactWith(
    scope,
    (_current, _at, transaction) => {
      transaction.turnLaunchAttempts?.put(record);
      return [];
    },
    { source: 'automation', chatIds: [record.chatId] },
  );
}

export function withoutRevision(
  record: ChatTurnLaunchAttemptRecord,
): Omit<ChatTurnLaunchAttemptRecord, 'revision'> {
  const { revision: _revision, ...staged } = record;
  void _revision;
  return staged;
}

export async function launchOf(
  messageId: string,
): Promise<ChatTurnLaunchAttemptRecord | undefined> {
  return (await readCommittedChatTurns(SCOPE))?.launchAttempts.find(
    (each) => each.messageId === messageId,
  );
}

export async function ended(messageId: string): Promise<void> {
  await eventually(async () =>
    expect((await launchOf(messageId))?.state).toBe('ended'),
  );
}

const assistant = (id: string, text: string): Record<string, unknown> => ({
  type: 'assistant',
  message: {
    id,
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-4-5',
    content: [{ type: 'text', text }],
    stop_reason: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  },
  parent_tool_use_id: null,
  session_id: `session-${id}`,
  uuid: `uuid-${id}`,
});

export interface TurnHarness extends Harness {
  readonly launch: (messageId: string) => Promise<void>;
  readonly stop: (messageId: string) => Promise<void>;
  readonly emit: (
    messageId: string,
    sequence: number,
    payload: Record<string, unknown>,
  ) => Promise<void>;
  readonly finish: (messageId: string, status: RunStatus) => Promise<void>;
}

function standIn<T>(served: Pick<Harness, 'query'>): T;
function standIn(served: Pick<Harness, 'query'>): unknown {
  const made: unknown = Object.assign(Object.create(null), served);
  return made;
}

export async function withDaemonTurns(
  run: (harness: TurnHarness) => Promise<void>,
  options: HarnessOptions = {},
): Promise<void> {
  const previous = peekDesktopCanopyRuntime();
  const session = jest.spyOn(chatSession, 'openDaemonChatSession');
  try {
    await withDaemonChats(async (harness) => {
      const { instruct, query, runs } = harness;
      session.mockResolvedValue(standIn({ query }));
      setDesktopCanopyRuntime(standIn({ query }));
      const emit: TurnHarness['emit'] = async (id, sequence, payload) => {
        const bound = runs.get(id);
        if (!bound) throw new Error(`No run for ${id}`);
        const [{ turnRunId }, , , sink] = bound.args;
        await sink({
          turnRunId,
          sequence,
          kind: 'transcript',
          format: 'canopy.chat-event.v1',
          terminal: payload.type === 'result',
          payload,
        });
      };
      await run({
        ...harness,
        emit,
        launch: (messageId) => launchOnDaemon(instruct, SCOPE, CHAT, messageId),
        stop: async (messageId) => {
          const launched = await launchOf(messageId);
          await expect(
            instruct(
              'core.chat.turn.cancel',
              {
                chatId: CHAT,
                reason: 'user',
                attempt: {
                  scope: WIRE,
                  messageId,
                  eventNamespace: launched?.eventNamespace,
                  attemptRef: launched?.attemptRef,
                  admissionGeneration: launched?.admissionGeneration,
                  turnRunId: launched?.claim?.turnRunId,
                  stopRequestId: `stop-${messageId}`,
                },
              },
              `stop-${messageId}`,
            ),
          ).resolves.toMatchObject({ attemptStop: 'stopped' });
        },
        finish: async (messageId, status) => {
          await emit(messageId, 1, assistant(`answer-${messageId}`, ANSWER));
          if (status === 'completed')
            await emit(messageId, 2, {
              type: 'result',
              subtype: 'success',
              is_error: false,
              duration_ms: 1,
              num_turns: 1,
              result: ANSWER,
              session_id: `session-answer-${messageId}`,
              total_cost_usd: 0,
              usage: { input_tokens: 1, output_tokens: 1 },
            });
          runs.get(messageId)?.end(status);
        },
      });
    }, options);
  } finally {
    session.mockRestore();
    setDesktopCanopyRuntime(previous);
  }
}

const REPLY_CONTEXT = {
  scope: { ...WIRE, chatId: CHAT },
  address: {
    projectId: SCOPE.projectId,
    taskId: SCOPE.worktreeId,
    chatId: CHAT,
  },
} as unknown as ChatReadContext;

async function waitForReply(messageId: string): Promise<AgentReplyWaitResult> {
  return waitForAgentReplyTurn(
    createChatReplyWaitDeps(
      REPLY_CONTEXT,
      await desktopChatReplyWaitServices(REPLY_CONTEXT),
    ),
    {
      messageId,
      recheckMs: 60_000,
      coalesceMs: 10,
      deadlineAt: Date.now() + 20_000,
      signal: new AbortController().signal,
    },
  );
}

const TURN_READS: DaemonTurnReads = {
  ...electronDaemonTurnReads,
  queue: () =>
    Promise.resolve({ snapshots: [], runningChatIds: new Set<string>() }),
};
const turnOf = (
  userMessageId: string,
): Parameters<typeof settledDaemonTurn>[0] => ({
  ...SCOPE,
  chatId: CHAT,
  userMessageId,
});
const settled = (
  userMessageId: string,
  reads: Partial<DaemonTurnReads> = {},
): ReturnType<typeof settledDaemonTurn> =>
  settledDaemonTurn(turnOf(userMessageId), { ...TURN_READS, ...reads });
const outcomeOf = async (id: string): Promise<readonly [string, string]> => [
  (await settled(id)).outcome,
  await recordedDaemonTurnEnd(turnOf(id), id, TURN_READS),
];

function failWrites(
  repository: DaemonChatRepository,
  fails: (mutationId: string) => boolean,
): jest.SpyInstance {
  const write = repository.transactWith.bind(repository);
  return jest
    .spyOn(repository, 'transactWith')
    .mockImplementation((...args) =>
      fails((args[2] as { mutationId?: string } | undefined)?.mutationId ?? '')
        ? Promise.reject(new Error('The disk is full'))
        : write(...args),
    );
}

const AGENT = {
  kind: 'project',
  projectType: 'code',
  projectId: 'sender-project',
  taskId: 'sender-task',
  chatId: 'sender-chat',
} as const;

async function queueWatched(
  instruct: Harness['instruct'],
  worktreeId: string = SCOPE.worktreeId,
): Promise<string> {
  const service = getAppAdvisorWatcherService();
  const reserved = await service.reserveInlineChatWatchers({
    destination: { ...SCOPE, worktreeId, chatId: 'chat-watcher' },
    recipient: { kind: 'root' },
    chatTurn: true,
    target: {
      projectId: SCOPE.projectId,
      taskId: SCOPE.worktreeId,
      chatId: CHAT,
    },
    entries: [{}],
    acceptedInputId: 'm-2',
    commandId: 'send-m-2',
  });
  if (!reserved.ok) throw new Error(reserved.error);
  const { agentSendAcceptance: acceptance } =
    CoreChatMessageSendResultSchema.parse(
      await instruct(
        'core.chat.message.send',
        {
          scope: WIRE,
          commandId: 'send-m-2',
          chatId: CHAT,
          messageId: 'm-2',
          text: 'Check the build.',
          mayQueueAgentSend: true,
          launchIntent: {
            cwdRootId: 'root-a',
            model: {
              selectedModelId: null,
              thinkingLevel: null,
              speed: null,
              contextWindow: null,
            },
            approval: { mode: 'ask', policyRevision: 0 },
            resume: false,
            billing: { from: 'no_composer', sender: 'agent-message' },
          },
          agentSend: {
            version: 1,
            agentSent: {
              sender: AGENT,
              chatTitle: 'Sender chat',
              projectLabel: 'Sender project',
            },
            provenance: {
              version: 1,
              capturedAt: '2026-12-22T09:00:00.000Z',
              acceptedInputId: 'm-2',
              sender: AGENT,
              owner: { kind: 'personal' },
            },
            hiddenContext: {
              kind: 'agent-sender-context',
              text: 'Sent by the agent of another chat.',
            },
          },
        },
        'send-m-2',
      ),
    );
  if (
    acceptance?.disposition !== 'queued' ||
    acceptance.queuedMessageId === undefined
  )
    throw new Error('Expected the message to wait');
  await service.confirmInlineChatWatchers(
    reserved.reservation.reservationId,
    acceptance,
  );
  return acceptance.queuedMessageId;
}

async function withWatchers(
  run: (
    harness: TurnHarness & {
      readonly sent: string[];
      readonly access: (now: 'yes' | 'refused' | 'unreadable') => void;
      readonly targetGone: () => void;
      readonly startApp: () => Promise<void>;
      readonly stopApp: () => Promise<void>;
      readonly arm: () => Promise<void>;
    },
  ) => Promise<void>,
  options: HarnessOptions = {},
): Promise<void> {
  const service = getAppAdvisorWatcherService();
  let access = 'yes';
  let targetGone = false;
  const isGone = (address: object): boolean =>
    targetGone && 'taskId' in address && address.taskId === SCOPE.worktreeId;
  const install = watcherSource.installDaemonChatWatcherSource;
  const sent: string[] = [];
  const spies = [
    jest
      .spyOn(watcherSource, 'installDaemonChatWatcherSource')
      .mockImplementation((host) =>
        install(host, { recheckMs: 50, retryDelayMs: () => 50 }),
      ),
    jest
      .spyOn(backgroundContext, 'backgroundExecutionContextEnabled')
      .mockReturnValue(false),
    jest
      .spyOn(chatWatcherAccess, 'resolveChatWatcherTarget')
      .mockImplementation(({ target }) =>
        isGone(target)
          ? Promise.reject(
              new chatWatcherAccess.ChatWatcherAccessError(
                'runtime_unavailable',
              ),
            )
          : Promise.resolve({
              kind: 'project',
              projectType: 'code',
              address: target,
            } as never),
      ),
    jest
      .spyOn(chatWatcherAccess, 'decideChatWatcherAccess')
      .mockImplementation((_recipient, target) =>
        Promise.resolve(
          (access === 'yes' && !isGone(target.address)
            ? {
                allowed: true,
                target,
                accountEpoch: 0,
                sourceOwner: { kind: 'personal' },
                resourceIncarnation: '1',
              }
            : {
                allowed: false,
                ...(access === 'refused'
                  ? { reason: 'owner_boundary' }
                  : {
                      reason: 'runtime_unavailable',
                      ...(access === 'unreadable' && { stateUnreadable: true }),
                    }),
              }) as never,
        ),
      ),
  ];
  const startApp = async (): Promise<void> => {
    service.configure(
      {
        getMainWindow: () => null,
        getAppAdvisorWindow: () => null,
        ensureAppAdvisorWindow: () => Promise.reject(new Error('No window.')),
        sendAppAdvisorWindowCommand: () => undefined,
        sendChatWindowCommand: () => false,
        deliverWatcherMessage: ({ hiddenContextText, text }) => {
          sent.push(`${text}${hiddenContextText ?? ''}`);
          return Promise.resolve('submitted');
        },
      },
      { deferStartupRecovery: true },
    );
    await service.reconcileAtStartup();
  };
  const stopApp = async (): Promise<void> => {
    service.shutdown();
    await service.drain();
  };
  try {
    await withDaemonTurns(async (harness) => {
      await harness.commit(tab('chat-watcher'));
      await harness.openPush();
      await startApp();
      await run({
        ...harness,
        sent,
        startApp,
        stopApp,
        access: (now) => void (access = now),
        targetGone: () => void (targetGone = true),
        arm: async () =>
          expect(
            await service.setupCanonicalChatWatchers({
              destination: { ...SCOPE, chatId: 'chat-watcher' },
              recipient: { kind: 'root' },
              watchers: [
                {
                  trigger: 'project_task_chat_completion',
                  target: {
                    projectId: SCOPE.projectId,
                    taskId: SCOPE.worktreeId,
                    chatId: CHAT,
                  },
                  armForNextCompletion: true,
                },
              ],
              chatTurn: true,
            }),
          ).toMatchObject({ ok: true, results: [{ status: 'created' }] }),
      });
    }, options);
  } finally {
    await stopApp();
    for (const spy of spies) spy.mockRestore();
  }
}

function registerWatcherCases(): void {
  it('tells a watcher once of a turn that ended while the app was closed, also after another restart', async () => {
    await withWatchers(async ({ launch, finish, arm, sent, ...app }) => {
      await arm();
      await launch('m-1');
      await app.stopApp();
      await finish('m-1', 'completed');
      await ended('m-1');
      expect(sent).toEqual([]);
      await app.startApp();
      await eventually(() => expect(sent).toHaveLength(1));
      expect(sent[0]).toContain('m-1');
      await app.stopApp();
      await app.startApp();
      await launch('m-2');
      await finish('m-2', 'completed');
      await ended('m-2');
      await pause(QUIET_MS);
      expect(sent).toHaveLength(1);
    });
  });

  it('never tells a watcher of a turn that ended while it might not read the chat, and waits while nobody can say', async () => {
    await withWatchers(async (harness) => {
      const { launch, finish, arm, sent, access, commit } = harness;
      await arm();
      await launch('m-1');
      access('refused');
      await finish('m-1', 'completed');
      await ended('m-1');
      await pause(QUIET_MS);
      access('yes');
      await launch('m-2');
      await pause(QUIET_MS);
      expect(sent).toEqual([]);
      access('unreadable');
      await finish('m-2', 'completed');
      await ended('m-2');
      await pause(QUIET_MS);
      expect(sent).toEqual([]);
      access('yes');
      await commit(tab('chat-later'));
      await eventually(() => expect(sent).toHaveLength(1));
      expect(sent[0]).toContain('m-2');
    });
  });

  it.each([
    ['its own turn ends', 'runs', 'restarted', 'completed'],
    ['it is cancelled', 'cancelled', 'closed', 'interrupted'],
    ['its sender is refused', 'refused', 'open', 'error'],
  ] as const)(
    "tells an inline watcher of an agent's message in the queue once, when %s (%s, app %s)",
    async (_when, end, app, disposition) => {
      await withWatchers(
        async ({ launch, finish, sent, instruct, runs, ...harness }) => {
          await launch('m-1');
          const queuedMessageId = await queueWatched(instruct);
          if (app !== 'open') await harness.stopApp();
          if (app === 'restarted') await harness.startApp();
          if (end === 'cancelled')
            await expect(
              instruct(
                'core.chat.queue.entry.cancel',
                {
                  scope: WIRE,
                  commandId: 'cancel-m-2',
                  chatId: CHAT,
                  entryId: queuedMessageId,
                },
                'cancel-m-2',
              ),
            ).resolves.toMatchObject({ outcome: 'applied' });
          else {
            await pause(QUIET_MS);
            expect(sent).toEqual([]);
            await finish('m-1', 'completed');
            await ended('m-1');
          }
          if (app === 'closed') {
            expect(sent).toEqual([]);
            await harness.startApp();
          }
          if (end === 'runs') {
            await eventually(() => expect(runs.has('m-2')).toBe(true));
            await pause(QUIET_MS);
            expect(sent).toEqual([]);
            await finish('m-2', 'completed');
          }
          await eventually(() => expect(sent).toHaveLength(1));
          expect(sent[0]).toContain('"sourceInputId": "m-2"');
          expect(sent[0]).toContain(`"disposition": "${disposition}"`);
          if (end === 'cancelled') await finish('m-1', 'completed');
          await pause(QUIET_MS);
          expect(sent).toHaveLength(1);
          expect(runs.has('m-2')).toBe(end === 'runs');
        },
        {
          agentSendCheck: () =>
            Promise.resolve(
              end === 'refused'
                ? {
                    status: 'refused',
                    code: 'not_found',
                    message: 'The sender chat is not available.',
                  }
                : { status: 'allowed' },
            ),
        },
      );
    },
  );

  it.each(['task', 'chat'] as const)(
    'tells a waiting watcher once when its target %s is deleted, and nothing while that cannot be read',
    async (gone) => {
      await withWatchers(
        async ({ launch, commit, commitTo, sent, instruct, ...harness }) => {
          const list = join(
            harness.dataRoot,
            'workspaces',
            SCOPE.projectId,
            'worktrees.json',
          );
          const { worktrees } = z
            .object({ worktrees: z.array(z.unknown()) })
            .parse(JSON.parse(await readFile(list, 'utf8')));
          const watcherTask = {
            uuid: WATCHER_TASK,
            storageKey: WATCHER_TASK,
            displayName: 'watcher',
            branchName: 'watcher',
            createdAt: CREATED_AT,
          };
          const saveTasks = (...tasks: unknown[]): Promise<void> =>
            writeFile(list, JSON.stringify({ version: 2, worktrees: tasks }));
          await saveTasks(...worktrees, watcherTask);
          await commitTo(
            { ...SCOPE, worktreeId: WATCHER_TASK },
            tab('chat-watcher'),
          );
          await launch('m-1');
          await queueWatched(instruct, WATCHER_TASK);
          if (gone === 'task') {
            harness.access('unreadable');
            const { fenceId } = CoreChatScopeDeletionBeginResultSchema.parse(
              await instruct(
                'core.chat.scope.deletion.begin',
                {
                  scope: SCOPE,
                  fence: 'service',
                  ttlMs: 60_000,
                  teardownLiveTurns: true,
                },
                'delete-begin',
              ),
            );
            await instruct(
              'core.chat.scope.deletion.complete',
              { fenceId, wipe: true },
              'delete-complete',
            );
          }
          await writeFile(list, 'unreadable');
          harness.targetGone();
          harness.access('yes');
          await pause(QUIET_MS);
          expect(sent).toEqual([]);
          if (gone === 'task') await saveTasks(watcherTask);
          else {
            await saveTasks(...worktrees, watcherTask);
            await pause(QUIET_MS);
            expect(sent).toEqual([]);
            await commit({ type: 'tab.removed', tabId: CHAT });
          }
          await eventually(() => expect(sent).toHaveLength(1));
          expect(sent[0]).toContain('"sourceInputId": "m-2"');
          expect(sent[0]).toContain(`"endReason": "${gone}_gone"`);
          await pause(QUIET_MS);
          expect(sent).toHaveLength(1);
        },
        { agentSendCheck: () => Promise.resolve({ status: 'allowed' }) },
      );
    },
  );

  it("reads no message of a chat the watcher's owner may not read, and tells nothing of it", async () => {
    const { installDaemonChatWatcherSource } =
      await import('../../services/daemon-chat-watcher-source');
    let access: 'yes' | 'no' = 'no';
    const asked = new Set<string>();
    const told: string[] = [];
    const reads: string[] = [];
    const take = (id: string, inputId: string): Promise<'fired'> => {
      told.push(`${id}:${inputId}`);
      return Promise.resolve('fired');
    };
    await withDaemonTurns(async ({ launch, finish, openPush, commit }) => {
      await openPush();
      await launch('m-1');
      const done = {
        ...SCOPE,
        event: 'done',
        chatId: CHAT,
        armedAt: Date.now(),
      } as const;
      const source = installDaemonChatWatcherSource(
        {
          armed: () =>
            Promise.resolve([
              { ...done, id: 'any' },
              { ...done, id: 'bound', inputId: 'm-1' },
              { ...SCOPE, id: 'starts', event: 'started', armedAt: 0 },
            ]),
          hasTask: () => Promise.resolve(true),
          mayRead: ({ id }) => {
            asked.add(id);
            return Promise.resolve(access);
          },
          done: ({ id }, _chat, { inputId }) => take(id, inputId),
          started: ({ id }, _chat, { inputId }) => take(id, inputId),
        },
        {
          reads: {
            ...TURN_READS,
            transcript: (scope, chatId) => {
              reads.push(chatId);
              return TURN_READS.transcript(scope, chatId);
            },
          },
        },
      );
      try {
        await finish('m-1', 'completed');
        await ended('m-1');
        await eventually(() =>
          expect([...asked].sort()).toEqual(['any', 'bound', 'starts']),
        );
        await pause(QUIET_MS);
        expect(told).toEqual([]);
        expect(reads).toEqual([]);
        access = 'yes';
        await commit(tab('chat-later'));
        await eventually(() =>
          expect([...told].sort()).toEqual([
            'any:m-1',
            'bound:m-1',
            'starts:m-1',
          ]),
        );
        expect(reads).toContain(CHAT);
      } finally {
        source.stop();
      }
    });
  });
}

export function registerDaemonChatTurnEndedSuite(): void {
  describe('main learns once how a turn core-daemon ran has ended', () => {
    it("tells of each Bot turn's end once, also one recorded after the chat's last event or while the stream was away", async () => {
      const at = { projectId: APP_ADVISOR_PROJECT_ID, worktreeId: 'entry-1' };
      const ends: string[] = [];
      const stop = onDaemonChatTurnEnded(({ state: { lastEnded } }) =>
        ends.push(`${lastEnded?.userMessageId}:${lastEnded?.outcome}`),
      );
      try {
        await withDaemonTurns(
          async ({ commitTo, repository, openPush, losePush }) => {
            const put = (
              ...record: Parameters<typeof attempt>
            ): Promise<void> =>
              recordAttempt(repository, attempt(...record), at);
            await commitTo(at, tab(CHAT));
            await put('m-0', 1, 'ended', 'completed');
            await openPush();
            await put('m-1', 2, 'accepted');
            await commitTo(at, runtime('streaming', 'm-1'));
            await pause(QUIET_MS);
            expect(ends).toEqual([]);
            await commitTo(at, runtime('completed'));
            await put('m-1', 2, 'ended', 'completed');
            await eventually(() => expect(ends).toEqual(['m-1:completed']));
            losePush();
            await put('m-2', 3, 'ended', 'failed');
            await put('m-3', 4, 'ended', 'cancelled');
            await put('m-4', 5, 'ended', 'interrupted');
            await put('m-5', 6, 'rejected');
            for (let opens = 0; opens < 2; opens += 1) {
              await openPush();
              await eventually(() => expect(ends).toHaveLength(3));
              losePush();
            }
            expect(ends.slice(1)).toEqual(['m-2:failed', 'm-3:cancelled']);
          },
          {
            scopes: [{ workspaceId: at.projectId, worktreeId: at.worktreeId }],
          },
        );
      } finally {
        stop();
      }
    });

    it('hands a workflow step the reply as soon as the end is recorded, and a failed or cancelled turn as that', async () => {
      await withDaemonTurns(async ({ launch, finish, openPush }) => {
        await openPush();
        await launch('m-1');
        await expect(
          readTurnReplyInScope(REPLY_CONTEXT, 'm-1'),
        ).resolves.toEqual({ kind: 'not_settled' });
        let told = false;
        const waiting = waitForReply('m-1').finally(() => (told = true));
        await pause(QUIET_MS);
        expect(told).toBe(false);
        await finish('m-1', 'completed');
        await expect(waiting).resolves.toMatchObject({
          kind: 'settled',
          endedTurnId: 'm-1',
          state: 'completed',
        });
        await expect(
          readTurnReplyInScope(REPLY_CONTEXT, 'm-1'),
        ).resolves.toMatchObject({
          kind: 'reply',
          reply: { fullText: ANSWER },
        });
        for (const status of ['failed', 'cancelled'] as const) {
          await launch(status);
          await finish(status, status);
          await expect(waitForReply(status)).resolves.toMatchObject({
            endedTurnId: status,
            state: status,
          });
        }
      });
    });

    it('keeps a workflow step waiting while a turn is paused for a tool sign-in, until the chat goes on without it', async () => {
      await withDaemonTurns(
        async ({ launch, finish, openPush, repository }) => {
          await openPush();
          await launch('m-1');
          await finish('m-1', 'cancelled');
          await ended('m-1');
          const stopped = await launchOf('m-1');
          if (!stopped) throw new Error('Expected a launch');
          const stoppedAt = Date.now();
          await recordAttempt(repository, {
            ...withoutRevision(stopped),
            stopRequestId: toolSignInWaitId(
              { resume: 'automatic', stoppedAt },
              stopped.attemptRef,
            ),
          });
          const awaited = async (now: number): Promise<string> =>
            (await awaitedDaemonTurn(turnOf('m-1'), TURN_READS, () => now))
              .outcome;
          expect(await awaited(stoppedAt)).toBe('pending');
          expect(await awaited(stoppedAt + TOOL_SIGN_IN_WAIT_MS + 1)).toBe(
            'cancelled',
          );
          expect((await settled('m-1')).outcome).toBe('cancelled');
          let told = false;
          const waiting = waitForReply('m-1').finally(() => (told = true));
          await pause(QUIET_MS);
          expect(told).toBe(false);
          await launch('m-2');
          await finish('m-2', 'completed');
          await expect(waiting).resolves.toMatchObject({
            endedTurnId: 'm-1',
            state: 'cancelled',
          });
        },
      );
    });

    it('records an end again when its first write fails, and never calls a turn that lost a row finished', async () => {
      await withDaemonTurns(async (harness) => {
        const { launch, finish, emit, openPush, repository } = harness;
        await openPush();
        let failures = 0;
        const writes = failWrites(
          repository,
          (id) =>
            id.endsWith(`:${LOST_ROW}`) ||
            (id.startsWith('turn-run-end:') && (failures += 1) === 1),
        );
        try {
          await launch('m-1');
          await finish('m-1', 'completed');
          await expect(waitForReply('m-1')).resolves.toMatchObject({
            state: 'completed',
          });
          expect(failures).toBeGreaterThan(1);
          await launch('m-2');
          await emit('m-2', LOST_ROW, assistant('part-1', 'Looking at it.'));
          await finish('m-2', 'completed');
          await expect(waitForReply('m-2')).resolves.toMatchObject({
            endedTurnId: 'm-2',
            state: 'failed',
          });
          expect(await launchOf('m-2')).toMatchObject({
            outcome: 'completed',
            transcriptIncomplete: true,
          });
        } finally {
          writes.mockRestore();
        }
      });
    });

    it('knows a run lost rows when too many came before it was accepted, or its chat or provider could not be written', async () => {
      const { frames } = await daemonForTests();
      const open = (
        providerId = 'claude',
      ): ReturnType<
        ReturnType<typeof frames.createDaemonChatTurnFrameWriter>['open']
      > =>
        frames
          .createDaemonChatTurnFrameWriter({
            getRepository: () => undefined,
            toolsNamespace: 'canopy',
            ownership: {} as never,
            storage: {
              resolve: () => {
                throw new Error('No such chat folder');
              },
            },
          })
          .open({
            scope: SCOPE,
            chatId: CHAT,
            messageId: 'm-1',
            turnRunId: 'run-1',
            providerId,
          });
      const row = (
        sequence: number,
      ): Parameters<ReturnType<typeof open>['frame']>[0] => ({
        turnRunId: 'run-1',
        sequence,
        kind: 'transcript',
        format: 'canopy.chat-event.v1',
        terminal: false,
        payload: assistant('part-1', 'Looking at it.'),
      });
      const early = open();
      for (let at = 1; at <= 1_024; at += 1) early.frame(row(at));
      expect(early.incomplete()).toBe(false);
      early.frame(row(1_025));
      expect(early.incomplete()).toBe(true);
      for (const providerId of ['claude', 'cursor']) {
        const run = open(providerId);
        run.accept();
        expect(run.incomplete()).toBe(false);
        run.frame(row(1));
        expect(run.incomplete()).toBe(true);
      }
      const refused = open();
      refused.frame(row(1));
      refused.refuse();
      expect(refused.incomplete()).toBe(false);
    });

    it('keeps the record of a running turn in a full scope, and the same answer about its end once newer turns pushed the record out', async () => {
      await withDaemonTurns(async (harness) => {
        const { commit, launch, emit, finish, repository } = harness;
        const fill = async (from: number): Promise<void> => {
          for (let at = 1; at <= CHAT_TURN_LAUNCH_ATTEMPTS_PER_SCOPE; at += 1)
            await recordAttempt(
              repository,
              attempt(
                `busy-${from + at}`,
                from + at,
                'ended',
                'completed',
                'chat-busy',
              ),
            );
        };
        await commit(tab('chat-busy'));
        await launch('m-1');
        await fill(1_000);
        expect(await launchOf('m-1')).toMatchObject({ state: 'accepted' });
        expect(await outcomeOf('m-1')).toEqual(['pending', 'open']);
        await emit('m-1', LOST_ROW, UNSTORABLE);
        await finish('m-1', 'completed');
        await ended('m-1');
        expect(await outcomeOf('m-1')).toEqual(['failed', 'ended']);
        await fill(2_000);
        expect(await launchOf('m-1')).toBeUndefined();
        expect(await outcomeOf('m-1')).toEqual(['failed', 'ended']);
      });
    });

    it('answers "not known yet" for a turn it cannot read or that waits for its resume, and never calls it finished', async () => {
      await withDaemonTurns(async ({ launch, finish, repository }) => {
        await launch('m-1');
        await finish('m-1', 'completed');
        await ended('m-1');
        expect(await outcomeOf('m-1')).toEqual(['completed', 'ended']);
        for (const committed of [
          (): Promise<never> => Promise.reject(new Error('Unreadable')),
          (): Promise<null> => Promise.resolve(null),
        ])
          await expect(settled('m-1', { committed })).resolves.toMatchObject({
            outcome: 'pending',
          });
        await launch('m-2');
        const running = await launchOf('m-2');
        if (!running) throw new Error('Expected a launch');
        await recordAttempt(repository, {
          ...withoutRevision(running),
          state: 'ended',
          outcome: 'interrupted',
        });
        await expect(settled('m-2')).resolves.toMatchObject({
          outcome: 'pending',
        });
        await recordAttempt(repository, attempt('m-3', 900, 'accepted'));
        await expect(settled('m-2')).resolves.toMatchObject({
          outcome: 'cancelled',
          abandoned: true,
        });
      });
    });

    it("posts a Bot's Linear answer exactly once, nothing for a failed or incomplete turn, and waits while the state is unknown", async () => {
      const home = {
        projectId: APP_ADVISOR_PROJECT_ID,
        worktreeId: BOT_PRIMARY_SCOPE_ID,
      };
      const posts: string[] = [];
      const names = ['good', 'failed', 'incomplete'] as const;
      const keys = ['a', 'b', 'c'].map((digit) => digit.repeat(32));
      const inputs = keys.map((key) => `bot-trigger-${key}`);
      await withDaemonTurns(async ({ dataRoot, commitTo, repository }) => {
        const pass = (): Promise<boolean> =>
          runBotTriggerReplyPass({
            currentAccountId: () => Promise.resolve('account-1'),
            turn: desktopTurn,
            bot: () =>
              Promise.resolve({
                name: 'Orchestrator',
                glyph: { kind: 'default' } as never,
              }),
            post: (dedupeKey, { text }) => {
              posts.push(`${dedupeKey}: ${text}`);
              return Promise.resolve('posted');
            },
            now: () => Date.now(),
          });
        const put = (
          index: number,
          state: ChatTurnLaunchAttemptRecord['state'],
          outcome?: ChatTurnRunOutcome,
          extra: object = {},
        ): Promise<void> =>
          recordAttempt(
            repository,
            {
              ...attempt(inputs[index] ?? '', index + 1, state, outcome),
              ...extra,
            },
            home,
          );
        await commitTo(
          home,
          tab(CHAT),
          ...inputs.flatMap((id) => [
            message(CHAT, id, 'user', [{ type: 'text', text: 'An event' }]),
            message(CHAT, `answer-${id}`, 'assistant', [
              { type: 'text', text: ANSWER },
            ]),
          ]),
        );
        const at = new Date(Date.now() - 10 * 60_000).toISOString();
        const dir = join(dataRoot, 'bot-triggers');
        const file = join(dir, 'replies.json');
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, `${APP_ADVISOR_BOT_ID}.json`),
          JSON.stringify({
            ...EMPTY_BOT_TRIGGER_LEDGER,
            entries: Object.fromEntries(
              keys.map((key) => [
                key,
                {
                  source: 'linear',
                  kind: 'mentioned',
                  itemKey: 'linear:issue:1',
                  occurredAt: at,
                  recordedAt: at,
                  caughtUp: false,
                  state: 'delivered',
                  chatId: CHAT,
                },
              ]),
            ),
          }),
        );
        await writeFile(
          file,
          JSON.stringify({
            version: 1,
            records: Object.fromEntries(
              names.map((name, index) => [
                `event-${name}`,
                {
                  accountId: 'account-1',
                  createdAt: at,
                  bots: [{ botId: APP_ADVISOR_BOT_ID, ledgerKey: keys[index] }],
                  state: 'waiting',
                  attempts: 0,
                },
              ]),
            ),
          }),
        );
        await put(0, 'accepted');
        await put(1, 'ended', 'failed');
        await put(2, 'ended', 'completed', { transcriptIncomplete: true });
        await expect(pass()).resolves.toBe(true);
        await put(0, 'ended', 'completed');
        const chats = join(dataRoot, 'app-workspaces');
        await rename(chats, `${chats}-away`);
        await expect(pass()).resolves.toBe(true);
        await rename(`${chats}-away`, chats);
        expect(posts).toEqual([]);
        await expect(pass()).resolves.toBe(false);
        await pass();
        expect(posts).toEqual([`event-good: ${ANSWER}`]);
        expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
          records: {
            'event-good': { state: 'done', outcome: 'posted' },
            'event-failed': { state: 'done', outcome: 'nothing' },
            'event-incomplete': { state: 'done', outcome: 'nothing' },
          },
        });
      });
    });

    it("says on a chat's row that a tool approval holds its turn, and never what the approval asks", async () => {
      await withDaemonTurns(async ({ launch, commit, query }) => {
        const spies = [
          jest
            .spyOn(desktopRuntime, 'getActiveDesktopRuntimeIfAccepting')
            .mockReturnValue({ daemonChatStatePort: {}, query } as never),
          jest
            .spyOn(planReviewList, 'readWaitingPlansForSummary')
            .mockResolvedValue({
              status: 'read',
              plans: new Map(),
              unreadable: new Set(),
            }),
        ];
        const readRow = async (): Promise<object | undefined> =>
          (await listWorktreeChatSummaries(WIRE)).find(
            ({ chatId }) => chatId === CHAT,
          );
        try {
          await launch('m-1');
          await commit(runtime('awaiting_input', 'm-1'));
          const free = { turnActive: true, awaitingApproval: false };
          expect(await readRow()).toMatchObject(free);
          registerPendingApproval({
            requestId: 'approval-1',
            sessionKey: 'session-1',
            presentation: {
              ...SCOPE,
              chatId: CHAT,
              provider: 'claude',
              title: 'Run canary-title',
              details: { kind: 'tool', toolName: 'canary-tool' },
            },
            getWindow: () => null,
            localWindowOnly: false,
            revalidate: () => Promise.resolve('prompt'),
            redeliver: () => false,
            host: null,
            abort: new AbortController(),
          });
          const held = await readRow();
          expect(held).toMatchObject({
            turnActive: true,
            awaitingApproval: true,
          });
          expect(JSON.stringify(held)).not.toContain('canary');
          markApprovalSettled('approval-1');
          expect(await readRow()).toMatchObject(free);
        } finally {
          resetPendingApprovalsForTests();
          for (const spy of spies) spy.mockRestore();
        }
      });
    });

    registerWatcherCases();
  });
}
