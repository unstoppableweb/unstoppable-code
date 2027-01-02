import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { offeredLaunchId } from '@canopy/protocol/canopy-core';
import { buildUserMessage } from '@canopy/core-runtime/node/chat/state/services/chat-user-prompt-record';
import * as bots from '../../bots/gate';
import * as offerWire from '../../canopy-runtime/daemon-chat-main-hosted-offer-wire';
import { desktopPeer } from '../../canopy-runtime/daemon-chat-main-hosted-peer';
import {
  closeMainHostedTurn,
  openMainHostedTurn,
  resetMainHostedTurnsForTests,
  runningMainHostedTurn,
  type MainHostedTurn,
} from '../../canopy-runtime/daemon-chat-provider-event-route';
import * as scopeRoute from '../../canopy-runtime/daemon-chat-scope-route';
import { buildLaunchIntent } from '../../canopy-runtime/daemon-chat-send-launch';
import { setDesktopCanopyRuntime } from '../../canopy-runtime/desktop-runtime-access';
import {
  WINDOW_CALLER,
  withHostSendHarness,
  type Harness,
} from '../../canopy-runtime/__tests__/daemon-host-send-payer-suite';
import { dispatchAgentResourceAction } from '../../canopy-tools/resource-actions';
import * as terminals from '../../integration/claude-terminal-session-service';
import * as projectOwner from '../../lib/project-owner';
import { buildTrustedAutoResume } from '../../lib/trusted-auto-resume';
import * as queues from '../../services/chat-queue-service';
import * as automations from '../service';
import { AUTOMATION_TURN_SCHEDULE_ERROR } from '../schedule-mutation-policy';

const PROJECT = 'ws-s29a-queue';
const WORKTREE = '00000000-0000-4000-8000-000000002901';
const CHAT = 'chat-host-send';
const TARGET = { projectId: PROJECT, worktreeId: WORKTREE, chatId: CHAT };
const NOW = Date.parse('2026-12-11T15:00:00.000Z');
const CASE_LIMIT_MS = 90_000;

const request = (
  userMessageId: string,
  extra: Partial<ChatSendMessageRequest> = {},
): ChatSendMessageRequest => ({
  ...TARGET,
  userMessageId,
  text: `Prompt ${userMessageId}`,
  providerType: 'codex',
  model: 'gpt-5.3-codex',
  approvalMode: 'ask',
  ...extra,
});

const typed = (userMessageId: string): ChatSendMessageRequest =>
  request(userMessageId, {
    initiationSource: 'user',
    deferredToolsAllowed: false,
  });

function hostTurnsInTheApp({
  leased,
  schemaRevisions,
  worktree,
}: Harness): void {
  jest.spyOn(offerWire, 'takesMainHostedOffers', 'get').mockReturnValue(true);
  jest.spyOn(desktopPeer, 'connect').mockResolvedValue({
    manifest: { schemaRevisions },
    instruction: leased,
  });
  jest.spyOn(desktopPeer, 'intent').mockImplementation((sent) =>
    buildLaunchIntent(
      sent,
      { workspaceId: PROJECT, worktreeId: WORKTREE },
      {
        findWorkerRoot: () => Promise.resolve({ id: 'root-a' }),
        resolveCwd: () => worktree,
        approvalRevision: () => 0,
      },
    ),
  );
}

async function personsTurnInTheApp(
  { save }: Harness,
  person: string,
): Promise<MainHostedTurn> {
  const messages = [buildUserMessage(typed(person), NOW)];
  await save(messages);
  const { text, autoResume } = buildTrustedAutoResume(
    { messages, providerType: 'codex' },
    'usage_limit',
    NOW + 60_000,
    person,
  );
  const userMessageId = `${person}-resumed`;
  const turn = openMainHostedTurn({ ...TARGET, userMessageId }, desktopPeer);
  await turn.open(
    request(userMessageId, {
      text,
      autoResume,
      resumesInterruptedTurn: true,
      initiationSource: 'automation',
    }),
    false,
    'usage-resume',
  );
  await turn.claim();
  turn.notePromptSent();
  return turn;
}

const leaves = {
  afterSend: (): void => {
    throw new Error('Only the save matters here.');
  },
};

const pause = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 20));

async function startOffered(
  offer: offerWire.MainHostedOffer,
): Promise<MainHostedTurn> {
  while (runningMainHostedTurn(TARGET, { includePending: true })) await pause();
  const { messageId: userMessageId, intent, receipt, sender } = offer;
  const asked = request(userMessageId, {
    text: offer.text,
    approvalMode: offer.approvalMode,
    initiationSource: sender?.kind === 'automation' ? 'automation' : 'user',
    planMode: false,
  });
  const turn = openMainHostedTurn({ ...TARGET, userMessageId }, desktopPeer, {
    receipt,
    row: { entryId: offer.queueEntryId },
    launchRequestId: offeredLaunchId(
      offer.queueEntryId,
      offer.receipt.admissionGeneration,
    ),
    intent,
    request: asked,
    runsInPlanMode: () => Promise.resolve(false),
  });
  await turn.open(asked);
  await turn.claim();
  turn.notePromptSent();
  return turn;
}

type RaiseToApp = NonNullable<
  NonNullable<Parameters<typeof withHostSendHarness>[1]>['raiseToApp']
>;

interface AppHarness extends Harness {
  readonly offeredTurn: (
    userMessageId: string,
    from: 'automation' | 'typed',
  ) => Promise<MainHostedTurn>;
}

function appThatTakesOffers(): {
  readonly raiseToApp: RaiseToApp;
  readonly offeredTurn: (
    harness: Harness,
    ...asked: Parameters<AppHarness['offeredTurn']>
  ) => Promise<MainHostedTurn>;
} {
  const taken: {
    readonly offer: offerWire.MainHostedOffer;
    readonly turn: Promise<MainHostedTurn>;
  }[] = [];
  return {
    raiseToApp: async (asked) => {
      if (asked.kind !== offerWire.MAIN_HOSTED_OFFER)
        throw new Error('Only offers reach the app here.');
      const turn = startOffered(asked);
      taken.push({ offer: asked, turn });
      await turn;
      return { status: asked.kind, offerId: asked.offerId };
    },
    offeredTurn: async ({ repository }, userMessageId, from) => {
      for (let tries = 0; taken.length === 0 && tries < 1_000; tries += 1)
        await pause();
      const [first] = taken;
      if (!first) {
        const { runtimeByChatId } = await repository.getState(
          { projectId: PROJECT, worktreeId: WORKTREE },
          { chatIds: [CHAT] },
        );
        throw new Error(
          `Core-daemon offered no message: ${JSON.stringify(runtimeByChatId[CHAT])}`,
        );
      }
      expect(first.offer).toMatchObject({
        chatId: CHAT,
        messageId: userMessageId,
        sender: { from: 'local', kind: from },
      });
      return first.turn;
    },
  };
}

async function behindPersonsTurn(
  harness: Harness,
  send: () => Promise<unknown>,
): Promise<void> {
  const first = await personsTurnInTheApp(harness, 'm-first');
  await expect(send()).rejects.toThrow('Only the save matters here.');
  await closeMainHostedTurn(first, 'completed');
  await first.cleanedUp;
}

export async function automationWaited(
  harness: AppHarness,
  userMessageId: string,
): Promise<MainHostedTurn> {
  await behindPersonsTurn(harness, () =>
    harness.automation(
      request(userMessageId, { initiationSource: 'automation' }),
      { ...leaves, savedApprovalMode: 'ask' },
    ),
  );
  return harness.offeredTurn(userMessageId, 'automation');
}

export async function personWaited(
  harness: AppHarness,
  userMessageId: string,
): Promise<MainHostedTurn> {
  await behindPersonsTurn(harness, () =>
    harness.route(
      { ...typed(userMessageId), sendWhileRunning: 'queue' },
      { ...leaves, caller: WINDOW_CALLER },
    ),
  );
  return harness.offeredTurn(userMessageId, 'typed');
}

async function changesSchedules(
  { call }: Harness,
  turn: MainHostedTurn,
): Promise<boolean> {
  const query = (name: string, params: unknown): Promise<unknown> =>
    call(name, params, true);
  const { runningTurns } = (await query('core.chat.queue.snapshot.get', {
    scope: { workspaceId: PROJECT, worktreeId: WORKTREE },
    runningTurnsOnly: true,
  })) as {
    readonly runningTurns?: readonly { readonly userMessageId: string }[];
  };
  expect(runningTurns?.map(({ userMessageId }) => userMessageId)).toEqual([
    turn.wakeRunId ?? turn.target.userMessageId,
  ]);
  setDesktopCanopyRuntime({ query } as never);
  jest.spyOn(bots, 'isBotsExperimentEnabled').mockReturnValue(true);
  jest.spyOn(queues, 'isMainChatQueueAdmitted').mockReturnValue(false);
  jest.spyOn(scopeRoute, 'daemonServesChatScope').mockReturnValue(true);
  jest
    .spyOn(terminals, 'getClaudeTerminalSessionService')
    .mockReturnValue({ runningAutomationTurn: () => false } as never);
  jest
    .spyOn(projectOwner, 'resolveProjectSavedOwner')
    .mockResolvedValue({ kind: 'none' });
  const remove = jest.fn(() =>
    Promise.resolve({ ok: false, error: 'Activity not found.' }),
  );
  jest.spyOn(automations, 'getAutomationsService').mockReturnValue({
    list: () => Promise.resolve({ activities: [], recentRuns: [] }),
    delete: remove,
  } as never);
  const response = await dispatchAgentResourceAction(
    { type: 'automation.delete', id: 'schedule-1' },
    { ...TARGET, cwd: '/tree', getWindow: () => null },
  );
  const refused =
    !response.ok &&
    response.error?.message === AUTOMATION_TURN_SCHEDULE_ERROR.message;
  expect(remove).toHaveBeenCalledTimes(refused ? 0 : 1);
  return !refused;
}

export const inHarness = (
  run: (harness: AppHarness) => Promise<void>,
): Promise<void> => {
  const { raiseToApp, offeredTurn } = appThatTakesOffers();
  return withHostSendHarness(
    async (harness) => {
      hostTurnsInTheApp(harness);
      await run({
        ...harness,
        offeredTurn: (...asked) => offeredTurn(harness, ...asked),
      });
    },
    { mainHosted: true, raiseToApp },
  );
};

export function registerWakeScheduleRuleSuite(): void {
  describe('CAN-9910: who may change a schedule in a turn, with the Bots experiment on', () => {
    afterEach(() => {
      jest.restoreAllMocks();
      setDesktopCanopyRuntime(null);
      resetMainHostedTurnsForTests();
    });

    it(
      'refuses a schedule change in the turn of a scheduled message that waited in a busy chat',
      () =>
        inHarness(async (harness) => {
          const turn = await automationWaited(harness, 'm-waited-0');
          expect(await changesSchedules(harness, turn)).toBe(false);
        }),
      CASE_LIMIT_MS,
    );
  });
}
