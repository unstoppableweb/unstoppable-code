import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  ChatCommandResult,
  ChatSendMessageRequest,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { MESSAGING_CHANNELS } from '@canopy/protocol/messaging-channels';
import { SLACK_THREAD_REMOVED_REFUSAL } from '@canopy/protocol/remote-control/channels';
import {
  getAppAdvisorMessagingConversationsFilePath,
  getAppAdvisorSlackConversationsFilePath,
} from '../../lib/paths';
import * as preferencesStore from '../../lib/preferences-store';
import * as daemonPipelineOwner from '../../pipelines/daemon-pipeline-owner';
import { dispatchHostedChatCommandOnDesktop } from '../../remote-control/host/hosted-chat-desktop';
import * as remoteChatCreate from '../../remote-control/host/remote-chat-create';
import * as channelEnabled from '../../remote-control/messaging-channel-enabled';
import { setRemoteChatSendDeps } from '../remote-chat-command-send';
import {
  hostedAttribution,
  hostedSendsReachDaemon,
  daemonChatHooks,
  posix,
  withDaemonChats,
  type ChatScope,
  type DaemonChats,
} from './daemon-chat-harness';

const rejected = (reason: string): object => ({ outcome: 'rejected', reason });

function registerArchivedThreads(): void {
  const THREAD = 'thread-chat';
  const CREATED = '2026-12-21T00:00:00.000Z';
  type Channel = 'slack' | 'telegram';
  const CHANNELS: readonly Channel[] = ['slack', 'telegram'];
  const TAB: PersistedChatTab = {
    id: THREAD,
    title: 'Thread',
    createdAt: CREATED,
    providerType: 'claude',
    model: 'claude-opus-4-6',
    messages: [
      {
        id: 'first',
        role: 'user',
        timestamp: Date.parse(CREATED),
        blocks: [{ type: 'text', text: 'The first message.' }],
      },
    ],
  };
  const scopeOf = (channel: Channel): ChatScope => ({
    projectId: APP_ADVISOR_PROJECT_ID,
    worktreeId: `entry-${channel}`,
  });
  let pairing: { paired: boolean };
  let listening: boolean;
  let sends: ChatSendMessageRequest[];

  const message = (
    channel: Channel,
    userMessageId = 'next',
  ): Promise<ChatCommandResult> =>
    dispatchHostedChatCommandOnDesktop(
      {
        schemaVersion: 1,
        commandId: `send-${userMessageId}`,
        projectId: APP_ADVISOR_PROJECT_ID,
        worktreeId: MESSAGING_CHANNELS[channel].conversationsTarget,
        command: {
          type: 'chat.send_message',
          chatId: THREAD,
          userMessageId,
          text: 'The next message.',
        },
      },
      hostedAttribution(pairing, channel),
    );
  const inThread = (
    channel: Channel,
    run: (chats: DaemonChats) => Promise<void>,
  ): Promise<void> =>
    withDaemonChats(async (chats) => {
      hostedSendsReachDaemon();
      const entryId = scopeOf(channel).worktreeId;
      const conversations = getAppAdvisorSlackConversationsFilePath();
      const own = {
        entryId,
        entryIds: [entryId],
        chats: [{ chatId: THREAD, entryId }],
      };
      const files: readonly (readonly [string, object])[] = [
        [
          join(dirname(conversations), 'work-entries.json'),
          { version: 1, entries: [{ id: entryId, createdAt: CREATED }] },
        ],
        channel === 'slack'
          ? [conversations, { version: 1, ...own }]
          : [
              getAppAdvisorMessagingConversationsFilePath(),
              { version: 1, channels: { [channel]: own } },
            ],
      ];
      for (const [path, value] of files) {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, JSON.stringify(value), 'utf8');
      }
      await run(chats);
    });
  const archive = ({ commit }: DaemonChats, channel: Channel): Promise<void> =>
    commit(
      scopeOf(channel),
      [
        {
          type: 'archive.upserted',
          entry: { tab: TAB, archivedAt: CREATED, turnCount: 1 },
        },
      ],
      'renderer-command',
    );

  beforeEach(() => {
    pairing = { paired: true };
    listening = true;
    sends = [];
    jest.spyOn(channelEnabled, 'messagingChannelEnabled').mockReturnValue(true);
    jest.spyOn(preferencesStore, 'readPreferencesFile').mockImplementation(() =>
      Promise.resolve({
        ...preferencesStore.DEFAULT_PREFERENCES,
        slackOrchestratorRequestsEnabled: listening,
        messagingChannelRequestsEnabled: {
          slack: listening,
          telegram: listening,
        },
      }),
    );
    jest
      .spyOn(daemonPipelineOwner, 'ensureDaemonPipelineOwnerSettlement')
      .mockResolvedValue();
    jest.spyOn(remoteChatCreate, 'sendReceiptFields').mockResolvedValue({});
    setRemoteChatSendDeps({
      host: {
        botSend: (request) => {
          sends.push(request);
          return Promise.resolve('applied');
        },
      },
    });
  });
  afterEach(() => {
    setRemoteChatSendDeps(null);
    jest.restoreAllMocks();
  });

  it.each(CHANNELS)(
    'opens an archived %s thread again with its history for a new message, and never for one it holds',
    async (channel) => {
      await inThread(channel, async (chats) => {
        const { mainCommand, sent, state, tab } = chats;
        await archive(chats, channel);
        await expect(message(channel, 'first')).resolves.toMatchObject({
          outcome: 'already_applied',
        });
        expect(sent).not.toHaveBeenCalled();
        expect(sends).toEqual([]);
        await expect(message(channel)).resolves.toMatchObject({
          outcome: 'applied',
          messageId: 'next',
        });
        expect(await state(scopeOf(channel))).toMatchObject({
          ids: [THREAD],
          archived: [],
        });
        expect((await tab(scopeOf(channel), THREAD))?.messages).toMatchObject([
          { id: 'first' },
        ]);
        expect(sends).toMatchObject([
          { ...scopeOf(channel), chatId: THREAD, userMessageId: 'next' },
        ]);
        expect(mainCommand).not.toHaveBeenCalled();
      });
    },
  );

  it.each<[string, () => void]>([
    ['its session lost its pairing', (): void => void (pairing.paired = false)],
    ['its channel was turned off', (): void => void (listening = false)],
  ])(
    'leaves a thread archived when %s just before core-daemon saves',
    async (_name, lose) => {
      await inThread('slack', async (chats) => {
        await archive(chats, 'slack');
        chats.sent.mockImplementationOnce(lose);
        await expect(message('slack')).resolves.toMatchObject({
          outcome: 'rejected',
        });
        expect(chats.sent).toHaveBeenCalledTimes(1);
        expect(await chats.state(scopeOf('slack'))).toMatchObject({
          ids: [],
          archived: [THREAD],
        });
        expect(sends).toEqual([]);
      });
    },
  );

  it('never makes the chat of a deleted thread again', async () => {
    jest
      .spyOn(remoteChatCreate, 'resolveRemoteCreateTabSeed')
      .mockResolvedValue({
        providerType: 'codex',
        model: 'gpt-5.3-codex',
        defaultStampModel: 'gpt-5.3-codex',
      });
    await inThread('slack', async ({ commit, state }) => {
      const scope = scopeOf('slack');
      await commit(scope, [{ type: 'tab.created', tab: TAB }]);
      await commit(scope, [{ type: 'tab.removed', tabId: THREAD }]);
      await expect(message('slack')).resolves.toMatchObject(
        rejected(SLACK_THREAD_REMOVED_REFUSAL),
      );
      expect(await state(scope)).toMatchObject({ ids: [], archived: [] });
      expect(sends).toEqual([]);
    });
  });
}

export function registerHostedThreadRestoreSuite(): void {
  posix(
    'archived Slack and Telegram threads while core-daemon owns chats',
    () => {
      daemonChatHooks();
      registerArchivedThreads();
    },
  );
}
