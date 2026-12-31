import { CanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  ApprovalCheck,
  ApprovalPromptDecision,
  ApprovalRequestEvent,
  ApprovalRule,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import {
  SAFETY_DENIED_COMMAND_MAX_CHARS,
  savedRuleDeniedMessage,
} from '@canopy/protocol/approvals';
import { CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core';
import { seedEmptyApprovalRuleSources } from '../../__tests__/helpers/approval-rule-sources';
import { sharedApprovalDaemon } from '../../__tests__/helpers/in-memory-approval-daemon';
import * as hostedTurnSettings from '../../canopy-runtime/daemon-chat-hosted-turn-settings';
import * as daemonChatSession from '../../canopy-runtime/daemon-chat-session';
import {
  resetDesktopChatWaitsForTest,
  setDesktopChatWaitPresence,
} from '../../chat-waits/desktop-chat-waits';
import { logMainProcessWarn } from '../../lib/main-process-logging';
import {
  createApprovalSession,
  type ApprovalOutcome,
  type ApprovalSessionHandle,
} from '../approval-service';
import {
  resetPendingApprovalsForTests,
  resolveApproval,
  syncApprovalPolicyToDaemon,
} from '../pending-approvals';

const RULE = 'core.chat.sessionRule.add';
const RECEIPT = 'core.chat.approvalReceipt.save';
const PAUSE = 'core.chat.turnPause.commit';
const CHAT = {
  projectId: 'ws-approval-saves',
  worktreeId: 'wt-approval-saves',
  chatId: 'chat-approval-saves',
};
const TARGET = { kind: 'tool', toolName: 'NotebookEdit' } as const;
const CHECK: ApprovalCheck = TARGET;
const DISPLAY = {
  title: 'Edit the notebook',
  details: TARGET,
  suggestedTarget: TARGET,
} as const;
const SECRET = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
const FORCE_PUSH: ApprovalCheck = {
  kind: 'command',
  command: `git push --force https://x:${SECRET}@example.com/o/r.git main ${'x'.repeat(SAFETY_DENIED_COMMAND_MAX_CHARS)}`,
  cwd: '/tmp',
};
const forThisChat = (
  behavior: ApprovalPromptDecision['behavior'],
): ApprovalPromptDecision => ({ behavior, scope: 'session', target: TARGET });
const denyRule = (
  id: string,
  target: ApprovalRule['target'],
): ApprovalRule => ({
  id,
  behavior: 'deny',
  target,
  createdAt: '2026-12-22T00:00:00.000Z',
  origin: 'prompt',
});

interface Sent {
  readonly chatId: string;
  readonly rule?: ApprovalRule;
  readonly receipt?: {
    readonly kind: 'safety_denied' | 'mode_change' | 'mode_change_correction';
    readonly message?: PersistedChatMessage;
  };
}

const send = jest.fn<void, [string, ...unknown[]]>();
const window = {
  isDestroyed: (): boolean => false,
  webContents: {
    id: 12,
    isDestroyed: (): boolean => false,
    isCrashed: (): boolean => false,
    send,
    mainFrame: { detached: false, isDestroyed: (): boolean => false },
  },
};
const local = { id: 'webcontents:12', owners: [window.webContents] };

let daemonSaves: (sent: Sent) => Promise<unknown>;
let saves: Sent[];
const handles: ApprovalSessionHandle[] = [];

function openHandle(sessionRules: ApprovalRule[] = []): ApprovalSessionHandle {
  const handle = createApprovalSession({
    ...CHAT,
    sessionKey: `approval-saves-${handles.length}`,
    chatTurn: true,
    provider: 'claude',
    workspaceRoot: '/tmp/canopy-approval-saves',
    mode: 'ask',
    sessionRules,
    getWindow: () => window,
    getTurnUserMessageId: (): string => 'turn-user-message',
  });
  handles.push(handle);
  return handle;
}

const sentTo = (channel: string): unknown[] =>
  send.mock.calls
    .filter(([name]) => name === channel)
    .map(([, payload]): unknown => payload);

async function card(index = 0): Promise<ApprovalRequestEvent> {
  for (let i = 0; i < 400; i += 1) {
    const shown = sentTo('approval:request')[index];
    if (shown) return shown as ApprovalRequestEvent;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('No approval card was shown.');
}

const answer = (
  shown: ApprovalRequestEvent,
  decision: ApprovalPromptDecision,
  responder: Parameters<typeof resolveApproval>[2] = local,
): Promise<boolean> =>
  resolveApproval(
    shown.requestId,
    decision,
    responder,
    CHAT,
    shown.policyRevision,
  );

const idle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 30));

function holdSaves(kind?: string): () => void {
  let finish: () => void = () => undefined;
  daemonSaves = ({ receipt }): Promise<unknown> =>
    receipt?.kind === kind
      ? new Promise((resolve) => {
          finish = (): void => resolve({ saved: true });
        })
      : Promise.resolve({ saved: true });
  return () => finish();
}

function follow(checked: Promise<ApprovalOutcome>): {
  readonly checked: Promise<ApprovalOutcome>;
  readonly settled: () => ApprovalOutcome | undefined;
} {
  let outcome: ApprovalOutcome | undefined;
  void checked.then((result) => {
    outcome = result;
  });
  return { checked, settled: () => outcome };
}

async function widenWhileCardIsUp(
  handle = openHandle(),
  beforeWiden: () => void = () => undefined,
): Promise<ReturnType<typeof follow> & { readonly widened: Promise<void> }> {
  const followed = follow(handle.check(CHECK, DISPLAY));
  await card();
  beforeWiden();
  handle.setMode('full-access');
  return {
    ...followed,
    widened: handle.reevaluatePendingApprovals('full-access', 'ask'),
  };
}

const storesRules = (
  rules: ApprovalRule[] | undefined,
  providerType: 'claude' | 'codex' = 'claude',
): jest.SpyInstance =>
  jest.spyOn(hostedTurnSettings, 'readHostedTurnSettings').mockResolvedValue(
    rules
      ? {
          status: 'read',
          stored: { providerType, sessionApprovalRules: rules },
          answered: ['providerType', 'sessionApprovalRules'],
          unreadable: [],
        }
      : { status: 'unread' },
  );

async function sendNext(
  extra: object,
): Promise<{ saved: boolean; error?: CanopyOperationError }> {
  const { routeChatSendToDaemon } =
    await import('../../canopy-runtime/daemon-chat-send-launch');
  let saved = false;
  try {
    await routeChatSendToDaemon(
      {
        ...CHAT,
        chatId: 'chat-next',
        userMessageId: 'message-2',
        text: 'Go on',
        initiationSource: 'user',
        approvalMode: 'ask',
        deferredToolsAllowed: false,
        ...extra,
      } as never,
      {
        caller: () => ({
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-web-contents:12',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop',
          grants: ['core.chat.read', 'core.chat.write'],
        }),
        send: () => {
          saved = true;
          return Promise.reject(new Error('Sent.'));
        },
        findWorkerRoot: () => Promise.resolve({ id: 'root-1' }),
        resolveCwd: () => '/work',
        approvalRevision: () => 1,
        route: () => 'daemon',
        platform: () => 'darwin',
      } as never,
    );
  } catch (error) {
    if (error instanceof CanopyOperationError) return { saved, error };
  }
  return { saved };
}

export function registerApprovalReceiptSaveSuite(): void {
  describe('approval answers and receipts once core-daemon owns the chat (CAN-10760)', () => {
    beforeAll(() => seedEmptyApprovalRuleSources([CHAT.projectId]));

    beforeEach(async () => {
      await syncApprovalPolicyToDaemon();
      resetDesktopChatWaitsForTest();
      setDesktopChatWaitPresence({
        getMainWindow: () => window,
        remoteControllerAttached: () => false,
      });
      send.mockClear();
      jest.mocked(logMainProcessWarn).mockClear();
      saves = [];
      daemonSaves = (): Promise<unknown> => Promise.resolve({ saved: true });
      jest
        .spyOn(daemonChatSession, 'openDaemonChatSession')
        .mockImplementation(() =>
          Promise.resolve({
            instruction: (operation: string, params: unknown) => {
              if (operation === PAUSE)
                return Promise.resolve({ committed: true });
              if (operation !== RULE && operation !== RECEIPT)
                return Promise.reject(new Error(`unexpected ${operation}`));
              const sent = CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS[
                operation
              ].params.parse(params) as unknown as Sent;
              saves.push(sent);
              return daemonSaves(sent);
            },
          } as never),
        );
    });

    afterEach(() => {
      for (const handle of handles.splice(0)) handle.dispose();
      resetPendingApprovalsForTests();
      sharedApprovalDaemon().disconnect();
      setDesktopChatWaitPresence(null);
      jest.restoreAllMocks();
    });

    it('runs the tool only once the daemon saved an allow for this chat, and asks no more in it', async () => {
      const finish = holdSaves();
      const handle = openHandle();
      const { checked, settled } = follow(handle.check(CHECK, DISPLAY));
      await answer(await card(), forThisChat('allow'));
      await idle();
      expect(settled()).toBeUndefined();
      expect(sentTo('approval:rule-added')).toEqual([]);
      finish();
      await expect(checked).resolves.toMatchObject({ decision: 'allow' });
      expect(saves).toMatchObject([
        { chatId: CHAT.chatId, rule: { behavior: 'allow', target: TARGET } },
      ]);
      expect(sentTo('approval:rule-added')).toEqual([
        { ...CHAT, rule: saves[0]?.rule },
      ]);
      await expect(handle.check(CHECK, DISPLAY)).resolves.toMatchObject({
        decision: 'allow',
      });
      expect(sentTo('approval:request')).toHaveLength(1);
    });

    it('keeps a deny for this chat, which then holds in Full Access too', async () => {
      const handle = openHandle();
      const checked = handle.check(CHECK, DISPLAY);
      await answer(await card(), forThisChat('deny'));
      await expect(checked).resolves.toMatchObject({ decision: 'deny' });
      expect(saves).toMatchObject([{ rule: { behavior: 'deny' } }]);
      handle.setMode('full-access');
      await expect(handle.check(CHECK, DISPLAY)).resolves.toEqual({
        decision: 'deny',
        message: savedRuleDeniedMessage('session'),
      });
    });

    it('sends the same rule once more after a lost reply, and denies when that is lost too', async () => {
      for (const [index, lostReplies, decision] of [
        [0, 1, 'allow'],
        [1, 2, 'deny'],
      ] as const) {
        let lost: number = lostReplies;
        saves = [];
        daemonSaves = (): Promise<unknown> =>
          lost-- > 0
            ? Promise.reject(new CanopyOutcomeUnknownError())
            : Promise.resolve({ saved: true });
        const checked = openHandle().check(CHECK, DISPLAY);
        await answer(await card(index), forThisChat('allow'));
        await expect(checked).resolves.toMatchObject({ decision });
        expect(saves).toHaveLength(2);
        expect(saves[1]).toEqual(saves[0]);
      }
      expect(sentTo('approval:rule-added')).toHaveLength(1);
    });

    it("takes a paired device's answer only with the rule the card offered, for this chat", async () => {
      const paired = {
        id: 'bridge',
        owners: [{}, window.webContents],
        remote: true,
        stillAuthorized: (): boolean => true,
      };
      const allow = forThisChat('allow');
      const checked = openHandle().check(CHECK, DISPLAY);
      const shown = await card();
      const refused: [ApprovalPromptDecision, typeof paired][] = [
        [{ ...allow, target: { kind: 'tool', toolName: 'Bash' } }, paired],
        [{ ...allow, scope: 'project' }, paired],
        [{ ...allow, scope: 'global' }, paired],
        [allow, { ...paired, stillAuthorized: () => false }],
        [allow, { ...paired, owners: [{}] }],
      ];
      for (const [decision, responder] of refused)
        await expect(answer(shown, decision, responder)).resolves.toBe(false);
      expect(saves).toEqual([]);
      await expect(answer(shown, allow, paired)).resolves.toBe(true);
      await expect(checked).resolves.toMatchObject({ decision: 'allow' });
      expect(saves).toMatchObject([{ rule: { target: TARGET } }]);
    });

    it('sends the notice of a command a safety rule blocked redacted and cut, and denies also when the save is refused', async () => {
      for (const saved of [true, false]) {
        saves = [];
        daemonSaves = (): Promise<unknown> =>
          saved
            ? Promise.resolve({ saved })
            : Promise.reject(
                new CanopyClientError({
                  kind: 'not_found',
                  code: 'core.chat.ingest.chatNotFound',
                  message: 'The chat was not found in this scope.',
                  retry: { kind: 'never' },
                }),
              );
        const outcome = await openHandle().check(FORCE_PUSH, {
          title: 'Shell',
          details: FORCE_PUSH,
          toolUseId: 'tool-use-1',
        });
        expect(outcome.decision).toBe('deny');
        expect(outcome.message).toMatch(/force-push/);
        expect(saves).toMatchObject([{ receipt: { kind: 'safety_denied' } }]);
        const block: unknown = saves[0]?.receipt?.message?.blocks[0];
        const command: unknown = Reflect.get(Object(block), 'command');
        expect(typeof command).toBe('string');
        expect(String(command).length).toBeLessThanOrEqual(
          SAFETY_DENIED_COMMAND_MAX_CHARS,
        );
        expect(JSON.stringify(saves)).not.toContain(SECRET);
      }
      const logged = JSON.stringify(jest.mocked(logMainProcessWarn).mock.calls);
      expect(logged).toContain('approval_safety_denied_receipt_failed');
      expect(logged).not.toContain('git push');
      expect(logged).not.toContain(SECRET);
    });

    it('releases a card for a wider mode only after core-daemon saved its receipt', async () => {
      const finish = holdSaves('mode_change');
      const { settled, checked, widened } = await widenWhileCardIsUp();
      await idle();
      expect(saves).toHaveLength(1);
      expect(settled()).toBeUndefined();
      expect(sentTo('approval:auto-resolved')).toEqual([]);
      finish();
      await widened;
      await expect(checked).resolves.toMatchObject({ decision: 'allow' });
      const message = saves[0]?.receipt?.message;
      expect(message?.blocks).toMatchObject([
        { mode: 'full-access', previousMode: 'ask', titles: [DISPLAY.title] },
      ]);
      expect(sentTo('approval:auto-resolved')).toMatchObject([
        { ...CHAT, reason: 'mode-change', resolutionMessage: message },
      ]);
    });

    it('leaves a card open for a wider mode when a deny rule now matches it', async () => {
      const rules: ApprovalRule[] = [];
      const { settled, widened } = await widenWhileCardIsUp(
        openHandle(rules),
        () => rules.push(denyRule('rule-deny-notebook', TARGET)),
      );
      await widened;
      await idle();
      expect(settled()).toBeUndefined();
      expect(saves).toEqual([]);
      expect(sentTo('approval:auto-resolved')).toEqual([]);
    });

    it('takes a receipt back when the person denied the card while it was saved', async () => {
      const finish = holdSaves('mode_change');
      const { checked, widened } = await widenWhileCardIsUp();
      await idle();
      await answer(await card(), { behavior: 'deny', scope: 'once' });
      await expect(checked).resolves.toMatchObject({ decision: 'deny' });
      finish();
      await widened;
      expect(saves).toHaveLength(2);
      expect(saves[1]?.receipt).toMatchObject({
        kind: 'mode_change_correction',
        messageId: saves[0]?.receipt?.message?.id,
        titles: [],
      });
      expect(sentTo('approval:auto-resolved')).toEqual([]);
    });

    it.each([
      ['claude', 'is not stored', [denyRule('older', TARGET)]],
      ['claude', 'cannot be checked', undefined],
      ['codex', 'is not stored', [denyRule('older', TARGET)]],
      ['codex', 'cannot be checked', undefined],
    ] as const)(
      'refuses the next message for %s, before it is saved, when a deny it carries %s',
      async (provider, _label, stored) => {
        storesRules(stored && [...stored], provider);
        const { saved, error } = await sendNext({
          providerType: provider,
          executionHarness: provider,
          sessionApprovalRules: [
            denyRule('unknown', { kind: 'command', pattern: 'rm *' }),
          ],
        });
        expect(error?.payload).toMatchObject({
          details: { reason: 'host_state_unwired' },
        });
        expect(saved).toBe(false);
      },
    );

    it('saves the next message to a Codex project chat with saved allows and denies, and refuses it before that for a rule of an unknown kind, whether or not the window knows them', async () => {
      const codex = { providerType: 'codex', executionHarness: 'codex' };
      const deny = denyRule('stored', { kind: 'command', pattern: 'stored *' });
      const unknown = { ...deny, behavior: 'newer' } as unknown as ApprovalRule;
      for (const carried of [undefined, [unknown]]) {
        storesRules([unknown], 'codex');
        const { saved, error } = await sendNext({
          ...codex,
          ...(carried && { sessionApprovalRules: carried }),
        });
        expect(saved).toBe(false);
        expect(error?.payload).toMatchObject({
          details: { reason: 'host_state_unwired' },
          message: expect.stringContaining('saved approval rules') as string,
        });
      }
      const allow: ApprovalRule = { ...deny, behavior: 'allow' };
      for (const kept of [[], [allow], [deny]])
        for (const carried of [undefined, kept]) {
          storesRules(kept, 'codex');
          await expect(
            sendNext({
              ...codex,
              ...(carried && { sessionApprovalRules: carried }),
            }),
          ).resolves.toEqual({ saved: true });
        }
    });
  });
}
