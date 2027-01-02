import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { forgetDoMock } from '../../__tests__/forgetDoMock';
import type * as ChatHostModule from '../../../../core-daemon/src/chat-host';
import {
  type ChatRuntimeState,
  type ChatSendMessageRequest,
  type PersistedChatTab,
  type ResumeQueueEntry,
  type ResumeQueueSnapshot,
  type UsageLimitedChatEntry,
} from '@canopy/desktop-shared/types';
import { USAGE_LIMIT_RESUME_CONTINUE_PROMPT } from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import { CODE_REVIEW_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { RETIRED_CODE_REVIEW_CHAT_MESSAGE } from '@canopy/protocol/retired-chat-scopes';
import { resumeEffectDisclosure } from '@canopy/ui-shared/lib/interrupted-work-copy';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import * as daemonAccess from '../canopy-runtime/electron-daemon-access';
import type * as ResumeModule from '../ipc/usage-limited-chats';
import type * as RegistryModule from '../lib/usage-limited-chats-registry';
import { usageLimitDaemon } from './helpers/usage-limit-daemon';
import {
  startDaemonChatHostSession,
  type DaemonChatHostSession,
} from '../lib/__tests__/fixtures/daemon-chat-host-session';
import type * as QueueChecksModule from '../services/resume-queue-checks';
import type * as QueueHostModule from '../services/resume-queue-host';
import type * as QueueModule from '../services/resume-queue-service';

const CHAT_HOST = '../../../../core-daemon/src/chat-host';
const DAEMON_ACCESS = '../canopy-runtime/electron-daemon-access';
const DESKTOP_RUNTIME = '../canopy-runtime/desktop-runtime';
const QUEUE_HOST = '../services/resume-queue-host';

const SCOPE = {
  projectId: 'resume-project',
  worktreeId: '3f1c2d4e-5a6b-5c7d-8e9f-0a1b2c3d4e5f',
};
const CHAT = 'chat-daemon';
const TARGET = { ...SCOPE, chatId: CHAT };
const MESSAGES_FIRST =
  'This resume waits for the messages queued in this chat. Send or remove them first.';
const NOT_READ =
  'This resume waits until the background service can read the chat.';
const PROMPT = 'user-1';
const RECORDED_TITLE = 'Recorded title';

export interface ResumeApp {
  readonly resume: typeof ResumeModule;
  readonly registry: typeof RegistryModule;
  readonly queue: typeof QueueModule;
}
export interface ResumeAppHost {
  dataRoot(): string;
  run(use: (app: ResumeApp) => Promise<void>): Promise<void>;
  sentCount(): number;
  answerSends(answer: (request: ChatSendMessageRequest) => Promise<void>): void;
}

type QueueWiring = Parameters<typeof QueueHostModule.configureResumeQueue>[0];
type DaemonHost = ReturnType<typeof ChatHostModule.composeDaemonChatHost>;
type Repository = NonNullable<ReturnType<DaemonHost['repository']>>;
type DaemonConnections = ReturnType<
  typeof daemonAccess.getElectronDaemonConnections
>;

export function registerResumeDaemonChatReadsSuite(
  registering: ResumeAppHost,
): void {
  describe('resuming a usage-limited chat core-daemon owns (CAN-9905)', () => {
    let daemon: DaemonChatHostSession;
    let host: DaemonHost | undefined;
    let changes = 0;
    let beforeBind: ((id: string) => Promise<void> | undefined) | undefined;
    let wiring: QueueWiring | undefined;
    let reads: string[] = [];
    let beforeRead: ((operation: string) => Promise<void>) | undefined;
    let doubles: { mockRestore(): void }[] = [];
    let Checks: typeof QueueChecksModule.ResumeQueueChecks | undefined;
    const app: ResumeAppHost = {
      ...registering,
      run: (use) =>
        registering.run(async (process) => {
          ({ ResumeQueueChecks: Checks } =
            await import('../services/resume-queue-checks'));
          await use(process);
        }),
    };

    beforeEach(async () => {
      const root = app.dataRoot();
      await seedWorkspace(root);
      const checkout = join(root, 'checkout');
      await mkdir(checkout, { recursive: true });
      jest.doMock(CHAT_HOST, () => {
        const actual = jest.requireActual<typeof ChatHostModule>(CHAT_HOST);
        return {
          ...actual,
          composeDaemonChatHost: (
            ...args: Parameters<typeof actual.composeDaemonChatHost>
          ): ReturnType<typeof actual.composeDaemonChatHost> =>
            (host = actual.composeDaemonChatHost(...args)),
        };
      });
      beforeBind = undefined;
      daemon = await startDaemonChatHostSession({
        beforeBind: (id) => beforeBind?.(id),
        dataRoot: root,
        checkoutOf: () => checkout,
      });
      const shareOnlyTheChatConnections = (): object => {
        const own = jest.requireActual<typeof daemonAccess>(DAEMON_ACCESS);
        const get: DaemonConnections['get'] = (caller, ...rest) =>
          (caller.clientInstanceId.startsWith('electron-main:chat')
            ? daemonAccess
            : own
          )
            .getElectronDaemonConnections()
            .get(caller, ...rest);
        return lazily(DAEMON_ACCESS, {
          getElectronDaemonFilesContext: () =>
            daemonAccess.getElectronDaemonFilesContext(),
          getElectronDaemonConnections: () =>
            new Proxy(own.getElectronDaemonConnections(), {
              get: (connections, name): unknown =>
                name === 'get' ? get : Reflect.get(connections, name),
            }),
        });
      };
      jest.doMock(DAEMON_ACCESS, shareOnlyTheChatConnections);
      reads = [];
      beforeRead = undefined;
      daemon.intercept(async ({ operation }) => {
        reads.push(operation);
        await beforeRead?.(operation);
      });
      wiring = undefined;
      const query = async (
        operation: string,
        params: unknown,
      ): Promise<unknown> => {
        const { client } = (await daemonAccess
          .getElectronDaemonConnections()
          .get(
            { clientInstanceId: 'electron-main:chat-reads' } as never,
            new AbortController().signal,
          )) as unknown as {
          client: { query(name: string, input: unknown): Promise<unknown> };
        };
        return client.query(operation, params);
      };
      jest.doMock(DESKTOP_RUNTIME, () => {
        let runtime: DesktopCanopyDispatcher | undefined;
        return lazily(DESKTOP_RUNTIME, {
          getActiveDesktopRuntimeIfAccepting: (): DesktopCanopyDispatcher => {
            if (runtime) return runtime;
            const { createDaemonChatStatePort } = jest.requireActual<{
              createDaemonChatStatePort: (
                dispatcher: DesktopCanopyDispatcher,
              ) => DesktopCanopyDispatcher['daemonChatStatePort'];
            }>('../canopy-runtime/core-chat-state-adapter');
            const dispatcher = { query } as unknown as DesktopCanopyDispatcher;
            dispatcher.daemonChatStatePort =
              createDaemonChatStatePort(dispatcher);
            return (runtime = dispatcher);
          },
        });
      });
      jest.doMock(QUEUE_HOST, () =>
        lazily(QUEUE_HOST, {
          configureResumeQueue: (next: QueueWiring): void => {
            wiring = next;
          },
        }),
      );
      await daemon.createChat(SCOPE, CHAT);
      await daemon.send(SCOPE, CHAT, PROMPT);
      await daemon.finish(PROMPT);
    }, 60_000);

    afterEach(async () => {
      usageLimitDaemon.reset();
      for (const double of doubles) double.mockRestore();
      doubles = [];
      Checks = undefined;
      for (const path of [
        CHAT_HOST,
        DAEMON_ACCESS,
        DESKTOP_RUNTIME,
        QUEUE_HOST,
      ])
        forgetDoMock(jest, path);
      await daemon.stop();
      host = undefined;
    }, 60_000);

    const limited = (
      over: Partial<UsageLimitedChatEntry> = {},
    ): UsageLimitedChatEntry => ({
      ...TARGET,
      provider: 'codex',
      detectedAt: Date.now(),
      resumeReason: 'usage_limit',
      interruptedUserMessageId: PROMPT,
      workspaceName: 'Resume project',
      chatTitle: RECORDED_TITLE,
      ...over,
    });

    const change = async (
      ...mutations: Parameters<Repository['transact']>[1]
    ): Promise<void> => {
      const repository = host?.repository();
      if (!repository) throw new Error('No daemon chat host');
      changes += 1;
      await repository.transact(SCOPE, mutations, {
        source: 'automation',
        mutationId: `change-${changes}`,
      });
    };
    const savedChat = async (): Promise<PersistedChatTab> => {
      const state = await host?.repository()?.getState(SCOPE, {
        chatIds: [CHAT],
        fullTranscript: true,
      });
      const tab = state?.tabsFile.tabs.find(({ id }) => id === CHAT);
      if (!tab) throw new Error('No daemon chat');
      return tab;
    };

    const startTurn = async (messageId: string): Promise<void> => {
      await daemon.send(SCOPE, CHAT, messageId);
      for (let tries = 0; tries < 250; tries += 1) {
        const state = await host?.repository()?.getState(SCOPE);
        if (state?.runtimeByChatId[CHAT]?.status === 'streaming') return;
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`The turn of ${messageId} did not start`);
    };

    const asResume = async (messageId: string): Promise<void> => {
      const { messages } = await savedChat();
      const saved = messages.find(({ id }) => id === messageId);
      if (!saved) throw new Error(`${messageId} is not in the chat`);
      await change({
        type: 'message.upserted',
        chatId: CHAT,
        message: {
          ...saved,
          autoResume: {
            reason: 'usage_limit',
            resumesUserMessageId: PROMPT,
            resendsUserMessage: false,
          },
          blocks: [{ type: 'text', text: USAGE_LIMIT_RESUME_CONTINUE_PROMPT }],
        },
      });
    };
    const sendResume = async (
      messageId: string,
      options?: { readonly taken: boolean },
    ): Promise<void> => {
      await daemon.send(SCOPE, CHAT, messageId, options);
      await asResume(messageId);
    };

    const setRuntime = (runtime: ChatRuntimeState): Promise<void> =>
      change({ type: 'runtime.patched', chatId: CHAT, runtime });
    const releaseMessages = (): Promise<void> =>
      setRuntime({ status: 'completed', queuedMessageIds: [] });
    const holdMessage = (): Promise<void> =>
      setRuntime({
        status: 'queued',
        queuedMessageIds: ['held-1'],
        queuedMessages: [
          {
            id: 'held-1',
            request: {
              ...TARGET,
              userMessageId: 'held-message',
              text: 'And then this',
            },
            origin: 'desktop',
            enqueuedAtMs: Date.now(),
          },
        ],
      });

    const list = async (
      { resume }: ResumeApp,
      includeResumePreview = false,
    ): Promise<unknown[]> =>
      (
        await resume.handleListUsageLimitedIdleSessions({
          provider: 'codex',
          includeResumePreview,
        })
      ).flatMap(({ sessions }) => sessions);

    interface Queue {
      readonly service: InstanceType<typeof QueueModule.ResumeQueueService>;
      tick(): Promise<void>;
      entry(): ResumeQueueEntry | undefined;
    }
    const openQueue = (
      { resume, queue }: ResumeApp,
      saved: { snapshot: ResumeQueueSnapshot | null },
      onSave: (next: ResumeQueueSnapshot) => void = () => undefined,
    ): Queue => {
      resume.registerUsageLimitedChatsHandlers(() => null);
      const wired = wiring;
      if (!wired || !Checks) throw new Error('The resume queue was not wired');
      const checks = new Checks();
      let now = Date.now();
      const service = new queue.ResumeQueueService({
        load: (): Promise<ResumeQueueSnapshot | null> =>
          Promise.resolve(structuredClone(saved.snapshot)),
        save: (next): Promise<void> => {
          saved.snapshot = structuredClone(next);
          onSave(next);
          return Promise.resolve();
        },
        dispatch: async (entry): ReturnType<typeof wired.dispatch> => {
          const refusal = checks.refusal(entry.id);
          if (refusal !== undefined) throw new Error(refusal);
          return wired.dispatch(entry).catch((error: unknown): never => {
            if (error instanceof queue.ResumeQueueEntryRetryError)
              checks.retryLater(entry.id, error);
            throw error;
          });
        },
        reconcile: wired.reconcile,
        now: (): number => now,
        changed: (): void => undefined,
      });
      return {
        service,
        tick: async (): Promise<void> => {
          now += 60_000;
          await service.tick((entry) =>
            checks.ready(entry, () => wired.canDispatch([entry])),
          );
        },
        entry: (): ReturnType<Queue['entry']> =>
          checks.shown(service.snapshot()).entries[0],
      };
    };

    const queued = (
      { detectedAt }: UsageLimitedChatEntry,
      status: ResumeQueueEntry['status'],
    ): { snapshot: ResumeQueueSnapshot | null } => ({
      snapshot: {
        version: 1,
        revision: 1,
        paused: false,
        entries: [
          {
            id: 'resume-entry',
            target: { kind: 'chat', ...TARGET },
            title: RECORDED_TITLE,
            workspaceName: 'Resume project',
            providers: ['codex'],
            interruptionId: String(detectedAt),
            status,
            createdAt: Date.now() + 1_000,
          },
        ],
      },
    });

    const cannotRead = (): Promise<void> =>
      Promise.reject(new Error('The daemon cannot read this chat.'));

    const readSendChat = async (): Promise<void> => {
      const hostChat = await import('../services/main-hosted-host-chat');
      doubles.push(
        jest.spyOn(hostChat, 'readHostSendChat').mockResolvedValue({
          tab: { id: CHAT, providerType: 'codex' } as PersistedChatTab,
          options: { providerType: 'codex' },
        }),
      );
    };
    const click = (
      app: ResumeApp,
    ): ReturnType<typeof ResumeModule.handleResumeUsageLimitedChats> =>
      app.resume.handleResumeUsageLimitedChats(
        { targets: [TARGET] },
        () => null,
      );
    const SIGN_IN = {
      resumeReason: 'provider_sign_in',
      authenticationAttemptId: 'attempt-1',
    } as const;
    const signedIn = async (): Promise<void> => {
      const { codexLoginManager } = await import('../auth/codex-login');
      doubles.push(
        jest
          .spyOn(codexLoginManager, 'assertResumeAllowed')
          .mockResolvedValue(undefined),
      );
    };
    const notice = async ({ resume }: ResumeApp): Promise<unknown[]> =>
      (
        await resume.handleListUsageLimitedIdleChats({
          provider: 'codex',
          target: TARGET,
        })
      ).flatMap(({ chats }) => chats);
    const endedHolds = async (): Promise<jest.Mock> => {
      const pauses = await import('../lib/auth-pause-bridge');
      const release = jest.fn();
      doubles.push(
        jest.spyOn(pauses, 'getDesktopAuthPauseBridge').mockReturnValue({
          releaseAuthenticationPause: release,
          releaseAuthenticationPauseForStop: jest.fn(),
        }),
      );
      return release;
    };

    it('keeps a chat it cannot read in the list under its recorded title, and forgets nothing', () =>
      app.run(async (process) => {
        const recorded = limited();
        await process.registry.recordUsageLimitedChat(recorded);
        beforeRead = cannotRead;
        expect(await list(process, true)).toEqual([
          expect.objectContaining({ ...TARGET, chatTitle: RECORDED_TITLE }),
        ]);
        daemon.disconnect();
        expect(await list(process)).toHaveLength(1);
        expect(
          await process.registry.readUsageLimitedChats(true),
        ).toMatchObject([{ chatId: CHAT }]);

        usageLimitDaemon.reachable = false;
        try {
          await expect(list(process)).rejects.toBeInstanceOf(Error);
        } finally {
          usageLimitDaemon.reset();
        }
        expect(await list(process)).toHaveLength(1);
      }));

    const CUT_OFF =
      'The app stopped during this resume. Check the session before trying again.';

    it('drops an archived chat from the list, and skips its queued Resume', () =>
      app.run(async (process) => {
        const recorded = limited();
        await process.registry.recordUsageLimitedChat(recorded);
        const tab = await savedChat();
        const archivedAt = new Date().toISOString();
        await change(
          ...([
            { type: 'tab.removed', tabId: CHAT },
            {
              type: 'archive.upserted',
              entry: { tab, archivedAt, turnCount: 1 },
            },
          ] as Parameters<Repository['transact']>[1]),
        );
        const queue = openQueue(process, queued(recorded, 'resuming'));
        await queue.service.initialize();
        expect(queue.entry()).toMatchObject({ status: 'skipped' });

        expect(await list(process)).toEqual([]);
        for (let tries = 0; tries < 100; tries += 1) {
          if (!(await process.registry.readUsageLimitedChats(true)).length)
            break;
          await new Promise<void>((resolve) => setTimeout(resolve, 20));
        }
        expect(await process.registry.readUsageLimitedChats(true)).toEqual([]);
        expect(app.sentCount()).toBe(0);
      }));

    it.each<
      [string, Partial<PersistedChatTab['messages'][number]>, RegExp, RegExp]
    >([
      [
        'another agent',
        {
          userMessageSource: 'agent',
          agentSent: {
            kind: 'managed_delegate',
            delegationId: 'delegation-1',
            title: 'Helper',
          },
        },
        /automatic message/,
        /\byour\b/,
      ],
      [
        'the person',
        { userMessageSource: 'human' },
        /your (last message|original request)/,
        /automatic/,
      ],
      [
        'a sender the chat never saved',
        { userMessageSource: undefined },
        /your (last message|original request)/,
        /automatic/,
      ],
    ])(
      'says before a Resume whether the message to continue came from %s',
      (_sender, sender, says, neverSays) =>
        app.run(async (process) => {
          await process.registry.recordUsageLimitedChat(limited());
          const { messages } = await savedChat();
          const prompt = messages.find(({ id }) => id === PROMPT);
          if (!prompt) throw new Error('The prompt is not in the chat');
          await change({
            type: 'message.upserted',
            chatId: CHAT,
            message: { ...prompt, ...sender },
          });
          const groups =
            await process.resume.handleListUsageLimitedIdleSessions({
              provider: 'codex',
              includeResumePreview: true,
            });
          const shown = resumeEffectDisclosure(
            groups.flatMap(({ sessions }) =>
              sessions.map((session) => ({ session })),
            ),
          );
          expect(shown).toMatch(says);
          expect(shown).not.toMatch(neverSays);
        }),
    );

    it('leaves an old code review chat out of the list, and ends its Resume with the reason (CAN-3166)', () =>
      app.run(async (process) => {
        const review = {
          projectId: CODE_REVIEW_CHAT_PROJECT_ID,
          worktreeId: 'cr2-1review-1wt',
          chatId: 'review-chat',
        };
        const recorded = limited(review);
        await process.registry.recordUsageLimitedChat(recorded);
        await process.registry.recordUsageLimitedChat(limited());
        expect(await list(process)).toEqual([expect.objectContaining(TARGET)]);

        await expect(
          process.resume.handleResumeUsageLimitedChats(
            { targets: [review] },
            () => null,
          ),
        ).resolves.toMatchObject({
          resumedCount: 0,
          failedTargets: [review],
          explanation: RETIRED_CODE_REVIEW_CHAT_MESSAGE,
        });

        const { snapshot } = queued(recorded, 'waiting');
        const entry = snapshot?.entries[0];
        if (!snapshot || !entry) throw new Error('No queued Resume');
        const queue = openQueue(process, {
          snapshot: {
            ...snapshot,
            entries: [{ ...entry, target: { kind: 'chat', ...review } }],
          },
        });
        await queue.service.initialize();
        for (let ticks = 0; ticks < 2; ticks += 1) {
          await queue.tick();
          expect(queue.entry()).toMatchObject({
            status: 'failed',
            error: RETIRED_CODE_REVIEW_CHAT_MESSAGE,
          });
        }
        expect(app.sentCount()).toBe(0);
      }));

    it('skips a Resume whose worktree was removed', () =>
      app.run(async (process) => {
        const recorded = limited();
        await process.registry.recordUsageLimitedChat(recorded);
        const queue = openQueue(process, queued(recorded, 'waiting'));
        await queue.service.initialize();
        await writeWorktrees(app.dataRoot(), []);
        await queue.tick();
        expect(queue.entry()).toMatchObject({ status: 'skipped' });
        expect(queue.entry()?.error).toBeUndefined();
        expect(app.sentCount()).toBe(0);
      }));

    it('sees a Resume that started between the restart check and the start', () =>
      app.run(async (process) => {
        const recorded = limited();
        await process.registry.recordUsageLimitedChat(recorded);
        const queue = openQueue(process, queued(recorded, 'resuming'));
        await queue.service.initialize();
        expect(queue.entry()).toMatchObject({ status: 'waiting' });

        reads = [];
        let started = false;
        beforeRead = async (operation): Promise<void> => {
          if (started || operation !== 'core.chat.snapshot.get') return;
          started = true;
          await startTurn('resume-entry');
          await asResume('resume-entry');
        };
        await queue.tick();
        expect(started).toBe(true);
        expect(reads).toContain('core.chat.transcript.page');
        expect(await process.registry.readUsageLimitedChats(true)).toEqual([]);
        expect(queue.entry()).toMatchObject({ status: 'resumed' });
        expect(app.sentCount()).toBe(0);
        await daemon.finish('resume-entry');
      }));

    it.each([
      ['an agent took', true, { status: 'resumed' }, 0],
      ['no agent took', false, { status: 'failed', error: CUT_OFF }, 1],
    ] as const)(
      'waits while core-daemon cannot answer, keeps the queue running, and checks a cut-off Resume %s before it starts',
      (_which, taken, settled, kept) =>
        app.run(async (process) => {
          const recorded = limited();
          await process.registry.recordUsageLimitedChat(recorded);
          await sendResume('resume-entry', { taken });
          if (taken) await daemon.finish('resume-entry');
          const saved = queued(recorded, 'resuming');
          beforeRead = cannotRead;
          const away = openQueue(process, saved);
          await away.service.initialize();
          expect(away.entry()).toMatchObject({ status: 'waiting' });
          await away.tick();
          await away.tick();
          expect(away.entry()).toMatchObject({ status: 'waiting' });
          expect(away.service.snapshot().paused).toBe(false);

          beforeRead = undefined;
          const later = Date.now() + 120_000;
          const clock = jest.spyOn(Date, 'now').mockImplementation(() => later);
          try {
            const back = openQueue(process, saved);
            await back.tick();
            expect(back.entry()).toMatchObject(settled);
          } finally {
            clock.mockRestore();
          }
          expect(app.sentCount()).toBe(0);
          expect(
            await process.registry.readUsageLimitedChats(true),
          ).toHaveLength(kept);
        }),
    );

    it('finds a sign-in Resume that is already in the chat, and sends no other', () =>
      app.run(async (process) => {
        await process.registry.recordUsageLimitedChat(limited(SIGN_IN));
        const { codexLoginManager } = await import('../auth/codex-login');
        doubles.push(
          jest
            .spyOn(codexLoginManager, 'assertResumeAllowed')
            .mockResolvedValue(undefined),
        );
        const release = await endedHolds();
        await sendResume('sign-in-resume');
        await daemon.finish('sign-in-resume');
        const request = {
          authenticationAttemptId: 'attempt-1',
          targets: [{ kind: 'chat' as const, ...TARGET }],
        };
        beforeRead = cannotRead;
        expect(
          await process.resume.handleResumeUsageLimitedSessions(
            request,
            () => null,
            'sign-in-resume',
          ),
        ).toMatchObject({ resumedCount: 0, staleCount: 0 });
        expect(await process.registry.readUsageLimitedChats(true)).toHaveLength(
          1,
        );
        expect(release).not.toHaveBeenCalled();

        beforeRead = undefined;
        expect(
          await process.resume.handleResumeUsageLimitedSessions(
            request,
            () => null,
            'sign-in-resume',
          ),
        ).toEqual({ resumedCount: 0, staleCount: 1, failedTargets: [] });
        expect(release.mock.calls).toEqual([[TARGET, 'attempt-1']]);
        expect(await process.registry.readUsageLimitedChats(true)).toEqual([]);
        expect(app.sentCount()).toBe(0);
      }));

    it("CAN-9911 ends the sign-in's hold on the chat's queue when a restart finds that its Resume ran", () =>
      app.run(async (process) => {
        const recorded = limited(SIGN_IN);
        await process.registry.recordUsageLimitedChat(recorded);
        await sendResume('resume-entry');
        await change({
          type: 'message.upserted',
          chatId: CHAT,
          message: {
            id: 'resumed-output',
            role: 'assistant',
            timestamp: Date.now(),
            blocks: [{ type: 'text', text: 'Output resumed-output' }],
          },
        });
        await daemon.finish('resume-entry');
        const release = await endedHolds();
        const queue = openQueue(process, queued(recorded, 'resuming'));
        await queue.service.initialize();
        expect(queue.entry()).toMatchObject({ status: 'resumed' });
        expect(release.mock.calls).toEqual([[TARGET, 'attempt-1']]);
        expect(await process.registry.readUsageLimitedChats(true)).toEqual([]);
        expect(app.sentCount()).toBe(0);
      }));

    it('CAN-9911 keeps a cut-off Resume waiting while the interrupted sessions cannot be read, and settles it on the next try', () =>
      app.run(async (process) => {
        const recorded = limited();
        await process.registry.recordUsageLimitedChat(recorded);
        await sendResume('resume-entry');
        await change({
          type: 'message.upserted',
          chatId: CHAT,
          message: {
            id: 'resumed-output',
            role: 'assistant',
            timestamp: Date.now(),
            blocks: [{ type: 'text', text: 'Resumed.' }],
          },
        });
        await daemon.finish('resume-entry');
        const queue = openQueue(process, queued(recorded, 'resuming'));
        usageLimitDaemon.reachable = false;
        try {
          await queue.service.initialize();
        } finally {
          usageLimitDaemon.reset();
        }
        expect(queue.entry()).toMatchObject({ status: 'waiting' });
        const later = Date.now() + 120_000;
        const clock = jest.spyOn(Date, 'now').mockImplementation(() => later);
        try {
          await queue.tick();
        } finally {
          clock.mockRestore();
        }
        expect(queue.entry()).toMatchObject({ status: 'resumed' });
        expect(app.sentCount()).toBe(0);
      }));

    it('CAN-9911 says how to send the messages a cut-off sign-in Resume leaves waiting, and that step sends them', () =>
      app.run(async (process) => {
        const recorded = limited(SIGN_IN);
        await process.registry.recordUsageLimitedChat(recorded);
        const {
          pauseChatForAuthentication,
          releaseDaemonChatAuthenticationPause,
        } = await import('../canopy-runtime/daemon-chat-ingest-route');
        const toDaemon = {
          route: () => 'daemon' as const,
          servedScope: (): typeof SCOPE => SCOPE,
        };
        await pauseChatForAuthentication(TARGET, 'attempt-1', toDaemon);
        await daemon.send(SCOPE, CHAT, 'waiting');
        await change({
          type: 'message.upserted',
          chatId: CHAT,
          message: {
            id: 'resume-entry',
            role: 'user',
            timestamp: Date.now(),
            autoResume: {
              reason: 'usage_limit',
              resumesUserMessageId: PROMPT,
              resendsUserMessage: false,
            },
            blocks: [
              { type: 'text', text: USAGE_LIMIT_RESUME_CONTINUE_PROMPT },
            ],
          },
        });
        const release = await endedHolds();
        const queue = openQueue(process, queued(recorded, 'resuming'));
        await queue.service.initialize();
        expect(queue.entry()).toMatchObject({
          status: 'failed',
          error: `${CUT_OFF} If messages are waiting in it, press Start now there to send them.`,
        });
        expect(release).not.toHaveBeenCalled();
        expect(app.sentCount()).toBe(0);
        expect(daemon.running('waiting')).toBe(false);
        expect(await notice(process)).toMatchObject([
          { ...TARGET, resumeReason: 'provider_sign_in' },
        ]);

        await expect(
          releaseDaemonChatAuthenticationPause(TARGET, undefined, toDaemon),
        ).resolves.toBe('attempt-1');
        for (let tries = 0; tries < 500; tries += 1) {
          if (daemon.running('waiting')) break;
          await new Promise<void>((resolve) => setTimeout(resolve, 20));
        }
        expect(daemon.running('waiting')).toBe(true);
        await daemon.finish('waiting');
      }));

    it('CAN-9911 resumes a chat whose sign-in Resume was cut off, once, on the next press after a restart', () =>
      app.run(async (process) => {
        const recorded = limited(SIGN_IN);
        await process.registry.recordUsageLimitedChat(recorded);
        await signedIn();
        const release = await endedHolds();
        await readSendChat();
        const asked: ChatSendMessageRequest[] = [];
        app.answerSends(async (request) => {
          asked.push(request);
          const { userMessageId, text, autoResume } = request;
          await change({
            type: 'message.upserted',
            chatId: CHAT,
            message: {
              id: userMessageId,
              role: 'user',
              timestamp: Date.now(),
              userMessageSource: 'auto_resume',
              ...(autoResume && { autoResume }),
              blocks: [{ type: 'text', text }],
            },
          });
          throw new Error('The app quit.');
        });
        const saved = queued(recorded, 'waiting');
        await openQueue(process, saved).tick();
        expect(asked).toHaveLength(1);

        const press = async (queue: Queue): Promise<void> => {
          await queue.service.enqueue(
            await process.resume.resolveResumeQueueItems({
              targets: [{ kind: 'chat', ...TARGET }],
            }),
          );
        };
        const restart = async (cut: number): Promise<Queue> => {
          const entry = saved.snapshot?.entries[cut];
          if (!entry) throw new Error('No Resume to cut off');
          entry.status = 'resuming';
          const queue = openQueue(process, saved);
          await queue.service.initialize();
          expect(queue.service.snapshot().entries[cut]).toMatchObject({
            status: 'failed',
            error: expect.stringContaining(CUT_OFF) as unknown,
          });
          return queue;
        };
        const second = await restart(0);
        await press(second);
        await press(second);
        expect(second.service.snapshot().entries).toHaveLength(2);
        await second.tick();
        expect(asked).toHaveLength(2);
        expect(release).not.toHaveBeenCalled();
        expect(await process.registry.readUsageLimitedChats(true)).toHaveLength(
          1,
        );

        const third = await restart(1);
        app.answerSends((request) => {
          asked.push(request);
          return Promise.resolve();
        });
        await press(third);
        await third.tick();
        expect(third.service.snapshot().entries[2]).toMatchObject({
          status: 'resumed',
        });
        expect(release.mock.calls).toEqual([[TARGET, 'attempt-1']]);
        expect(await process.registry.readUsageLimitedChats(true)).toEqual([]);
        await press(third);
        await third.tick();
        expect(asked).toHaveLength(3);
        for (const { userMessageId, text } of asked)
          expect({ userMessageId, text }).toEqual({
            userMessageId: asked[0]?.userMessageId,
            text: `Prompt ${PROMPT}`,
          });
      }));

    it('offers no Resume in the chat while core-daemon runs its turn, and skips a queued one', () =>
      app.run(async (process) => {
        const recorded = limited();
        await process.registry.recordUsageLimitedChat(recorded);
        expect(await notice(process)).toHaveLength(1);
        await startTurn('user-2');
        expect(await notice(process)).toEqual([]);
        const queue = openQueue(process, queued(recorded, 'waiting'));
        await queue.tick();
        expect(queue.entry()).toMatchObject({ status: 'skipped' });
        expect(app.sentCount()).toBe(0);
        await daemon.finish('user-2');
        expect(await notice(process)).toHaveLength(1);
        beforeRead = cannotRead;
        expect(await notice(process)).toHaveLength(1);
      }));

    it.each(['queued message', 'held worker bind', 'unread launches'])(
      'rechecks a clicked Resume before sending with %s',
      (scenario) =>
        app.run(async (process) => {
          await process.registry.recordUsageLimitedChat(limited());
          const send = jest.fn().mockResolvedValue(undefined);
          await readSendChat();
          app.answerSends(send);
          let release = (): void => undefined;
          const held = new Promise<void>((resolve) => {
            release = resolve;
          });
          let bound = (): void => undefined;
          const binding = new Promise<void>((resolve) => {
            bound = resolve;
          });
          let launch: Promise<void> | undefined;
          try {
            let sawTail = false;
            beforeRead = async (operation): Promise<void> => {
              if (operation === 'core.chat.transcript.page') {
                sawTail = true;
                if (scenario === 'queued message') await holdMessage();
              }
              if (!sawTail) return;
              if (
                scenario === 'unread launches' &&
                operation === 'core.chat.queue.snapshot.get'
              )
                return cannotRead();
              if (
                scenario !== 'held worker bind' ||
                operation !== 'core.chat.snapshot.get'
              )
                return;
              beforeRead = undefined;
              beforeBind = (): Promise<void> => {
                bound();
                return held;
              };
              launch = daemon.send(SCOPE, CHAT, 'launching');
              await Promise.race([binding, launch]);
            };
            reads = [];
            expect(await click(process)).toMatchObject({
              resumedCount: 0,
              failedTargets: [TARGET],
              ...(scenario === 'queued message' && {
                explanation: MESSAGES_FIRST,
              }),
            });
            expect(send).not.toHaveBeenCalled();
            expect(
              await process.registry.readUsageLimitedChats(true),
            ).toHaveLength(1);
            expect(sawTail).toBe(true);
            if (scenario !== 'queued message')
              expect(reads).toContain('core.chat.queue.snapshot.get');
            if (scenario === 'held worker bind') {
              expect(launch).toBeDefined();
              expect(daemon.running('launching')).toBe(false);
              return;
            }
            beforeRead = undefined;
            await releaseMessages();
            expect(await click(process)).toMatchObject({ resumedCount: 1 });
            expect(send).toHaveBeenCalledTimes(1);
            expect(await process.registry.readUsageLimitedChats(true)).toEqual(
              [],
            );
          } finally {
            release();
            if (launch) {
              await launch;
              await daemon.finish('launching');
            }
          }
        }),
    );

    it('sends no next id behind a waiting message when the first one never ran and had saved its prompt, and keeps the limit', () =>
      app.run(async (process) => {
        const { replayNotSent } =
          await import('../canopy-runtime/daemon-chat-send-launch');
        await process.registry.recordUsageLimitedChat(limited());
        await readSendChat();
        const ids: (string | undefined)[] = [];
        let holds = true;
        app.answerSends(async ({ userMessageId = '' }) => {
          ids.push(userMessageId);
          if (userMessageId !== ids[0]) return;
          if (ids.length === 1)
            await change({
              type: 'message.upserted',
              chatId: CHAT,
              message: {
                id: userMessageId,
                role: 'user',
                timestamp: Date.now(),
                blocks: [{ type: 'text', text: 'Continue' }],
              },
            });
          if (holds) await holdMessage();
          throw replayNotSent('never_ran');
        });
        expect(await click(process)).toMatchObject({
          resumedCount: 0,
          failedTargets: [TARGET],
          explanation: MESSAGES_FIRST,
        });
        expect(ids).toHaveLength(1);
        expect(await process.registry.readUsageLimitedChats(true)).toHaveLength(
          1,
        );
        holds = false;
        await releaseMessages();
        expect(await click(process)).toMatchObject({ resumedCount: 1 });
        expect(ids).toHaveLength(3);
        expect(ids[1]).toBe(ids[0]);
        expect(ids[2]).not.toBe(ids[0]);
        expect(await process.registry.readUsageLimitedChats(true)).toEqual([]);
      }));

    it('keeps a queued Resume waiting when its record cannot be read during the start', () =>
      app.run(async (process) => {
        const recorded = limited();
        await process.registry.recordUsageLimitedChat(recorded);
        const queue = openQueue(
          process,
          queued(recorded, 'waiting'),
          ({ entries }) => {
            if (entries[0]?.status === 'resuming')
              usageLimitDaemon.reachable = false;
          },
        );
        await queue.tick();
        expect(queue.entry()).toMatchObject({
          status: 'waiting',
          error: NOT_READ,
        });
        usageLimitDaemon.reachable = true;
        expect(await process.registry.readUsageLimitedChats(true)).toHaveLength(
          1,
        );
        expect(app.sentCount()).toBe(0);
      }));
  });
}

function lazily(path: string, overrides: Record<string, unknown>): object {
  const actual = (): Record<string | symbol, unknown> =>
    jest.requireActual<Record<string | symbol, unknown>>(path);
  return new Proxy(overrides, {
    get: (target, property): unknown =>
      typeof property === 'string' && property in target
        ? target[property]
        : actual()[property],
    has: (target, property): boolean =>
      property in target || property in actual(),
  });
}

const writeWorktrees = (
  root: string,
  uuids: readonly string[],
): Promise<void> =>
  writeFile(
    join(root, 'workspaces', SCOPE.projectId, 'worktrees.json'),
    JSON.stringify({
      version: 2,
      worktrees: uuids.map((uuid) => ({
        uuid,
        storageKey: uuid,
        displayName: 'resume-worktree',
        branchName: 'resume-worktree',
        createdAt: '2026-12-11T00:00:00.000Z',
      })),
    }),
    'utf8',
  );

async function seedWorkspace(root: string): Promise<void> {
  const folder = join(root, 'workspaces');
  const workspace = { id: SCOPE.projectId, type: 'single-repo' };
  await mkdir(join(folder, SCOPE.projectId), { recursive: true });
  await writeFile(
    join(folder, 'index.json'),
    JSON.stringify({
      version: 1,
      workspaces: [
        {
          ...workspace,
          name: 'Resume project',
          color: 'blue',
          collapsed: false,
          order: 0,
        },
      ],
    }),
    'utf8',
  );
  await writeFile(
    join(folder, SCOPE.projectId, 'workspace.json'),
    JSON.stringify({ version: 1, ...workspace }),
    'utf8',
  );
  await writeWorktrees(root, [SCOPE.worktreeId]);
}
