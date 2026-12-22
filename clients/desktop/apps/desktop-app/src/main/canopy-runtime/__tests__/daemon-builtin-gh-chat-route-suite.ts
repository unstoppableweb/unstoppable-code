/**
 * CAN-9912 L6 migration golden suite: the PR status bar chats
 * (github:start-merge-conflict-resolution, github:start-pr-comment-triage,
 * github:start-ci-check-fix) under the daemon agent host route. The chat is
 * created by `core.chat.create` with its one source banner, the window is
 * told, then the skill invocation is sent and launched by
 * `core.chat.message.send` and `core.chat.turn.launch`, with no in-process
 * fallback. Registered through core-chat-command-adapter.test.ts.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  chatLifecycleActionServed,
  parsedChatLifecycle,
} from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import {
  builtinGhChatRoutesToDaemon,
  launchBuiltinGhChatOnDaemon,
  type BuiltinGhDaemonChatDependencies,
  type BuiltinGhDaemonChatPlan,
} from '../daemon-builtin-gh-chat-route';
import { routeChatSendToDaemon } from '../daemon-chat-send-launch';

type Kind = 'merge_conflict' | 'review_comment_triage' | 'ci_check_fix';
type Platform = 'darwin' | 'linux' | 'win32';

const WINDOW_CALLER = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:7',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop' as const,
  grants: ['core.chat.read' as const, 'core.chat.write' as const],
};

const SKILL: Record<Kind, string> = {
  merge_conflict: '/builtin-gh:handle-merge-conflicts --push',
  review_comment_triage: '/builtin-gh:handle-pr-comments',
  ci_check_fix: '/builtin-gh:handle-pr-checks --auto',
};

function banner(kind: Kind): PersistedChatTab['messages'][number] {
  return {
    id: `msg-${kind}-banner`,
    role: 'system',
    blocks: [
      {
        type: 'builtin_gh_chat_info',
        kind,
        repoName: 'canopy',
        branchName: 'feature/x',
        timestamp: 1_700_000_000_000,
      },
    ],
    timestamp: 1_700_000_000_000,
  };
}

function plan(
  kind: Kind,
  overrides: Partial<BuiltinGhDaemonChatPlan> = {},
  tabOverrides: Partial<PersistedChatTab> = {},
): BuiltinGhDaemonChatPlan {
  const chatId = `chat-${kind}`;
  const userMessageId = `msg-${kind}-prompt`;
  return {
    projectId: 'project-1',
    worktreeId: 'worktree-1',
    chatId,
    userMessageId,
    promptText: SKILL[kind],
    turnSource: 'person',
    tab: {
      id: chatId,
      title: 'Fix failing CI checks in canopy',
      messages: [
        banner(kind),
        {
          id: userMessageId,
          role: 'user',
          blocks: [{ type: 'text', text: SKILL[kind] }],
          timestamp: 1_700_000_000_000,
        },
      ],
      createdAt: '2026-12-19T00:00:00.000Z',
      thinkingLevel: 'high',
      model: 'claude-sonnet-4-5',
      providerType: 'claude',
      executionHarness: 'claude',
      approvalMode: 'auto',
      pluginSelections: {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: [
          { marketplaceId: 'canopy-builtin', pluginName: 'builtin-gh' },
        ],
      },
      selectedRepoId: 'repo-a',
      ...tabOverrides,
    },
    ...overrides,
  };
}

interface Harness {
  deps: BuiltinGhDaemonChatDependencies;
  events: string[];
  create: jest.Mock;
  send: jest.Mock;
  launch: jest.Mock;
  notify: jest.Mock;
}

function harness(
  options: {
    caller?: BuiltinGhDaemonChatDependencies['caller'];
    platform?: Platform;
    window?: boolean;
    created?: string;
  } = {},
): Harness {
  const events: string[] = [];
  const create = jest.fn((params: { commandId: string }) => {
    events.push('create');
    return Promise.resolve({
      commandId: params.commandId,
      revision: 1,
      outcome: options.created ?? 'applied',
    });
  });
  const send = jest.fn((params: { messageId: string }) => {
    events.push('send');
    return Promise.resolve({
      commandId: 'c',
      revision: 2,
      outcome: 'applied',
      messageId: params.messageId,
      launchReceipt: { attemptRef: 'att-1', admissionGeneration: 1 },
    });
  });
  const launch = jest.fn(
    (_params: unknown, attempt: { markDispatched(): void }) => {
      events.push('launch');
      attempt.markDispatched();
      return Promise.resolve({
        disposition: 'accepted',
        attemptRef: 'att-1',
        admissionGeneration: 1,
        turnRunId: 'run-1',
        durableRevision: 2,
      });
    },
  );
  const notify = jest.fn(() => {
    events.push('notify');
  });
  const deps = {
    caller: 'caller' in options ? options.caller : WINDOW_CALLER,
    create,
    send,
    findWorkerRoot: () => Promise.resolve({ id: 'root-a' }),
    resolveCwd: () => '/host/only/worktree',
    approvalRevision: () => 3,
    route: () => 'daemon' as const,
    platform: () => options.platform ?? 'win32',
    writes: { launch },
    hasWindow: () => options.window ?? true,
    notifyTabStarted: notify,
  } as never as BuiltinGhDaemonChatDependencies;
  return { deps, events, create, send, launch, notify };
}

async function refusal(promise: Promise<unknown>): Promise<{
  kind: string;
  details?: Record<string, unknown>;
}> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(CanopyOperationError);
  return (error as CanopyOperationError).payload as never;
}

export function registerDaemonBuiltinGhChatRouteSuite(): void {
  describe('PR status bar chats on core-daemon (CAN-9912 L6 github:start-*)', () => {
    it.each([
      ['merge_conflict', 'darwin'],
      ['review_comment_triage', 'linux'],
      ['ci_check_fix', 'win32'],
    ] as const)(
      'a %s chat is created with its banner, announced, then sent and launched on %s, with no repo path in the create',
      async (kind, platform) => {
        const h = harness({ platform });
        const chat = plan(kind);
        await expect(
          launchBuiltinGhChatOnDaemon(chat, h.deps),
        ).resolves.toEqual({ chatId: chat.chatId });
        expect(h.events).toEqual(['create', 'notify', 'send', 'launch']);
        const commandId = `builtin-gh-create:${chat.chatId}`;
        expect(h.create).toHaveBeenCalledWith(
          {
            projectId: 'project-1',
            worktreeId: 'worktree-1',
            commandId,
            _meta: { idempotencyKey: commandId },
            action: {
              type: 'chat.create_tab',
              tabId: chat.chatId,
              seedTab: {
                id: chat.chatId,
                title: chat.tab.title,
                messages: [banner(kind)],
              },
              title: chat.tab.title,
              providerType: 'claude',
              model: 'claude-sonnet-4-5',
              modelConfig: { thinkingLevel: 'high' },
              approvalMode: 'auto',
              pluginSelections: chat.tab.pluginSelections,
              selectedRepoId: 'repo-a',
            },
          },
          { caller: WINDOW_CALLER, metadata: { idempotencyKey: commandId } },
        );
        expect(JSON.stringify(h.create.mock.calls)).not.toContain('/host/');
        expect(h.notify).toHaveBeenCalledWith(chat.tab);
        expect(h.send).toHaveBeenCalledWith(
          expect.objectContaining({
            scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
            chatId: chat.chatId,
            messageId: chat.userMessageId,
            text: SKILL[kind],
            initiationSource: 'hook',
            launchIntent: {
              cwdRootId: 'root-a',
              model: {
                selectedModelId: 'claude-sonnet-4-5',
                thinkingLevel: 'high',
                speed: null,
                contextWindow: null,
              },
              approval: { mode: 'auto', policyRevision: 3 },
              // CAN-9908 L2: a PR status bar send names no composer settings.
              mode: { planMode: null, codexProposalMode: null },
              capabilities: { deferredToolsAllowed: null },
              harness: { providerType: null, executionHarness: null },
              resume: false,
              reseed: false,
            },
          }),
          expect.objectContaining({ caller: WINDOW_CALLER }),
        );
        expect(h.launch).toHaveBeenCalledTimes(1);
      },
    );

    it('takes the daemon route only when both chat lifecycle and messaging route there', () => {
      expect(
        builtinGhChatRoutesToDaemon({
          route: () => 'daemon',
          platform: () => 'win32',
        }),
      ).toBe(true);
      expect(
        builtinGhChatRoutesToDaemon({
          route: () => 'in_process',
          platform: () => 'win32',
        }),
      ).toBe(false);
    });

    it('refuses an agent-started chat, a missing or remote caller, no window and an unservable provider typed, before any write', async () => {
      const cases: [Harness, BuiltinGhDaemonChatPlan, string][] = [
        [
          harness(),
          plan('ci_check_fix', { turnSource: 'agent' }),
          'turn_source_unwired',
        ],
        [
          harness({ caller: undefined }),
          plan('ci_check_fix'),
          'caller_unbound',
        ],
        [
          harness({
            caller: {
              ...WINDOW_CALLER,
              clientInstanceId: 'device-relay:phone',
            },
          }),
          plan('merge_conflict'),
          'caller_unbound',
        ],
        [
          harness({ window: false }),
          plan('ci_check_fix'),
          'window_unavailable',
        ],
        [
          harness(),
          plan('review_comment_triage', {}, { providerType: 'copilot' }),
          'create_fields_unserved',
        ],
        [
          harness(),
          plan('ci_check_fix', {}, { messages: [] }),
          'seed_unserved',
        ],
      ];
      for (const [h, chat, reason] of cases) {
        await expect(
          refusal(launchBuiltinGhChatOnDaemon(chat, h.deps)),
        ).resolves.toMatchObject({ details: { reason } });
        expect(h.events).toEqual([]);
      }
    });

    it('a refused create announces nothing and sends nothing', async () => {
      const h = harness({ created: 'rejected' });
      await expect(
        refusal(launchBuiltinGhChatOnDaemon(plan('ci_check_fix'), h.deps)),
      ).resolves.toMatchObject({
        kind: 'failed_precondition',
        details: { reason: 'create_refused', outcome: 'rejected' },
      });
      expect(h.events).toEqual(['create']);
    });

    it('the daemon chat lifecycle route serves a create seeded with exactly one source banner, and keeps every other seeded transcript in main', () => {
      const served = (messages: unknown): boolean => {
        const routed = parsedChatLifecycle('core.chat.create', {
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          commandId: 'c-1',
          _meta: { idempotencyKey: 'c-1' },
          action: {
            type: 'chat.create_tab',
            tabId: 'chat-1',
            seedTab: { id: 'chat-1', title: 'T', messages },
          },
        });
        return routed !== undefined && chatLifecycleActionServed(routed);
      };
      const one = banner('ci_check_fix');
      expect(served([])).toBe(true);
      expect(served([one])).toBe(true);
      expect(served([one, one])).toBe(false);
      expect(served([{ ...one, role: 'user' }])).toBe(false);
      expect(
        served([
          {
            ...one,
            blocks: [{ type: 'text', text: 'hello' }],
          },
        ]),
      ).toBe(false);
      expect(
        served([
          {
            ...one,
            blocks: [
              {
                type: 'builtin_gh_chat_info',
                kind: 'ci_check_fix',
                timestamp: 1,
                sdkSessionId: 'x',
              },
            ],
          },
        ]),
      ).toBe(false);
    });

    it('an untrusted composer send carrying initiationSource hook still refuses host_state_unwired', async () => {
      const h = harness();
      await expect(
        refusal(
          routeChatSendToDaemon(
            {
              projectId: 'project-1',
              worktreeId: 'worktree-1',
              chatId: 'chat-1',
              userMessageId: 'msg-1',
              text: '/builtin-gh:handle-pr-checks --auto',
              initiationSource: 'hook',
            },
            { ...h.deps, caller: () => WINDOW_CALLER },
          ),
        ),
      ).resolves.toMatchObject({
        kind: 'capability_unavailable',
        details: { reason: 'host_state_unwired' },
      });
      expect(h.send).not.toHaveBeenCalled();
    });

    it('wires the IPC caller in all three github:start-* handlers so the daemon route never fails caller_unbound', () => {
      const githubIpc = readFileSync(
        resolve(__dirname, '../../ipc/github.ts'),
        'utf8',
      );
      for (const [channel, launcher] of [
        [
          'githubStartMergeConflictResolution',
          'launchMergeConflictResolutionChat',
        ],
        ['githubStartPrCommentTriage', 'launchPrCommentTriageChat'],
        ['githubStartCiCheckFix', 'launchCiCheckFixChat'],
      ] as const) {
        const pattern = new RegExp(
          `IPC_CHANNELS\\.${channel}[\\s\\S]*?const caller = runtime\\.resolveCaller\\(event\\);[\\s\\S]*?return ${launcher}\\(\\{[\\s\\S]*?turnSource: 'person',[\\s\\S]*?caller,`,
        );
        expect(githubIpc).toMatch(pattern);
      }
    });
  });
}
