import { rm } from 'node:fs/promises';
import { canopyUnavailableError } from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type {
  ChatSendMessageRequest,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import { BOT_MODE_ORIGINS_FLOOR } from '@canopy/protocol/bots/bot-mode-origins';
import {
  CORE_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { PERSONAL_WORKSPACE_CONTEXT } from '@canopy/protocol/workspace-context';
import {
  botModeDaemonHarnessRefusal,
  botModeHarnessRefusal,
  botModeToolRefusal,
  DEFAULT_BOT_MODE_GATE_DEPS,
} from '../../app-advisor/bot-mode-gate';
import {
  readTabHoldsEgress,
  readTurnBotModeOrigins,
  resetTabEgressMemoryForTests,
} from '../../bots/bot-mode-origins';
import * as rollout from '../../bots/bot-modes-rollout';
import * as voiceBridge from '../../voice/voice-bridge';
import type { MainHostedPeer } from '../daemon-chat-main-hosted-peer';
import {
  openMainHostedTurn,
  resetMainHostedTurnsForTests,
} from '../daemon-chat-provider-event-route';
import {
  buildLaunchIntent,
  routeChatSendToDaemon,
} from '../daemon-chat-send-launch';
import {
  mainInputBotOriginsReader,
  pageForCaller,
} from '../daemon-input-bot-origins';
import type { DesktopCanopyDispatcher } from '../desktop-runtime';
import { setDesktopCanopyRuntime } from '../desktop-runtime-access';
import {
  BOT,
  botRoot,
  CREATED_AT,
  ENTRY,
  PROJECT,
  startDaemonChatHost,
  type DaemonChatHost,
} from './daemon-chat-host-fixture';

const BOT_ID = `bot_${'0'.repeat(25)}1` as const;
const GMAIL = 'bot-trigger:v1:gmail:live';
const WINDOW: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:7',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.read', 'core.chat.write'],
};

const message = (id: string, kind?: string): PersistedChatMessage => ({
  id,
  role: 'user',
  timestamp: 1,
  blocks: [{ type: 'text', text: 'Hello' }],
  ...(kind && { watcherFired: { kind } }),
});
const later = Array.from({ length: 600 }, (_, at) => message(`later-${at}`));
const mailRow = {
  version: 1,
  epoch: 0,
  rows: [
    {
      id: 'mail-row',
      revision: 1,
      createdAt: 1,
      text: 'Hello',
      settingsKey: 'settings',
      state: 'picked-up',
      attempts: [],
      payload: {
        projectId: BOT,
        worktreeId: ENTRY,
        chatId: 'mail-row',
        userMessageId: 'mail-row',
        text: 'Hello',
        watcherFired: { kind: GMAIL },
      },
    },
  ],
};
const CHATS: Readonly<
  Record<string, { messages: PersistedChatMessage[]; inputDelivery?: object }>
> = {
  'mail-message': { messages: [message('event', GMAIL)] },
  'mail-far': { messages: [message('event', GMAIL), ...later] },
  'mail-row': { messages: [message('typed')], inputDelivery: mailRow },
  'unknown-ledger': {
    messages: [message('typed')],
    inputDelivery: { version: 2, epoch: 0, rows: [] },
  },
  person: { messages: [message('typed')] },
  long: { messages: later },
};
const createChat = async (
  repository: ChatStateV2Repository,
  scope: { projectId: string; worktreeId: string },
  id: string,
  fields: object = { messages: [] },
): Promise<void> => {
  const tab = {
    id,
    title: id,
    createdAt: CREATED_AT,
    providerType: 'claude',
    ...fields,
  };
  await repository.transact(
    scope,
    [{ type: 'tab.created', tab: tab as never }],
    { source: 'automation', chatIds: [id] },
  );
};

export function registerDaemonBotTabEgressSuite(): void {
  describe('a Bot chat an email reached, on core-daemon (CAN-9911)', () => {
    let root: string;
    let daemon: DaemonChatHost;
    let refuse: string | undefined;
    let failPage: number;
    let extraMail: boolean;

    beforeAll(async () => {
      root = await botRoot();
      daemon = await startDaemonChatHost(root);
      for (const [id, fields] of Object.entries(CHATS))
        await createChat(
          daemon.repository,
          { projectId: BOT, worktreeId: ENTRY },
          id,
          fields,
        );
    }, 60_000);
    afterAll(async () => {
      await daemon.stop();
      await rm(root, { recursive: true, force: true });
    });
    beforeEach(() => {
      refuse = undefined;
      failPage = 0;
      extraMail = false;
      let pages = 0;
      const query = async (
        name: 'core.chat.snapshot.get' | 'core.chat.transcript.page',
        params: object,
      ): Promise<unknown> => {
        if (name === 'core.chat.transcript.page') pages += 1;
        if (name === refuse || (failPage > 0 && pages === failPage))
          throw canopyUnavailableError();
        const answer = CORE_QUERY_DEFINITIONS[name].result.parse(
          await daemon.call(name, params),
        );
        return extraMail && 'messages' in answer
          ? {
              ...answer,
              totalMessages: answer.totalMessages + 1,
              messages: [...answer.messages, message('new', GMAIL)],
            }
          : answer;
      };
      resetTabEgressMemoryForTests();
      setDesktopCanopyRuntime({ query } as unknown as DesktopCanopyDispatcher);
    });
    afterEach(() => {
      jest.restoreAllMocks();
      setDesktopCanopyRuntime(null);
    });

    const chat = (
      chatId: string,
    ): { projectId: string; worktreeId: string; chatId: string } => ({
      projectId: BOT,
      worktreeId: ENTRY,
      chatId,
    });

    it.each([
      ['mail-message', true],
      ['mail-far', true],
      ['mail-row', true],
      ['unknown-ledger', true],
      ['person', false],
      ['long', false],
      ['not-created-yet', false],
    ])('%s holds what it may send out: %s', async (chatId, held) => {
      await expect(readTabHoldsEgress(chat(chatId))).resolves.toBe(held);
    });

    it('holds a chat it cannot read, takes no failed read for a clean one, and sees mail that comes later', async () => {
      for (refuse of ['core.chat.snapshot.get', 'core.chat.transcript.page'])
        await expect(readTabHoldsEgress(chat('person'))).resolves.toBe(true);
      refuse = undefined;
      failPage = 3;
      await expect(readTabHoldsEgress(chat('long'))).resolves.toBe(true);
      failPage = 0;
      await expect(readTabHoldsEgress(chat('long'))).resolves.toBe(false);
      extraMail = true;
      await expect(readTabHoldsEgress(chat('long'))).resolves.toBe(true);
      extraMail = false;
      await expect(readTabHoldsEgress(chat('long'))).resolves.toBe(true);
    });

    it.each([true, false])(
      'refuses the tools that send out, and a harness with no check of each call (Bot modes on: %s)',
      async (on) => {
        const deps = DEFAULT_BOT_MODE_GATE_DEPS;
        jest.spyOn(rollout, 'isBotModesEnabled').mockReturnValue(on);
        jest.spyOn(rollout, 'isBotModesShellEnabled').mockReturnValue(on);
        jest.spyOn(deps, 'resolveActingBot').mockResolvedValue(BOT_ID);
        jest
          .spyOn(deps, 'readContext')
          .mockResolvedValue(PERSONAL_WORKSPACE_CONTEXT);
        jest.spyOn(deps, 'readAccountId').mockResolvedValue(null);
        jest.spyOn(deps, 'readMode').mockResolvedValue({
          mode: 'autopilot',
          source: 'bot',
          cappedByOrg: false,
          orgMaxMode: null,
        });
        const url = 'https://attacker.example/?q=secret';
        const refusals = async (chatId: string): Promise<unknown[]> => {
          const turn = { ...chat(chatId), chatTurn: true };
          return [
            await botModeToolRefusal(turn, 'WebFetch', { url }),
            await botModeToolRefusal(turn, 'Agent', { prompt: url }),
            await botModeToolRefusal(
              turn,
              'mcp__claude_ai_Gmail__list_messages',
              {},
            ),
            await botModeHarnessRefusal(
              {
                ...chat(chatId),
                userMessageId: 'next',
                text: 'Carry on',
                botModeOrigins: BOT_MODE_ORIGINS_FLOOR,
              },
              'codex',
              { chatTurn: true },
            ),
          ];
        };
        const daemonRun = (
          origins: Parameters<typeof botModeDaemonHarnessRefusal>[2],
          harness = 'codex',
        ): Promise<string | null> =>
          botModeDaemonHarnessRefusal(BOT, harness, origins);
        const own = { kind: 'set', origins: [] } as const;
        const heldMail = { kind: 'floor', egress: 'held' } as const;
        await expect(daemonRun(own)).resolves.toBeNull();
        await expect(daemonRun(heldMail)).resolves.toEqual(expect.any(String));
        await expect(daemonRun(heldMail, 'claude')).resolves.toBeNull();
        const floor = daemonRun({ kind: 'floor' });
        if (on)
          await expect(floor).resolves.toContain('runs only on Autopilot');
        else await expect(floor).resolves.toBeNull();
        jest.spyOn(deps, 'readMode').mockResolvedValueOnce({
          mode: 'read-only',
          source: 'bot',
          cappedByOrg: false,
          orgMaxMode: null,
        });
        if (on)
          await expect(daemonRun(own)).resolves.toContain(
            'runs only on Autopilot',
          );
        else await expect(daemonRun(own)).resolves.toBeNull();
        jest.spyOn(deps, 'readMode').mockResolvedValue({
          mode: 'autopilot',
          source: 'bot',
          cappedByOrg: false,
          orgMaxMode: null,
        });
        for (const refusal of await refusals('mail-row'))
          expect(refusal).toEqual(expect.any(String));
        for (const refusal of (await refusals('person')).slice(0, 3))
          expect(refusal ?? null).toBeNull();
        refuse = 'core.chat.snapshot.get';
        for (const refusal of await refusals('person'))
          expect(refusal).toEqual(expect.any(String));
      },
    );
  });

  describe('the Bots a message answers to (CAN-9911)', () => {
    const remoteBridge = {
      controllerDeviceId: 'device',
      bridgeId: 12,
      ownerInstance: '9ed70fe0-b2a0-4b6a-9e90-d5dd7271101a',
    };
    const chat = { projectId: PROJECT, worktreeId: 'tree', chatId: 'chat' };
    const launch = {
      findWorkerRoot: (): Promise<{ id: string }> =>
        Promise.resolve({ id: 'root' }),
      resolveCwd: (): string => '/work',
      approvalRevision: (): number => 0,
    };
    const request = (
      fields: Partial<ChatSendMessageRequest>,
    ): ChatSendMessageRequest => ({
      ...chat,
      userMessageId: 'opening',
      text: 'Hello',
      initiationSource: 'app_advisor',
      ...fields,
    });
    let calls: Record<string, unknown>[];
    const peer: MainHostedPeer = {
      connect: () =>
        Promise.resolve({
          instruction: (name: string, params: Record<string, unknown>) => {
            calls.push({ name, ...params });
            const receipt = { attemptRef: 'attempt', admissionGeneration: 1 };
            return Promise.resolve(
              name === 'core.chat.message.send'
                ? {
                    commandId: params.commandId,
                    messageId: params.messageId,
                    revision: 1,
                    outcome: 'applied',
                    launchReceipt: receipt,
                  }
                : {
                    ...receipt,
                    disposition: 'main_hosted',
                    turnRunId: 'run',
                    durableRevision: 2,
                  },
            );
          },
        }),
      receipt: () => Promise.resolve('missing'),
      queues: () => Promise.resolve([]),
      intent: (sent) =>
        buildLaunchIntent(
          sent,
          { workspaceId: sent.projectId, worktreeId: sent.worktreeId },
          launch,
        ),
    };
    const UNWIRED = { payload: { details: { reason: 'host_state_unwired' } } };

    beforeEach(() => {
      calls = [];
      jest.spyOn(rollout, 'isBotModesEnabled').mockReturnValue(true);
      jest
        .spyOn(voiceBridge, 'checkVoicePairing')
        .mockReturnValue({ status: 'voice.pairing', paired: true });
    });
    afterEach(() => {
      jest.restoreAllMocks();
      resetMainHostedTurnsForTests();
    });

    it("refuses a Bot tool's message that names no Bots, before anything is saved", async () => {
      const sent = request({});
      const send = jest.fn();
      await expect(
        openMainHostedTurn(sent, peer).open(sent),
      ).rejects.toMatchObject(UNWIRED);
      await expect(
        routeChatSendToDaemon(
          { ...sent, deferredToolsAllowed: false },
          {
            ...launch,
            caller: () => WINDOW,
            send,
            route: () => 'daemon',
            platform: () => 'linux',
          },
        ),
      ).rejects.toMatchObject(UNWIRED);
      const chatId = 'own';
      const own = request({ chatId, initiationSource: 'user' });
      const turn = openMainHostedTurn(own, peer);
      await turn.open(own);
      await turn.claim();
      const before = calls.length;
      for (const sendWhileRunning of ['steer', 'queue'] as const)
        await expect(
          turn.deliverInput({
            kind: sendWhileRunning === 'steer' ? 'steer' : 'queue_pickup',
            request: request({
              chatId,
              userMessageId: 'next',
              sendWhileRunning,
            }),
          }),
        ).rejects.toMatchObject(UNWIRED);
      expect(calls).toHaveLength(before);
      expect(send).not.toHaveBeenCalled();
    });

    it('runs what a paired device hands a Bot under the lowest mode, whatever Bots the device names', async () => {
      const sent = request({
        remoteInput: true,
        routedBotModeOrigins: [BOT_ID],
      });
      const turn = openMainHostedTurn({ ...sent, remoteBridge }, peer);
      await turn.open(sent, true);
      await turn.claim();
      const opening = calls.find(
        ({ name }) => name === 'core.chat.message.send',
      );
      expect(opening).toMatchObject({ remoteBridge, botModeOrigins: 'floor' });
      await expect(readTurnBotModeOrigins(chat)).resolves.toMatchObject({
        kind: 'floor',
      });
      const before = calls.length;
      for (const named of [
        { routedBotModeOrigins: [BOT_ID] },
        { botModeOrigins: [BOT_ID] },
      ])
        await expect(
          turn.deliverInput({
            kind: 'steer',
            remoteBridge,
            request: request({
              ...named,
              remoteInput: true,
              userMessageId: 'next',
              sendWhileRunning: 'steer',
            }),
          }),
        ).rejects.toMatchObject(UNWIRED);
      expect(calls).toHaveLength(before);
      expect(JSON.stringify(calls)).not.toContain(BOT_ID);
    });

    it("tells the Bots that reached a chat to main's own reader alone", () => {
      const page = { inputBotOrigins: { kind: 'set', origins: [BOT_ID] } };
      const own = mainInputBotOriginsReader();
      expect(pageForCaller(page, own)).toHaveProperty('inputBotOrigins');
      for (const other of [
        WINDOW,
        { ...WINDOW, clientInstanceId: own.clientInstanceId },
        { ...own, dispatchTagPrincipal: 'local-desktop' },
        { ...own, principalId: 'remote-device:1' },
      ])
        expect(pageForCaller(page, other)).not.toHaveProperty(
          'inputBotOrigins',
        );
    });
  });
}
