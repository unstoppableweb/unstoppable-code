import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';
import type { DaemonBotsMonitorsProposalsModuleOptions } from '../../../../../core-daemon/src/bots-monitors-proposals';
import { botChatTurnAccess } from '../../bots/bot-chat-turn-access';
import * as primaryChat from '../../bots/primary-chat';
import * as workspaceContext from '../../lib/workspace-context-service';
import * as botTarget from '../../project-discovery/bots/target';
import * as chatsList from '../../project-discovery/chats-list';
import { DiscoveryError } from '../../project-discovery/errors';
import * as ownerPolicy from '../../project-discovery/owner-policy';
import * as runtimeState from '../../project-discovery/runtime-state';
import {
  CHAT,
  QUIET_MS,
  SCOPE,
  daemonForTests,
  eventually,
  message,
  pause,
  runtime,
  tab,
} from './daemon-chat-after-commit-suite';
import {
  ANSWER,
  ended,
  withDaemonTurns,
  type TurnHarness,
} from './daemon-chat-turn-ended-suite';

const BOT = { projectId: APP_ADVISOR_PROJECT_ID, worktreeId: 'entry-bot' };
const BOT_CHAT = 'chat-bot';
const SWITCH = 'labs-experiments/bots-effective.json';

interface OwnerRequest {
  readonly action: string;
  readonly message?: { readonly hiddenContextText: string };
  readonly sharesText?: true;
}

export interface BotHarness extends TurnHarness {
  readonly desktop: {
    connected: boolean;
    serves: boolean;
    access: 'allowed' | 'refused' | 'unknown';
    readonly checks: Array<'before the read' | 'to mark the chat'>;
    marking: Promise<void> | undefined;
    readonly delivered: string[];
  };
  readonly connect: () => void;
  readonly restartBots: () => Promise<void>;
  readonly monitor: () => Promise<void>;
  readonly launchForBot: (messageId: string) => Promise<void>;
  readonly results: () => Promise<string[]>;
  readonly ledger: () => Promise<Record<string, unknown>>;
}

export async function withBots(
  run: (harness: BotHarness) => Promise<void>,
): Promise<void> {
  await withDaemonTurns(async (harness) => {
    const { dataRoot, repository, commit, commitTo, daemon, host } = harness;
    await mkdir(join(dataRoot, 'labs-experiments'), { recursive: true });
    await writeFile(
      join(dataRoot, SWITCH),
      JSON.stringify({ version: 1, enabled: true }),
    );
    const desktop: BotHarness['desktop'] = {
      connected: true,
      serves: true,
      access: 'allowed',
      checks: [],
      marking: undefined,
      delivered: [],
    };
    const answer = async (request: OwnerRequest): Promise<unknown> => {
      switch (request.action) {
        case 'owner.bots.deliverWatcherMessage':
          desktop.delivered.push(request.message?.hiddenContextText ?? '');
          return { kind: 'bots.deliverWatcherMessage', outcome: 'submitted' };
        case 'owner.bots.readPrimary':
          return {
            kind: 'bots.readPrimary',
            primary: { ...BOT, chatId: BOT_CHAT },
          };
        case 'owner.bots.proposerProjects':
          return {
            kind: 'bots.proposerProjects',
            projects: [{ projectId: SCOPE.projectId, displayName: 'Project' }],
          };
        case 'owner.bots.chatTurn.check':
          desktop.checks.push(
            request.sharesText ? 'to mark the chat' : 'before the read',
          );
          if (request.sharesText) await desktop.marking;
          return { kind: 'bots.chatTurn.check', access: desktop.access };
        default:
          throw new Error(`Unexpected request: ${request.action}`);
      }
    };
    const changes = new Set<(subscribed: boolean) => void>();
    const owner = {
      broker: {
        raiseOwner: async ({
          request,
        }: {
          request: OwnerRequest;
        }): Promise<object> => ({
          result: { status: 'owner', value: await answer(request) },
        }),
        servesOwner: (action: string) =>
          desktop.serves || action !== 'owner.bots.chatTurn.check',
      },
      ownerSubscribed: () => desktop.connected,
      onOwnerChange: (listener: (subscribed: boolean) => void) => {
        changes.add(listener);
        return (): void => void changes.delete(listener);
      },
      onOwnerEpochEnd: () => (): void => undefined,
    } as unknown as NonNullable<
      DaemonBotsMonitorsProposalsModuleOptions['owner']
    >;
    const compose = (): ReturnType<
      typeof daemon.monitors.createDaemonBotsMonitorsProposalsModule
    > =>
      daemon.monitors.createDaemonBotsMonitorsProposalsModule({
        dataRoot,
        os: 'linux',
        botsBundle: daemon.bots.createDaemonBotsCore({ dataRoot, os: 'linux' }),
        brand: { displayName: 'Canopy', toolNamespace: 'canopy' },
        owner,
        chatHost: () => host,
        scheduleMonitorBatch: (flush): { cancel(): void } => {
          const timer = setTimeout(flush, 10);
          return { cancel: (): void => clearTimeout(timer) };
        },
        taskResultReadDelaysMs: [20, 40, 80],
        taskResultBusyRetryMs: 30,
      });
    let bots = compose();
    const stopBots = async (): Promise<void> => {
      const { signal } = new AbortController();
      for (const phase of [3, 4, 5, 6, 7] as const)
        for (const service of [...(bots.services ?? [])].reverse())
          await service.stop?.[phase]?.(signal);
    };
    await commitTo(BOT, tab(BOT_CHAT));
    try {
      await run({
        ...harness,
        desktop,
        connect: () => {
          desktop.connected = true;
          for (const listener of [...changes]) listener(true);
        },
        restartBots: async () => {
          await stopBots();
          bots = compose();
        },
        monitor: async () => {
          const handlers = bots.handlers.instructions as unknown as Record<
            string,
            (params: object, context: object) => Promise<unknown>
          >;
          await handlers['core.bots.monitors.start']?.(
            {
              botId: APP_ADVISOR_BOT_ID,
              projectId: SCOPE.projectId,
              taskId: SCOPE.worktreeId,
              title: 'Build feature',
              startedBy: 'bot',
            },
            {},
          );
        },
        launchForBot: async (messageId) => {
          await harness.launch(messageId);
          await commit(
            message(
              CHAT,
              messageId,
              'user',
              [{ type: 'text', text: `Prompt ${messageId}` }],
              {
                agentSent: {
                  sender: {
                    kind: 'bot',
                    botId: APP_ADVISOR_BOT_ID,
                    taskId: BOT.worktreeId,
                    chatId: BOT_CHAT,
                  },
                  chatTitle: 'Orchestrator',
                  projectLabel: '',
                },
                userMessageSource: 'agent',
              },
            ),
          );
        },
        results: async () =>
          (await repository.page(BOT, BOT_CHAT)).messages.flatMap(
            ({ id, blocks }) =>
              id.startsWith('bot-task-result-')
                ? blocks.map((block) =>
                    block.type === 'text' ? block.text : '',
                  )
                : [],
          ),
        ledger: async () =>
          JSON.parse(
            await readFile(
              join(dataRoot, 'bot-task-results.json'),
              'utf8',
            ).catch(() => '{}'),
          ) as Record<string, unknown>,
      });
    } finally {
      await stopBots();
    }
  });
}

const TARGET = { ...SCOPE, chatId: CHAT };

async function accessOf(
  facts: {
    readonly unavailable?: true;
    readonly gone?: true;
    readonly signedOut?: true;
    readonly tasks?: readonly string[];
    readonly chats?: readonly string[];
  },
  target: Parameters<typeof botChatTurnAccess>[0] = TARGET,
): Promise<string> {
  const project = {
    projectId: SCOPE.projectId,
    type: 'code',
    synthetic: false,
    readiness: facts.unavailable ? 'unavailable' : 'ready',
    owner: { kind: 'personal' },
    incarnation: 'one',
  } as unknown as ownerPolicy.AuthorizedProject;
  const required = jest.spyOn(ownerPolicy, 'requireAuthorizedProject');
  if (facts.gone)
    required.mockRejectedValue(
      new DiscoveryError('not_found', 'Project was not found.'),
    );
  else required.mockResolvedValue(project);
  const spies = [
    required,
    jest
      .spyOn(ownerPolicy, 'listAuthorizedProjects')
      .mockResolvedValue(facts.gone ? [] : [project]),
    jest
      .spyOn(chatsList, 'listDiscoverableTaskIds')
      .mockResolvedValue([...(facts.tasks ?? [SCOPE.worktreeId])]),
    jest.spyOn(runtimeState, 'readTaskChatTargets').mockResolvedValue({
      tabCount: 1,
      targets: (facts.chats ?? [CHAT]).map((chatId) => ({ chatId })),
    } as never),
    jest
      .spyOn(workspaceContext.getWorkspaceContextService(), 'accountId')
      .mockReturnValue(facts.signedOut ? null : 'account'),
  ];
  try {
    return await botChatTurnAccess(target);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

export function registerDaemonChatBotTurnEndsSuite(): void {
  describe('a Bot hears of the turns core-daemon runs', () => {
    it('tells the monitors of a task once of each end, and not while the turn runs', async () => {
      await withBots(async ({ launch, finish, stop, monitor, desktop }) => {
        await monitor();
        for (const [index, event] of [
          'turn_completed',
          'turn_failed',
          'turn_interrupted',
        ].entries()) {
          const messageId = event.replace('_', '-');
          await launch(messageId);
          await pause(QUIET_MS);
          expect(desktop.delivered).toHaveLength(index);
          if (event === 'turn_interrupted') await stop(messageId);
          else
            await finish(
              messageId,
              event === 'turn_failed' ? 'failed' : 'completed',
            );
          await eventually(() =>
            expect(desktop.delivered[index]).toContain(`"event": "${event}"`),
          );
        }
        await pause(QUIET_MS);
        expect(desktop.delivered).toHaveLength(3);
      });
    });

    it('sends nothing of a chat main says no Bot may read, and forgets it', async () => {
      await withBots(async (harness) => {
        const { launchForBot, finish, results, desktop, ledger } = harness;
        await harness.monitor();
        desktop.access = 'refused';
        await launchForBot('m-1');
        await finish('m-1', 'completed');
        await eventually(() =>
          expect(desktop.checks).toEqual(['before the read']),
        );
        await pause(QUIET_MS);
        expect(desktop.delivered).toEqual([]);
        expect(await results()).toEqual([]);
        const kept = await ledger();
        expect(kept.pending ?? []).toEqual([]);
        expect(kept).not.toHaveProperty('uncheckedEnds');
      });
    });

    it.each([
      ['no desktop is connected, across a stop of core-daemon', 'away'],
      ['the desktop is too old to know the question', 'old'],
      ['the desktop answers "not now"', 'unknown'],
      ["the Bots switch can't be read", 'unread'],
    ] as const)(
      'keeps an end while %s, sends it once afterwards, and keeps what a newer build stored beside it',
      async (_name, fault) => {
        await withBots(async (harness) => {
          const { launchForBot, finish, results, desktop, dataRoot } = harness;
          await harness.monitor();
          await writeFile(
            join(dataRoot, 'bot-task-results.json'),
            JSON.stringify({ version: 1, pending: [], later: { kept: true } }),
          );
          desktop.connected = fault !== 'away';
          desktop.serves = fault !== 'old';
          if (fault === 'unknown') desktop.access = 'unknown';
          const readable = await readFile(join(dataRoot, SWITCH), 'utf8');
          await launchForBot('m-1');
          if (fault === 'unread') await writeFile(join(dataRoot, SWITCH), '{');
          await finish('m-1', 'completed');
          await ended('m-1');
          await pause(QUIET_MS);
          if (fault === 'away') await harness.restartBots();
          expect(await results()).toEqual([]);
          expect(desktop.delivered).toEqual([]);
          await writeFile(join(dataRoot, SWITCH), readable);
          desktop.serves = true;
          desktop.access = 'allowed';
          harness.connect();
          await eventually(async () => {
            expect(desktop.delivered).toHaveLength(1);
            expect(await results()).toEqual([ANSWER]);
            expect(await harness.ledger()).toEqual({
              version: 1,
              pending: [],
              later: { kept: true },
            });
          });
        });
      },
    );

    it('checks a kept end again, and sends nothing once the Bot may no longer read the chat', async () => {
      await withBots(async (harness) => {
        const { launchForBot, finish, results, desktop } = harness;
        await harness.monitor();
        desktop.connected = false;
        await launchForBot('m-1');
        await finish('m-1', 'completed');
        await ended('m-1');
        await harness.restartBots();
        desktop.access = 'refused';
        harness.connect();
        await eventually(() => expect(desktop.checks).toHaveLength(1));
        await pause(QUIET_MS);
        expect(desktop.delivered).toEqual([]);
        expect(await results()).toEqual([]);
      });
    });

    it.each(['readSwitch', 'isMonitored'])(
      'asks only once when Bots restart during %s for a kept end',
      async (waitAt) => {
        const { botTurnEnds } = await daemonForTests();
        const follow = botTurnEnds.followBotChatTurnEnds;
        const waiting = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const old = jest
          .spyOn(botTurnEnds, 'followBotChatTurnEnds')
          .mockImplementationOnce((options) => {
            const hold = async <T>(step: string, value: T): Promise<T> => {
              if (step === waitAt && options.held.all().length > 0) {
                waiting.resolve();
                await release.promise;
              }
              return value;
            };
            return follow({
              ...options,
              readSwitch: async () =>
                hold('readSwitch', await options.readSwitch()),
              isMonitored: async (task) =>
                hold('isMonitored', await options.isMonitored(task)),
            });
          });
        try {
          await withBots(async (harness) => {
            const { desktop, finish, launch, launchForBot, results } = harness;
            await harness.monitor();
            desktop.connected = false;
            await (waitAt === 'readSwitch' ? launchForBot : launch)('m-1');
            await finish('m-1', 'completed');
            await waiting.promise;
            expect(desktop.checks).toEqual([]);
            await harness.restartBots();
            desktop.access = 'refused';
            harness.connect();
            await eventually(() =>
              expect(desktop.checks).toEqual(['before the read']),
            );
            release.resolve();
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(desktop.checks).toHaveLength(1);
            expect(desktop.delivered).toEqual([]);
            expect(await results()).toEqual([]);
          });
        } finally {
          release.resolve();
          old.mockRestore();
        }
      },
    );

    it("drops ends only a monitor waits for before the result of a Bot's own task, when too many wait", async () => {
      const { createHeldTurnEnds, MAX_HELD_TURN_ENDS } = (
        await daemonForTests()
      ).heldEnds;
      const dataRoot = await mkdtemp(join(tmpdir(), 'held-turn-ends-'));
      const open = (): ReturnType<typeof createHeldTurnEnds> =>
        createHeldTurnEnds({
          dataRoot,
          syncDirectory: () => Promise.resolve(),
          log: () => undefined,
        });
      const end = {
        scope: SCOPE,
        chatId: CHAT,
        outcome: 'completed' as const,
        endedAt: 1,
      };
      try {
        const held = open();
        await held.loaded;
        await Promise.all([
          held.add({ ...end, messageId: 'own' }),
          ...Array.from({ length: MAX_HELD_TURN_ENDS }, (_, index) =>
            held.add({ ...end, messageId: `${index}`, monitorOnly: true }),
          ),
        ]);
        await held.flush();
        const again = open();
        await again.loaded;
        const ids = again.all().map(({ messageId }) => messageId);
        expect(ids).toHaveLength(MAX_HELD_TURN_ENDS);
        expect(ids).toContain('own');
        expect(ids).not.toContain('0');
      } finally {
        await rm(dataRoot, { recursive: true, force: true });
      }
    });
  });

  describe('main says whether a Bot may hear of a turn', () => {
    it('allows a chat shown in a ready project only, and tells "no" from "not known yet"', async () => {
      for (const [facts, access] of [
        [{}, 'allowed'],
        [{ unavailable: true }, 'unknown'],
        [{ gone: true, signedOut: true }, 'unknown'],
        [{ gone: true }, 'refused'],
        [{ tasks: ['another-task'] }, 'refused'],
        [{ chats: ['another-chat'] }, 'refused'],
      ] as const)
        expect([facts, await accessOf(facts)]).toEqual([facts, access]);
      const entries = jest
        .spyOn(botTarget, 'readBotEntries')
        .mockResolvedValue([]);
      try {
        await expect(accessOf({}, { ...BOT, chatId: BOT_CHAT })).resolves.toBe(
          'refused',
        );
      } finally {
        entries.mockRestore();
      }
    });

    it("answers for a chat in a Bot's home from what core-daemon committed", async () => {
      const home = { ...BOT, worktreeId: BOT_PRIMARY_SCOPE_ID };
      const accessTo = (chatId: string): Promise<string> =>
        accessOf({}, { ...home, chatId });
      const mayUseBots = jest
        .spyOn(botTarget, 'requireBotAccess')
        .mockResolvedValue({} as never);
      const spies = [
        mayUseBots,
        jest
          .spyOn(primaryChat, 'isBotPrimaryScopeTask')
          .mockImplementation((_botId, taskId) => taskId === home.worktreeId),
        jest
          .spyOn(primaryChat, 'resolveBotPrimaryAddress')
          .mockImplementation((address) => ({ kind: 'concrete', address })),
      ];
      try {
        await withDaemonTurns(async ({ commitTo }) => {
          await expect(accessTo(BOT_CHAT)).resolves.toBe('unknown');
          await commitTo(home, tab(BOT_CHAT));
          await expect(accessTo(BOT_CHAT)).resolves.toBe('allowed');
          await expect(accessTo('chat-gone')).resolves.toBe('refused');
          mayUseBots.mockRejectedValue(
            new DiscoveryError('advisor_access_disabled', 'Bots may not.'),
          );
          await expect(accessTo(BOT_CHAT)).resolves.toBe('refused');
        });
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });
  });
}

export const botRuns = (
  { commitTo }: BotHarness,
  status: 'streaming' | 'completed',
): Promise<void> => commitTo(BOT, { ...runtime(status), chatId: BOT_CHAT });
