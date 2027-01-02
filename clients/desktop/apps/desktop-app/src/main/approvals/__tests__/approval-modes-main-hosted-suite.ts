import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type {
  ApprovalCheck,
  ApprovalMode,
  ApprovalPromptDecision,
  ApprovalRequestEvent,
  ApprovalRule,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { DEFAULT_DOMAIN_PREFERENCES } from '@canopy/desktop-shared/node/preferences/defaults';
import { projectHostedTurnSettings } from '@canopy/core-runtime/node/chat/hosted-turn-settings';
import { savedRuleDeniedMessage } from '@canopy/protocol/approvals';
import {
  CORE_CHAT_HOSTED_TURN_QUERY_DEFINITIONS,
  CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  type CoreChatHostedTurnSettingsGetResult,
} from '@canopy/protocol/canopy-core';
import { seedEmptyApprovalRuleSources } from '../../__tests__/helpers/approval-rule-sources';
import { sharedApprovalDaemon } from '../../__tests__/helpers/in-memory-approval-daemon';
import { windowAgentBrokerPort } from '../../agent-host-adapters/window-agent-broker-port';
import { readDaemonTurnAuthority } from '../../canopy-runtime/daemon-app-tool-approvals';
import { runAppToolForDaemonTurn } from '../../canopy-runtime/daemon-app-tools';
import * as daemonChatSession from '../../canopy-runtime/daemon-chat-session';
import * as desktopRuntime from '../../canopy-runtime/desktop-runtime';
import {
  resetDesktopChatWaitsForTest,
  setDesktopChatWaitPresence,
} from '../../chat-waits/desktop-chat-waits';
import { withMainHostedChatReads } from '../../lib/chat-tabs-reader';
import {
  resolveChatTurnApprovalAuthority,
  type ChatTurnApprovalAuthority,
} from '../../lib/chat-turn-approval-authority';
import { getPreferencesFilePath } from '../../lib/paths';
import {
  readPreferencesFileDetailed,
  syncPreferencesFromAuthority,
} from '../../lib/preferences-store';
import type { ApprovalOutcome } from '../approval-service';
import {
  resetPendingApprovalsForTests,
  resolveApproval,
} from '../pending-approvals';
import { requestChatApproval } from '../approval-session-registry';
import { noteSessionRulesRead } from '../unread-session-rules';

const SNAPSHOT = 'core.chat.snapshot.get';
const SETTINGS = 'core.chat.hostedTurnSettings.get';
const PAUSE = 'core.chat.turnPause.commit';
const CHAT = {
  projectId: 'ws-hosted-modes',
  worktreeId: 'wt-hosted-modes',
  chatId: 'chat-hosted-modes',
};
const ROOT = '/tmp/canopy-hosted-modes';
const ALLOW: ApprovalPromptDecision = { behavior: 'allow', scope: 'once' };
const DENY: ApprovalPromptDecision = { behavior: 'deny', scope: 'once' };

const tool = (toolName: string): Extract<ApprovalCheck, { kind: 'tool' }> => ({
  kind: 'tool',
  toolName,
});
const PLAIN = tool('NotebookEdit');
const DENIED_HERE = tool('ToolThisChatDenies');
const CHAT_DENY: ApprovalRule = {
  id: 'deny-here',
  behavior: 'deny',
  target: { kind: 'tool', toolName: 'ToolThisChatDenies' },
  createdAt: '2026-12-21T00:00:00.000Z',
  origin: 'prompt',
};

const send = jest.fn<void, [string, ...unknown[]]>();
const window = {
  isDestroyed: (): boolean => false,
  webContents: {
    id: 7,
    isDestroyed: (): boolean => false,
    isCrashed: (): boolean => false,
    send,
    mainFrame: { detached: false, isDestroyed: (): boolean => false },
  },
};
const responder = { id: 'webcontents:7', owners: [window.webContents] };

let answerSettings: () => CoreChatHostedTurnSettingsGetResult;
let snapshot: unknown;

async function giveNewChatsFullAccess(): Promise<void> {
  const file = getPreferencesFilePath();
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({
      version: 2,
      generation: 1,
      preferences: {
        ...DEFAULT_DOMAIN_PREFERENCES,
        approvalDefaults: {
          worktree: 'full-access',
          cowork: 'full-access',
          appAdvisor: 'full-access',
        },
      },
    }),
  );
}

function storeChat(
  approvalMode: ApprovalMode | undefined,
  snapshotMode = approvalMode,
): void {
  answerSettings = (): CoreChatHostedTurnSettingsGetResult => ({
    chat: projectHostedTurnSettings({
      id: CHAT.chatId,
      providerType: 'claude',
      messages: [],
      approvalMode,
      sessionApprovalRules: [CHAT_DENY],
    } as unknown as PersistedChatTab),
  });
  snapshot = {
    workspaceId: CHAT.projectId,
    worktreeId: CHAT.worktreeId,
    revision: 1,
    tabs: {
      activeTabId: CHAT.chatId,
      items: [
        {
          chatId: CHAT.chatId,
          title: 'Chat',
          kind: 'chat',
          createdAt: '2026-01-01T00:00:00.000Z',
          settings: {
            model: null,
            providerId: 'claude',
            executionHarness: 'claude',
            modelSelectionMode: 'manual',
            thinkingLevel: null,
            speed: null,
            planMode: false,
            approvalMode: snapshotMode ?? null,
            interfaceMode: null,
            customTitle: null,
          },
          facts: { messageCount: 1 },
        },
      ],
    },
    archives: [],
    queue: [],
    runtimeByChatId: {},
  };
}

const authority = (): Promise<ChatTurnApprovalAuthority> =>
  withMainHostedChatReads(CHAT, () =>
    resolveChatTurnApprovalAuthority(
      { ...CHAT, userMessageId: 'message-1' },
      { checkAdmission: false },
    ),
  );

const cards = (): ApprovalRequestEvent[] =>
  send.mock.calls
    .filter(([channel]) => channel === 'approval:request')
    .map(([, payload]) => payload as ApprovalRequestEvent);

async function next(
  outcome: Promise<ApprovalOutcome>,
  count: number,
): Promise<{ ended?: ApprovalOutcome; card?: ApprovalRequestEvent }> {
  let ended: ApprovalOutcome | undefined;
  void outcome.then((result) => {
    ended = result;
  });
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const card = cards()[count - 1];
    if (card) return { card };
    if (ended) return { ended };
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('The check neither ended nor showed a card');
}

function checkInDaemonTurn(
  requested: Extract<ApprovalCheck, { kind: 'tool' }>,
  approvalMode: ApprovalMode,
): Promise<ApprovalOutcome> {
  const { projectId, worktreeId, chatId } = CHAT;
  return new Promise((resolve, reject) => {
    runAppToolForDaemonTurn(
      {
        kind: 'owner.appTool.run',
        ...CHAT,
        messageId: 'message-1',
        toolUseId: 'call-1',
        cwd: ROOT,
        approvalMode,
        startedBy: 'person',
        botModeOrigins: [],
        tool: 'dispatch_action',
        input: {},
      },
      new AbortController().signal,
      {
        chatOrigins: () =>
          Promise.reject(new Error('This turn says which Bots it has.')),
        runningTurn: () => Promise.resolve('message-1'),
        projectType: () => 'cowork',
        readAuthority: readDaemonTurnAuthority,
        interfacePort: () =>
          Promise.resolve({
            broker: windowAgentBrokerPort(() => window as never),
            worktreeActionRuntime: (fields) => ({
              ...fields,
              getWindow: (): null => null,
              interfacePort: {} as never,
            }),
          }),
        runEditorTool: () =>
          Promise.reject(new Error('This turn uses no editor tool.')),
        execute: async () => {
          resolve(
            await requestChatApproval(
              projectId,
              worktreeId,
              chatId,
              requested,
              {
                title: `Use ${requested.toolName}`,
                details: { kind: 'tool', toolName: requested.toolName },
              },
            ),
          );
          return { text: 'Done.' };
        },
      },
    ).catch(reject);
  });
}

async function unasked(
  running: Promise<ApprovalOutcome>,
): Promise<ApprovalOutcome> {
  const { ended, card } = await next(running, cards().length + 1);
  if (!ended) throw new Error(`A card was shown: ${card?.title}`);
  return ended;
}

async function asked(
  outcome: Promise<ApprovalOutcome>,
  decision: ApprovalPromptDecision,
): Promise<ApprovalOutcome> {
  const { ended, card } = await next(outcome, cards().length + 1);
  if (!card)
    throw new Error(
      `The check ended before its card was shown: ${JSON.stringify(ended)}`,
    );
  await expect(
    resolveApproval(
      card.requestId,
      decision,
      responder,
      CHAT,
      card.policyRevision,
    ),
  ).resolves.toBe(true);
  return outcome;
}

export function registerApprovalModesMainHostedSuite(): void {
  describe('the approval mode and rules of a turn main hosts while core-daemon owns the chat (CAN-9913)', () => {
    let before: string | undefined;
    beforeAll(async () => {
      await seedEmptyApprovalRuleSources([CHAT.projectId]);
      before = await readFile(getPreferencesFilePath(), 'utf8').catch(
        () => undefined,
      );
      await giveNewChatsFullAccess();
      await expect(readPreferencesFileDetailed()).resolves.toMatchObject({
        authority: 'ok',
      });
      await import('../../canopy-runtime/daemon-chat-ingest-route');
      await import('../../canopy-runtime/daemon-chat-hosted-turn-settings');
    }, 60_000);

    beforeEach(() => {
      jest
        .spyOn(desktopRuntime, 'getActiveDesktopRuntimeIfAccepting')
        .mockReturnValue({} as never);
      jest.spyOn(daemonChatSession, 'openDaemonChatSession').mockResolvedValue({
        query: async (operation: string): Promise<unknown> => {
          await Promise.resolve();
          if (operation === SNAPSHOT)
            return CORE_QUERY_DEFINITIONS[SNAPSHOT].result.parse(snapshot);
          if (operation !== SETTINGS)
            throw new Error(`unexpected ${operation}`);
          return CORE_CHAT_HOSTED_TURN_QUERY_DEFINITIONS[SETTINGS].result.parse(
            answerSettings(),
          );
        },
        instruction: (operation: string, params: unknown): Promise<unknown> => {
          if (operation !== PAUSE)
            return Promise.reject(new Error(`unexpected ${operation}`));
          CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS[PAUSE].params.parse(params);
          return Promise.resolve({ committed: true });
        },
      } as never);
    });
    afterEach(() => jest.restoreAllMocks());
    afterAll(async () => {
      const file = getPreferencesFilePath();
      if (before === undefined) await rm(file, { force: true });
      else await writeFile(file, before);
      await syncPreferencesFromAuthority();
      noteSessionRulesRead(CHAT, false);
    });

    it.each<[string, ApprovalMode | undefined, ApprovalMode]>([
      ['its saved Auto', 'auto', 'auto'],
      ['its saved Ask, over a wider mode in the snapshot,', 'ask', 'ask'],
      ['the default when it saved none', undefined, 'full-access'],
    ])(
      "takes %s where new chats have Full Access, and always the chat's own deny",
      async (_label, saved, approvalMode) => {
        storeChat(saved, saved && 'full-access');
        await expect(authority()).resolves.toMatchObject({
          approvalMode,
          sessionApprovalRules: [CHAT_DENY],
        });
      },
      60_000,
    );

    it.each<[string, () => void]>([
      [
        'core-daemon does not answer',
        (): void => {
          answerSettings = (): never => {
            throw new Error('daemon unreachable');
          };
        },
      ],
      [
        'core-daemon cannot read a stored rule',
        (): void => {
          answerSettings = (): CoreChatHostedTurnSettingsGetResult => ({
            chat: {
              settings: { providerType: 'claude', approvalMode: 'full-access' },
              answered: ['providerType', 'approvalMode'],
              unreadable: ['sessionApprovalRules'],
              model: null,
            },
          });
        },
      ],
      [
        "main's runtime takes no reads",
        (): void => {
          jest
            .spyOn(desktopRuntime, 'getActiveDesktopRuntimeIfAccepting')
            .mockReturnValue(null);
        },
      ],
    ])('falls back from Full Access to Ask when %s', async (_label, leave) => {
      storeChat('full-access');
      leave();
      await expect(authority()).resolves.toMatchObject({
        approvalMode: 'ask',
        sessionApprovalRules: [],
      });
    });

    describe('an action the app runs for a turn core-daemon hosts (CAN-9911)', () => {
      beforeEach(() => {
        send.mockClear();
        resetDesktopChatWaitsForTest();
        setDesktopChatWaitPresence({
          getMainWindow: () => window,
          remoteControllerAttached: () => false,
        });
      });
      afterEach(() => {
        resetPendingApprovalsForTests();
        sharedApprovalDaemon().disconnect();
        setDesktopChatWaitPresence(null);
      });

      it('runs without a card in Full Access, and still denies what the chat denies', async () => {
        storeChat('full-access');
        await expect(
          unasked(checkInDaemonTurn(PLAIN, 'full-access')),
        ).resolves.toEqual({ decision: 'allow' });
        await expect(
          unasked(checkInDaemonTurn(DENIED_HERE, 'full-access')),
        ).resolves.toEqual({
          decision: 'deny',
          message: savedRuleDeniedMessage('session'),
        });
      });

      it('shows its card in the chat and takes the answer', async () => {
        storeChat('ask');
        await expect(
          asked(checkInDaemonTurn(PLAIN, 'ask'), ALLOW),
        ).resolves.toMatchObject({ decision: 'allow' });
        expect(cards().at(-1)).toMatchObject(CHAT);
        await expect(
          asked(checkInDaemonTurn(PLAIN, 'ask'), DENY),
        ).resolves.toMatchObject({ decision: 'deny' });
      });

      it('asks when the turn or the chat is stricter than the other', async () => {
        storeChat('full-access');
        await expect(
          asked(checkInDaemonTurn(PLAIN, 'ask'), DENY),
        ).resolves.toMatchObject({ decision: 'deny' });
        storeChat('ask');
        await expect(
          asked(checkInDaemonTurn(PLAIN, 'full-access'), DENY),
        ).resolves.toMatchObject({ decision: 'deny' });
      });
    });
  });
}
