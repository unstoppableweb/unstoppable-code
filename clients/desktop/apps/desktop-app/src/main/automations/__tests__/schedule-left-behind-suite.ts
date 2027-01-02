import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import type {
  ScheduledActivity,
  ScheduledActivityRun,
} from '@canopy/desktop-shared/types';
import { PICKED_ROUTE } from '../../canopy-runtime/chat-send-route-facts';
import type * as commands from '../../canopy-runtime/core-chat-command-adapter';
import {
  boundTurn,
  withHostSendHarness,
  type Harness,
} from '../../canopy-runtime/__tests__/daemon-host-send-payer-suite';
import * as store from '../../lib/daemon-automation-store-route';
import * as settings from '../../lib/stored-send-settings';
import {
  UNRUN_MESSAGE,
  unrunMessageRefusal,
} from '../../lib/unrun-message-refusal';
import type * as chats from '../../services/chat-service';
import type { AutomationsService } from '../service';

type AppSend = jest.SpiedFunction<typeof chats.sendWorktreeChatMessage>;

export interface ScheduleLeftBehindTools {
  readonly target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly openChat: string;
    readonly runId: string;
  };
  readonly routeTo: (picked: 'main' | 'daemon') => { readonly main: AppSend };
  readonly throughDaemon: (harness: Harness) => void;
  readonly newWorktreeHolds: (chatId?: string) => void;
  readonly closeOpenChat: (harness: Harness) => Promise<void>;
  readonly removeWorktree: (harness: Harness) => Promise<unknown>;
  readonly chatIds: (harness: Harness) => Promise<readonly string[]>;
  readonly scheduleService: () => {
    readonly service: AutomationsService;
    readonly activityOf: (existingWorktreeId?: string) => ScheduledActivity;
    readonly disposed: jest.Mock;
    readonly create: jest.SpiedFunction<
      typeof commands.dispatchTrustedChatCommand
    >;
  };
}

interface Setup {
  readonly stops: 'before its chat is made' | 'after its chat is made';
  readonly where: 'new worktree' | 'existing worktree' | 'open new worktree';
  readonly answer: (main: AppSend, harness: Harness) => void;
}

interface Left {
  readonly run: ScheduledActivityRun | null;
  readonly newChats: readonly string[];
  readonly hasOpenChat: boolean;
  readonly worktreeRemoved: boolean;
  readonly turns: number;
}

const NO_PAYER = 'Connect an account to run this model.';
const LOST = new CanopyOutcomeUnknownError();
const refuses =
  (error: () => Error): Setup['answer'] =>
  (main) => {
    main.mockImplementation(() => Promise.reject(error()));
  };

export function registerScheduleLeftBehindCases({
  target,
  routeTo,
  throughDaemon,
  newWorktreeHolds,
  closeOpenChat,
  removeWorktree,
  chatIds,
  scheduleService,
}: ScheduleLeftBehindTools): void {
  const { projectId, worktreeId, openChat, runId } = target;

  const runAndLook = async ({ stops, where, answer }: Setup): Promise<Left> => {
    const seen: Left[] = [];
    await withHostSendHarness(async (harness) => {
      const { main } = routeTo(
        stops === 'before its chat is made' ? 'main' : 'daemon',
      );
      const { service, activityOf, disposed, create } = scheduleService();
      create.mockRestore();
      throughDaemon(harness);
      newWorktreeHolds(where === 'open new worktree' ? openChat : undefined);
      if (where === 'new worktree') await closeOpenChat(harness);
      if (stops === 'after its chat is made')
        jest
          .spyOn(settings, 'withStoredSendSettings')
          .mockImplementationOnce((send) =>
            Promise.resolve({ ...send, [PICKED_ROUTE]: 'daemon' }),
          )
          .mockImplementation((send) =>
            Promise.resolve({ ...send, [PICKED_ROUTE]: 'main' }),
          );
      let worktreeRemoved = false;
      disposed.mockImplementation(async () => {
        worktreeRemoved = await removeWorktree(harness).then(
          () => true,
          () => false,
        );
      });
      answer(main, harness);
      const activity = activityOf(
        where === 'existing worktree' ? worktreeId : undefined,
      );
      Object.assign(service, {
        ensureFile: () =>
          Promise.resolve({
            activities: [activity],
            recentRuns: [
              {
                id: runId,
                activityId: activity.id,
                status: 'running',
                startedAt: '2026-12-26T09:00:00.000Z',
              },
            ],
          }),
        authorizeBackgroundRun: () => Promise.resolve(),
      });
      jest
        .spyOn(store, 'settleAutomationRun')
        .mockImplementation(({ run }) =>
          Promise.resolve({ run, settled: false, revision: null } as never),
        );
      const run = await service['finishRun'](activity.id, runId, 0, false);
      const ids = await chatIds(harness);
      seen.push({
        run,
        newChats: ids.filter((id) => id !== openChat),
        hasOpenChat: ids.includes(openChat),
        worktreeRemoved,
        turns: harness.binds.length,
      });
    });
    const [left] = seen;
    if (!left) throw new Error('Expected the run to end.');
    return left;
  };

  it.each<[string, Setup, string]>([
    [
      'its new chat and new worktree, when the app cannot send after the chat is made',
      {
        stops: 'after its chat is made',
        where: 'new worktree',
        answer: refuses(unrunMessageRefusal),
      },
      UNRUN_MESSAGE,
    ],
    [
      'its new chat but not a worktree that was there before',
      {
        stops: 'after its chat is made',
        where: 'existing worktree',
        answer: refuses(unrunMessageRefusal),
      },
      UNRUN_MESSAGE,
    ],
    [
      'its new worktree, when the app cannot send before a chat is made',
      {
        stops: 'before its chat is made',
        where: 'new worktree',
        answer: refuses(unrunMessageRefusal),
      },
      UNRUN_MESSAGE,
    ],
    [
      'its new worktree, when nobody can pay for the message',
      {
        stops: 'before its chat is made',
        where: 'new worktree',
        answer: refuses(() => new Error(NO_PAYER)),
      },
      NO_PAYER,
    ],
  ])(
    'a schedule that sent nothing says why and takes away %s',
    async (_name, setup, reason) => {
      const left = await runAndLook(setup);
      expect(left.run).toMatchObject({ status: 'failure', error: reason });
      expect(left).toMatchObject({
        newChats: [],
        hasOpenChat: setup.where === 'existing worktree',
        worktreeRemoved: setup.where === 'new worktree',
        turns: 0,
      });
    },
    30_000,
  );

  it.each<[string, Setup, string, number]>([
    [
      'the reply to its message was lost',
      {
        stops: 'after its chat is made',
        where: 'new worktree',
        answer: refuses(() => LOST),
      },
      LOST.message,
      0,
    ],
    [
      'its message may have reached a terminal',
      {
        stops: 'after its chat is made',
        where: 'new worktree',
        answer: (main): void => {
          main.mockImplementation((_message, options) => {
            options?.getWindow?.();
            return Promise.reject(new Error('The window closed.'));
          });
        },
      },
      'The window closed.',
      0,
    ],
    [
      'its new chat already has a message',
      {
        stops: 'after its chat is made',
        where: 'new worktree',
        answer: (main, harness): void => {
          main.mockImplementation(async () => {
            const [chatId = ''] = await chatIds(harness);
            await harness.automation(
              {
                projectId,
                worktreeId,
                chatId,
                userMessageId: 'message-already-there',
                text: 'Keep this',
                providerType: 'codex',
                model: 'gpt-6-luna',
                deferredToolsAllowed: false,
                initiationSource: 'automation',
                approvalMode: 'ask',
                botModeOrigins: [],
              },
              { savedApprovalMode: 'ask' },
            );
            await boundTurn(harness.binds, 'message-already-there');
            throw unrunMessageRefusal();
          });
        },
      },
      UNRUN_MESSAGE,
      1,
    ],
    [
      'a window has the new worktree open',
      {
        stops: 'after its chat is made',
        where: 'open new worktree',
        answer: refuses(unrunMessageRefusal),
      },
      UNRUN_MESSAGE,
      0,
    ],
  ])(
    'a failed schedule keeps its new chat and new worktree when %s',
    async (_name, setup, reason, turns) => {
      const left = await runAndLook(setup);
      expect(left.run).toMatchObject({ status: 'failure', error: reason });
      expect(left.newChats).toHaveLength(1);
      expect(left).toMatchObject({ worktreeRemoved: false, turns });
    },
    30_000,
  );

  it("the app's own send refuses a schedule's new chat, and the run leaves nothing behind", async () => {
    const left = await runAndLook({
      stops: 'after its chat is made',
      where: 'new worktree',
      answer: (main): void => {
        main.mockRestore();
        jest
          .spyOn(settings, 'storedRouteFacts')
          .mockImplementation((send) =>
            Promise.resolve({ ...send, [PICKED_ROUTE]: 'main' }),
          );
      },
    });
    expect(left.run).toMatchObject({ status: 'failure', error: UNRUN_MESSAGE });
    expect(left).toMatchObject({
      newChats: [],
      worktreeRemoved: true,
      turns: 0,
    });
  });
}
