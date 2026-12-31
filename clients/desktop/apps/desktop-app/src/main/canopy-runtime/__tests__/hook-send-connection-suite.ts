import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TOOLS_ON_GAPS } from '@canopy/core-runtime/node/agent/tools-on-turns';
import { BUILTIN_PLUGIN_MARKETPLACE_ID } from '@canopy/execution-engine/types/plugins';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import {
  BOT_MODE_ORIGINS_FLOOR,
  NO_BOT_MODE_ORIGINS,
} from '@canopy/protocol/bots/bot-mode-origins';
import {
  CoreChatMessageSendParamsSchema,
  type CanopyCallerDescriptor,
  type CanopyInstructionParams,
} from '@canopy/protocol/canopy-core';
import { storeHookTerminalPrompt } from '../../lib/main-prompt-terminal';
import { PICKED_ROUTE } from '../chat-send-route-facts';
import { launchBuiltinGhChatOnDaemon } from '../daemon-builtin-gh-chat-route';
import { routeChatMessagingInstructions } from '../daemon-chat-messaging-route';
import { routeChatSendToDaemon } from '../daemon-chat-send-launch';
import * as chatSession from '../daemon-chat-session';
import {
  runAsComposedChatSend,
  runAsTrustedHostSend,
} from '../daemon-host-send-trust';
import { admitTrustedHostSend } from '../daemon-trusted-host-connection';
import * as runtimeAccess from '../desktop-runtime-access';
import { TRUSTED_SEND_INTENT } from './trusted-host-send-connection-suite';

type SendParams = CanopyInstructionParams<'core.chat.message.send'>;
interface SendOptions {
  readonly caller: CanopyCallerDescriptor;
  readonly metadata: { readonly idempotencyKey: string };
}

const SEND = 'core.chat.message.send';
const LAUNCH = 'core.chat.turn.launch';
const TRUSTED = ['core.chat.write', 'core.chat.agentSend'];
const SCOPE = { workspaceId: 'p', worktreeId: 'w' };

const NO_BOT_HOOK = {
  feature: 'hook-chat',
  initiationSource: 'hook',
  botModeOrigins: NO_BOT_MODE_ORIGINS,
};

const caller = (
  clientInstanceId: string,
  overrides: Partial<CanopyCallerDescriptor> = {},
): CanopyCallerDescriptor => ({
  principalId: 'local-desktop-user',
  clientInstanceId,
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.write'],
  ...overrides,
});
const HOOK = caller('desktop-main:hook-chat');
const WINDOW = caller('electron-web-contents:7');

const hookSend = (extra: object = {}): SendParams =>
  ({
    scope: SCOPE,
    commandId: 'send-m-1',
    _meta: { idempotencyKey: 'send-m-1' },
    chatId: 'chat-1',
    messageId: 'm-1',
    text: 'Review the change.',
    hostSend: { feature: 'hook-chat', initiationSource: 'hook' },
    launchIntent: TRUSTED_SEND_INTENT,
    ...extra,
  }) as never;

const terminalSend = (extra: object = {}): SendParams =>
  hookSend({
    hostSend: undefined,
    launchIntent: undefined,
    origin: { kind: 'terminalInitialPrompt' },
    initiationSource: 'hook',
    ...extra,
  });

export function registerHookSendConnectionSuite(): void {
  describe('CAN-9912: only main itself starts a chat as a hook, on the checked connection', () => {
    const calls: { operation: string; params: SendParams }[] = [];
    let opened: jest.SpyInstance;
    let loses: string | undefined;
    const stored = new Map<string, string>();
    const runs: string[] = [];

    beforeEach(() => {
      calls.length = 0;
      runs.length = 0;
      stored.clear();
      loses = undefined;
      opened = jest
        .spyOn(chatSession, 'openDaemonChatSession')
        .mockResolvedValue({
          instruction: (operation: string, params: SendParams) => {
            calls.push({ operation, params });
            if (operation === LAUNCH && !runs.includes(params.messageId))
              runs.push(params.messageId);
            const known = stored.get(params.commandId);
            const wire = JSON.stringify(params);
            if (operation === SEND && known === undefined)
              stored.set(params.commandId, wire);
            if (loses === operation) {
              loses = undefined;
              return Promise.reject(new Error('The connection closed.'));
            }
            return Promise.resolve(
              operation === LAUNCH
                ? { disposition: 'accepted', turnRunId: 'run-1' }
                : {
                    commandId: params.commandId,
                    revision: 1,
                    outcome:
                      known === undefined
                        ? 'applied'
                        : known === wire
                          ? 'already_applied'
                          : 'conflict',
                    messageId: params.messageId,
                    launchReceipt: {
                      attemptRef: `attempt-${params.messageId}`,
                      admissionGeneration: 1,
                    },
                  },
            );
          },
          manifest: {},
        } as never);
      jest.spyOn(runtimeAccess, 'getDesktopCanopyRuntime').mockReturnValue({
        instruction: (
          _name: string,
          params: SendParams,
          options: SendOptions,
        ) => route(params, options),
      } as never);
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    const route = async (
      params: SendParams,
      { caller: from, metadata }: SendOptions,
    ): Promise<never> => {
      const context: CanopyHandlerContext = {
        caller: from,
        signal: new AbortController().signal,
        metadata,
      } as never;
      return (await routeChatMessagingInstructions(
        {
          'core.chat.message.send': () =>
            Promise.reject(new Error('Main must not run this itself')),
        },
        (_scope, run) => run(),
        { route: () => 'daemon', platform: () => 'win32' },
      )['core.chat.message.send'](params, context)) as never;
    };
    const grants = (): unknown[] =>
      opened.mock.calls
        .map(([, given]: unknown[]) => given)
        .filter((given) => JSON.stringify(given) !== '["core.chat.read"]');
    const deps = {
      send: route,
      findWorkerRoot: (): Promise<{ id: string }> =>
        Promise.resolve({ id: 'root-1' }),
      resolveCwd: (): string => '/repo',
      approvalRevision: (): number => 1,
      route: () => 'daemon' as const,
      platform: () => 'win32' as const,
      servesBilling: (): Promise<boolean> => Promise.resolve(true),
    };
    const startHookChat = (verified = false): Promise<unknown> =>
      routeChatSendToDaemon(
        {
          projectId: 'p',
          worktreeId: 'w',
          chatId: 'chat-1',
          userMessageId: 'm-1',
          text: 'Review the change.',
          model: 'claude-sonnet-4-6',
          approvalMode: 'ask',
          deferredToolsAllowed: verified,
          initiationSource: 'hook',
          ...(verified && { botModeOrigins: NO_BOT_MODE_ORIGINS }),
        },
        {
          ...deps,
          caller: () => HOOK,
          trustedHostSend: { feature: 'hook-chat', initiator: 'local' },
        },
      );
    const refused = { payload: { details: { reason: 'host_send_untrusted' } } };
    const admitted = (
      params: SendParams,
      from = HOOK,
      built: SendParams | undefined = params,
    ): Promise<unknown> =>
      runAsComposedChatSend(params.commandId, () =>
        runAsTrustedHostSend(
          'hook-chat',
          () =>
            route(params, {
              caller: from,
              metadata: { idempotencyKey: params.commandId },
            }),
          built,
        ),
      );

    it('starts a hook chat once, as its own feature', async () => {
      await expect(startHookChat()).resolves.toBeDefined();
      expect(grants()).toEqual([TRUSTED, TRUSTED]);
      expect(calls.map(({ operation }) => operation)).toEqual([SEND, LAUNCH]);
      expect(calls[0]?.params).toMatchObject({
        messageId: 'm-1',
        hostSend: { feature: 'hook-chat', initiationSource: 'hook' },
        launchIntent: {
          approval: { mode: 'ask' },
          capabilities: { deferredToolsAllowed: false },
          billing: { from: 'no_composer', sender: 'hook-chat' },
        },
      });
      expect(calls[0]?.params).not.toHaveProperty('initiationSource');
    });

    it('preserves the empty origin list and tools on a verified hook send', async () => {
      await expect(startHookChat(true)).resolves.toBeDefined();
      expect(calls.map(({ operation }) => operation)).toEqual([SEND, LAUNCH]);
      expect(calls[0]?.params).toMatchObject({
        hostSend: {
          feature: 'hook-chat',
          initiationSource: 'hook',
          botModeOrigins: [],
        },
        launchIntent: {
          capabilities: { deferredToolsAllowed: true },
          billing: { from: 'no_composer', sender: 'hook-chat' },
        },
      });
    });

    it('starts a GitHub chat once, as its own feature', async () => {
      const tab = {
        id: 'chat-1',
        title: 'Fix CI',
        createdAt: '2026-12-26T00:00:00.000Z',
        messages: [
          {
            id: 'banner',
            role: 'system',
            timestamp: 1,
            blocks: [
              { type: 'hook_info', triggerName: 'CI fix', timestamp: 1 },
            ],
          },
        ],
        model: 'claude-sonnet-4-6',
        approvalMode: 'ask',
      } satisfies PersistedChatTab;
      await expect(
        launchBuiltinGhChatOnDaemon(
          {
            projectId: 'p',
            worktreeId: 'w',
            chatId: 'chat-1',
            userMessageId: 'm-1',
            tab,
            promptText: 'Fix the failing check.',
            turnSource: 'person',
            botModeOrigins: NO_BOT_MODE_ORIGINS,
            routeFacts: { [PICKED_ROUTE]: 'daemon' },
          },
          {
            ...deps,
            caller: WINDOW,
            create: ({ commandId }) =>
              Promise.resolve({ commandId, outcome: 'applied', revision: 1 }),
            hasWindow: () => true,
            notifyTabStarted: () => undefined,
            sendMainHosted: () => Promise.reject(new Error('Not in main')),
            admitMainHosted: () => Promise.reject(new Error('Not in main')),
            notifyFailed: () => undefined,
          },
        ),
      ).resolves.toEqual({ chatId: 'chat-1' });
      expect(grants()).toEqual([TRUSTED, TRUSTED]);
      expect(calls[0]?.params).toMatchObject({
        text: 'Fix the failing check.',
        hostSend: {
          feature: 'builtin-gh-chat',
          initiationSource: 'hook',
          botModeOrigins: [],
        },
        launchIntent: {
          capabilities: { deferredToolsAllowed: true },
          billing: { from: 'no_composer', sender: 'builtin-gh-chat' },
        },
      });
      expect(runs).toEqual(['m-1']);
    });

    it('starts a merge or CI chat once through the trusted connection when shared gaps close', async () => {
      const root = mkdtempSync(join(tmpdir(), 'gh-chat-'));
      jest.replaceProperty(TOOLS_ON_GAPS, 'claude', {
        everyChat: [],
      });
      jest
        .spyOn(
          await import('../../services/chat-state-construction-gate'),
          'isChatStateConstructionAdmitted',
        )
        .mockReturnValue(false);
      jest
        .spyOn(await import('../../lib/paths'), 'getDataDir')
        .mockReturnValue(root);
      jest
        .spyOn(
          await import('../daemon-chat-hosted-turn-settings'),
          'readHostedTurnSettings',
        )
        .mockResolvedValue({ status: 'missing' });
      jest
        .spyOn(await import('../electron-daemon-owner'), 'unservedTurnBilling')
        .mockResolvedValue(undefined);
      const picks = jest
        .spyOn(
          await import('../daemon-turn-capabilities'),
          'capabilitiesForDaemonTurn',
        )
        .mockResolvedValue({ skills: [], plugins: [], unprepared: [] });
      const { builtinGhChatRouteFacts } =
        await import('../../lib/builtin-gh-chat');
      const tab = {
        id: 'chat-1',
        title: 'Fix CI',
        providerType: 'claude',
        executionHarness: 'claude',
        pluginSelections: {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [
            {
              marketplaceId: BUILTIN_PLUGIN_MARKETPLACE_ID,
              pluginName: 'builtin-gh',
            },
          ],
        },
        createdAt: '2026-12-26T00:00:00.000Z',
        messages: [
          {
            id: 'banner',
            role: 'system',
            timestamp: 1,
            blocks: [
              {
                type: 'builtin_gh_chat_info',
                kind: 'ci_check_fix',
                timestamp: 1,
              },
            ],
          },
        ],
        model: 'claude-sonnet-4-6',
        approvalMode: 'ask',
      } satisfies PersistedChatTab;
      try {
        await expect(
          launchBuiltinGhChatOnDaemon(
            {
              projectId: 'p',
              worktreeId: 'w',
              chatId: 'chat-1',
              userMessageId: 'm-1',
              tab,
              promptText: 'Fix the failing check.',
              turnSource: 'person',
              botModeOrigins: NO_BOT_MODE_ORIGINS,
              routeFacts: await builtinGhChatRouteFacts(
                {
                  projectId: 'p',
                  worktreeId: 'w',
                  botModeOrigins: NO_BOT_MODE_ORIGINS,
                },
                {
                  chatId: tab.id,
                  userMessageId: 'm-1',
                  tab,
                  promptText: 'Fix the failing check.',
                },
              ),
            },
            {
              ...deps,
              caller: WINDOW,
              create: () =>
                Promise.resolve({ outcome: 'applied', revision: 1 } as never),
              hasWindow: () => true,
              notifyTabStarted: () => undefined,
              sendMainHosted: () => Promise.reject(new Error('Not in main')),
              admitMainHosted: () => Promise.reject(new Error('Not in main')),
              notifyFailed: () => undefined,
            },
          ),
        ).resolves.toEqual({ chatId: 'chat-1' });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
      expect(picks).toHaveBeenCalledWith(
        expect.objectContaining({ selections: tab.pluginSelections }),
        expect.anything(),
        undefined,
        false,
        'claude',
        true,
      );
      expect(calls.map(({ operation }) => operation)).toEqual([SEND, LAUNCH]);
      expect(grants()).toEqual([TRUSTED, TRUSTED]);
      expect(calls[0]?.params).toMatchObject({
        text: 'Fix the failing check.',
        hostSend: {
          feature: 'builtin-gh-chat',
          initiationSource: 'hook',
          botModeOrigins: [],
        },
        launchIntent: {
          capabilities: { deferredToolsAllowed: true },
          billing: { from: 'no_composer', sender: 'builtin-gh-chat' },
        },
      });
      expect(runs).toEqual(['m-1']);
    });

    it('saves the prompt of a hook chat that opens in the terminal, with its files', async () => {
      const fileReferences = [
        { absolutePath: '/repo/a.ts', displayPath: 'a.ts' },
      ] as never;
      await expect(
        storeHookTerminalPrompt({
          projectId: 'p',
          worktreeId: 'w',
          tab: { id: 'chat-1' },
          userMessageId: 'm-1',
          text: 'Review the change.',
          fileReferences,
          caller: HOOK,
        } as never),
      ).resolves.toBe('stored');
      expect(grants()).toEqual([TRUSTED]);
      expect(calls[0]?.params).toMatchObject({
        origin: { kind: 'terminalInitialPrompt' },
        initiationSource: 'hook',
        hostAttachments: { fileReferences },
      });
    });

    it.each<[string, CanopyCallerDescriptor]>([
      ['a window', WINDOW],
      ['a paired device', caller('device-relay:phone')],
      ['an agent', caller('agent-chat-send', { interfaceKind: 'mcp' })],
      ['another feature of the app', caller('desktop-main:usage-resume')],
      ["the hook's name alone", HOOK],
    ])('refuses the bare label from %s', async (_who, from) => {
      for (const params of [
        hookSend({ hostSend: undefined, initiationSource: 'hook' }),
        terminalSend(),
        hookSend(),
      ])
        await expect(
          route(params, {
            caller: from,
            metadata: { idempotencyKey: params.commandId },
          }),
        ).rejects.toMatchObject(refused);
      expect(opened).not.toHaveBeenCalled();
    });

    it.each<[string, CanopyCallerDescriptor]>([
      ['a window', WINDOW],
      ['an agent', caller('agent-chat-send', { interfaceKind: 'mcp' })],
    ])('refuses %s even while main starts that hook', async (_who, from) => {
      for (const params of [hookSend(), terminalSend()])
        await expect(admitted(params, from)).rejects.toMatchObject(refused);
      expect(opened).not.toHaveBeenCalled();
    });

    it('refuses the bare label from main too, except for a terminal prompt', async () => {
      await expect(
        admitted(hookSend({ hostSend: undefined, initiationSource: 'hook' })),
      ).rejects.toMatchObject(refused);
      await expect(admitted(terminalSend())).resolves.toMatchObject({
        outcome: 'applied',
      });
    });

    it('takes a hook send that main says has no Bot behind it', async () => {
      await expect(
        admitted(hookSend({ hostSend: NO_BOT_HOOK })),
      ).resolves.toMatchObject({ outcome: 'applied' });
      expect(calls[0]?.params.hostSend).toEqual(NO_BOT_HOOK);
    });

    it('refuses a hook send main kept no record of', async () => {
      const params = hookSend();
      await expect(
        runAsComposedChatSend(params.commandId, () =>
          runAsTrustedHostSend('hook-chat', async () =>
            Promise.resolve(admitTrustedHostSend(params, HOOK)),
          ),
        ),
      ).rejects.toMatchObject(refused);
    });

    it.each<[string, object]>([
      ['scope', { scope: { ...SCOPE, worktreeId: 'other' } }],
      ['_meta', { _meta: { idempotencyKey: 'send-m-1', traceparent: 'x' } }],
      ['chatId', { chatId: 'chat-2' }],
      ['messageId', { messageId: 'm-2' }],
      ['text', { text: 'Delete everything.' }],
      ['hostSend', { hostSend: { feature: 'hook-chat' } }],
      ['hostSend.botModeOrigins', { hostSend: NO_BOT_HOOK }],
      ...Object.entries({
        cwdRootId: 'root-2',
        model: { ...TRUSTED_SEND_INTENT.model, selectedModelId: 'other' },
        approval: { mode: 'full-access', policyRevision: 1 },
        capabilities: { deferredToolsAllowed: true },
        harness: { providerType: 'codex', executionHarness: 'codex' },
        resume: false,
        billing: { from: 'no_composer', sender: 'usage-resume' },
      }).map(([field, value]): [string, object] => [
        `launchIntent.${field}`,
        { launchIntent: { ...TRUSTED_SEND_INTENT, [field]: value } },
      ]),
    ])('refuses a hook send whose %s changed', async (_field, change) => {
      await expect(
        admitted(hookSend(change), HOOK, hookSend()),
      ).rejects.toMatchObject(refused);
      expect(calls).toEqual([]);
    });

    const HOOK_FIELDS = [
      'scope',
      'commandId',
      '_meta',
      'chatId',
      'messageId',
      'text',
      'hostSend',
      'launchIntent',
    ];
    it.each(
      Object.keys(CoreChatMessageSendParamsSchema.shape).filter(
        (field) => !HOOK_FIELDS.includes(field),
      ),
    )(
      'refuses a hook send that sets %s, even as main built it',
      async (field) => {
        const valid: Record<string, unknown> = {
          sendWhileRunning: 'queue',
          hostAttachments: {
            fileReferences: [
              { absolutePath: '/repo/a.ts', displayPath: 'a.ts' },
            ],
          },
          pendingSystemInstructionIds: ['i-1'],
          mainClaims: true,
          mainHosted: true,
          expectedRevision: 1,
        };
        await expect(
          admitted(hookSend({ [field]: valid[field] ?? true })),
        ).rejects.toBeInstanceOf(Error);
        expect(calls).toEqual([]);
      },
    );

    it.each<[string, object]>([
      ['botModeOrigins', { botModeOrigins: ['bot_1'] }],
      ['unreadable botModeOrigins', { botModeOrigins: BOT_MODE_ORIGINS_FLOOR }],
      [
        'hiddenContext',
        { hiddenContext: { kind: 'canopy-watcher-event', text: 'x' } },
      ],
      ['managedDelegationDeliveryId', { managedDelegationDeliveryId: 'd' }],
      ['resumesInterruptedTurn', { resumesInterruptedTurn: true }],
    ])('refuses a hook send that also names %s', async (_fact, fact) => {
      await expect(
        admitted(
          hookSend({
            hostSend: {
              feature: 'hook-chat',
              initiationSource: 'hook',
              ...fact,
            },
          }),
        ),
      ).rejects.toMatchObject(refused);
      expect(calls).toEqual([]);
    });

    it.each([SEND, LAUNCH])(
      'keeps the same message and runs it once when core-daemon goes away during %s',
      async (operation) => {
        loses = operation;
        await expect(startHookChat()).rejects.toThrow();
        await expect(startHookChat()).resolves.toBeDefined();
        const saves = calls.filter((call) => call.operation === SEND);
        expect(new Set(saves.map(({ params }) => params.commandId)).size).toBe(
          1,
        );
        expect(new Set(saves.map(({ params }) => params.messageId))).toEqual(
          new Set(['m-1']),
        );
        expect(stored.size).toBe(1);
        expect(runs).toEqual(['m-1']);
      },
    );
  });
}
