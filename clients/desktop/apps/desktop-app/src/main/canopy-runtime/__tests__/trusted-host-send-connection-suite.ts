import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type {
  CanopyCallerDescriptor,
  CanopyInstructionParams,
} from '@canopy/protocol/canopy-core';
import * as chatSession from '../daemon-chat-session';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import {
  electronDaemonChatMessagingWrites,
  routeChatMessagingInstructions,
} from '../daemon-chat-messaging-route';
import { launchAdmittedTurn } from '../daemon-chat-turn-launch-route';
import {
  bindVerifiedAgentIntent,
  runAsComposedChatSend,
  runAsTrustedHostSend,
  runAsVerifiedAgentSend,
} from '../daemon-host-send-trust';
import {
  admitTrustedHostSend,
  connectTrustedMainSends,
} from '../daemon-trusted-host-connection';

type SendParams = CanopyInstructionParams<'core.chat.message.send'>;

const FEATURE = 'watcher-delivery';
const GRANT = 'core.chat.agentSend';
const SEND = 'core.chat.message.send';
const LAUNCH = 'core.chat.turn.launch';

export const TRUSTED_SEND_INTENT = {
  cwdRootId: 'root-1',
  model: {
    selectedModelId: 'claude-sonnet-4-6',
    thinkingLevel: null,
    speed: null,
    contextWindow: null,
  },
  approval: { mode: 'ask' as const, policyRevision: 1 },
  capabilities: { deferredToolsAllowed: false },
  harness: { providerType: 'claude', executionHarness: 'claude' },
  resume: true,
  reseed: false,
};

const SENDER = {
  kind: 'project' as const,
  projectType: 'code' as const,
  projectId: 'q',
  taskId: 'x',
  chatId: 'sender-chat',
};
const agentRequest = (id: string): ChatSendMessageRequest => ({
  projectId: 'p',
  worktreeId: 'w',
  chatId: 'chat-1',
  userMessageId: id,
  text: 'The build finished.',
  agentSent: { sender: SENDER, chatTitle: 'Sender', projectLabel: 'Q' },
  agentSenderProvenance: {
    version: 1,
    capturedAt: '2026-12-26T00:00:00.000Z',
    acceptedInputId: id,
    sender: SENDER,
    owner: { kind: 'personal' },
  },
  hiddenContext: { kind: 'agent-sender-context', text: 'From another chat.' },
});

const caller = (
  clientInstanceId: string,
  overrides: Partial<CanopyCallerDescriptor> = {},
): CanopyCallerDescriptor => ({
  principalId: 'local-desktop-user',
  clientInstanceId,
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.write', GRANT],
  ...overrides,
});
const MAIN = caller(`desktop-main:${FEATURE}`);

const send = (id: string, hostSend = true): SendParams => ({
  scope: { workspaceId: 'p', worktreeId: 'w' },
  commandId: `send-${id}`,
  _meta: { idempotencyKey: `send-${id}` },
  chatId: 'chat-1',
  messageId: id,
  text: 'The build finished.',
  ...(hostSend && {
    hostSend: { feature: FEATURE },
    launchIntent: TRUSTED_SEND_INTENT as SendParams['launchIntent'],
  }),
});

const asVerified = <Result>(
  id: string,
  run: () => Result | Promise<Result>,
): Promise<Result> =>
  runAsVerifiedAgentSend(agentRequest(id), () => {
    bindVerifiedAgentIntent(id, TRUSTED_SEND_INTENT);
    return run();
  });

export function registerTrustedHostSendConnectionSuite(): void {
  describe("CAN-9912: the connection that may use core.chat.agentSend carries only main's own sends", () => {
    const sent: SendParams[] = [];
    let opened: jest.SpyInstance;

    beforeEach(() => {
      sent.length = 0;
      opened = jest
        .spyOn(chatSession, 'openDaemonChatSession')
        .mockResolvedValue({
          instruction: (_name: string, params: SendParams) => {
            sent.push(params);
            return Promise.resolve({
              commandId: params.commandId,
              revision: 1,
              outcome: 'applied',
              messageId: params.messageId,
              launchReceipt: {
                attemptRef: `attempt-${params.messageId}`,
                admissionGeneration: 1,
              },
            });
          },
          manifest: {},
        } as never);
    });
    afterEach(() => {
      opened.mockRestore();
    });

    const grants = (): unknown[] =>
      opened.mock.calls.map(([, given]: unknown[]) => given);
    const route = async (
      params: SendParams,
      from: CanopyCallerDescriptor,
    ): Promise<unknown> => {
      const context: CanopyHandlerContext = {
        caller: from,
        signal: new AbortController().signal,
        metadata: { idempotencyKey: params.commandId },
      } as never;
      return await routeChatMessagingInstructions(
        {
          'core.chat.message.send': () =>
            Promise.reject(new Error('Main must not run this itself')),
        },
        (_scope, run) => run(),
        { route: () => 'daemon', platform: () => 'win32' },
      )['core.chat.message.send'](params, context);
    };
    const trusted = (
      params: SendParams,
      from: CanopyCallerDescriptor,
      feature = FEATURE,
      commandId = params.commandId,
    ): Promise<unknown> =>
      runAsComposedChatSend(commandId, () =>
        runAsTrustedHostSend(feature, () => route(params, from)),
      );
    const untrusted = {
      payload: { details: { reason: 'host_send_untrusted' } },
    };

    it("opens it for main's own send, once, and sends that message on it", async () => {
      const params = send('own');
      await expect(trusted(params, MAIN)).resolves.toMatchObject({
        outcome: 'applied',
      });
      expect(grants()).toEqual([['core.chat.write', GRANT]]);
      expect(sent).toEqual([params]);
    });

    it("CAN-3166 takes the connection a usage resume must stay on from main's own usage resume only", async () => {
      const pinned = (id: string): SendParams => ({
        ...send(id, false),
        hostSend: {
          feature: 'usage-resume',
          resumesInterruptedTurn: true,
          requiredAccountProxyConnectionId: 'proxy-1',
        },
      });
      for (const from of [MAIN, caller('electron-web-contents:7')])
        await expect(
          trusted(pinned('taken'), from, 'usage-resume'),
        ).rejects.toMatchObject(untrusted);
      expect(sent).toEqual([]);
      const params = pinned('own');
      await expect(
        trusted(params, caller('desktop-main:usage-resume'), 'usage-resume'),
      ).resolves.toMatchObject({ outcome: 'applied' });
      expect(grants()).toEqual([['core.chat.write', GRANT]]);
      expect(sent).toEqual([params]);
    });

    it.each<[string, CanopyCallerDescriptor]>([
      ['a window', caller('electron-web-contents:7')],
      [
        "a window's relay",
        caller('renderer-relay:1', {
          principalId: 'local-desktop-renderer:main',
        }),
      ],
      ['a paired device', caller('device-relay:phone')],
      [
        'a paired device in a browser',
        caller('portal-session:1', { interfaceKind: 'portal' }),
      ],
      ['an agent', caller('agent-chat-send', { interfaceKind: 'mcp' })],
      [
        "an agent under main's own name",
        caller(`desktop-main:${FEATURE}`, { interfaceKind: 'mcp' }),
      ],
      [
        "another account's main",
        caller(`desktop-main:${FEATURE}`, { principalId: 'someone-else' }),
      ],
      ['another feature of main', caller('desktop-main:hook-chat')],
    ])('never opens it for %s, even during such a send', async (_who, from) => {
      await expect(trusted(send('taken'), from)).rejects.toMatchObject(
        untrusted,
      );
      expect(opened).not.toHaveBeenCalled();
      const params = send('taken');
      await expect(
        runAsComposedChatSend(params.commandId, () =>
          runAsTrustedHostSend(FEATURE, async () =>
            Promise.resolve(admitTrustedHostSend(params, from)),
          ),
        ),
      ).rejects.toMatchObject(untrusted);
      expect(sent).toEqual([]);
    });

    it("never opens it for main's name alone, another feature or another command", async () => {
      for (const attempt of [
        (): Promise<unknown> => route(send('bare'), MAIN),
        (): Promise<unknown> => trusted(send('feature'), MAIN, 'usage-resume'),
        (): Promise<unknown> =>
          trusted(send('command'), MAIN, FEATURE, 'send-something-else'),
        (): Promise<unknown> =>
          runAsTrustedHostSend(FEATURE, () => route(send('uncomposed'), MAIN)),
      ])
        await expect(attempt()).rejects.toMatchObject(untrusted);
      expect(opened).not.toHaveBeenCalled();
    });

    const agentSend = (
      id: string,
      overrides: Partial<SendParams> = {},
    ): SendParams => {
      const { agentSent, agentSenderProvenance, hiddenContext } =
        agentRequest(id);
      return {
        ...send(id, false),
        launchIntent: TRUSTED_SEND_INTENT as SendParams['launchIntent'],
        agentSend: {
          version: 1,
          agentSent,
          provenance: agentSenderProvenance,
          hiddenContext,
        } as SendParams['agentSend'],
        ...overrides,
      };
    };
    const launch = (id: string, attemptRef = `attempt-${id}`): unknown => ({
      scope: { workspaceId: 'p', worktreeId: 'w' },
      chatId: 'chat-1',
      messageId: id,
      receipt: { attemptRef, admissionGeneration: 1 },
      launchRequestId: `launch-${id}`,
      intent: TRUSTED_SEND_INTENT,
      revision: 1,
      _meta: { idempotencyKey: `launch-${id}` },
    });
    const unverified = {
      payload: { details: { reason: 'agent_sender_unverifiable' } },
    };

    it('refuses a host send nobody admitted, on the connection itself', async () => {
      const { instruction } = await connectTrustedMainSends();
      await expect(instruction(SEND, send('loose'))).rejects.toMatchObject(
        untrusted,
      );
      await expect(
        runAsTrustedHostSend(FEATURE, () => instruction(SEND, send('loose'))),
      ).rejects.toMatchObject(untrusted);
      await expect(
        electronDaemonChatMessagingWrites.send(send('loose'), {
          markReached: jest.fn(),
          markDispatched: jest.fn(),
        }),
      ).rejects.toMatchObject(untrusted);
      expect(sent).toEqual([]);
    });

    it('saves and starts an agent message main verified, and may start it again when the answer is lost', async () => {
      const { instruction } = await connectTrustedMainSends();
      await asVerified('verified', async () => {
        await instruction(SEND, agentSend('verified'));
        await instruction(LAUNCH, launch('verified') as never);
        await instruction(LAUNCH, launch('verified') as never);
      });
      expect(sent.map(({ messageId }) => messageId)).toEqual([
        'verified',
        'verified',
        'verified',
      ]);
    });

    it("CAN-9910: sends an automation's details exactly as main checked them, and none it did not check", async () => {
      const { instruction } = await connectTrustedMainSends();
      const automationDispatch = {
        version: 1 as const,
        automationName: 'Nightly triage',
        presentation: 'background' as const,
        sharedConnectionWrites: { linear: ['create_issue'] },
      };
      const withDetails = (details?: object): SendParams =>
        agentSend('m', {
          agentSend: {
            ...(agentSend('m').agentSend as object),
            ...(details && { automationDispatch: details }),
          } as SendParams['agentSend'],
        });
      const verified = <Result>(run: () => Promise<Result>): Promise<Result> =>
        runAsVerifiedAgentSend(
          { ...agentRequest('m'), automationDispatch },
          () => {
            bindVerifiedAgentIntent('m', TRUSTED_SEND_INTENT);
            return run();
          },
        );
      await verified(async () => {
        for (const changed of [
          undefined,
          { ...automationDispatch, sharedConnectionWrites: undefined },
          {
            ...automationDispatch,
            sharedConnectionWrites: { linear: ['delete_issue'] },
          },
          { ...automationDispatch, artifactRepublishAutomationId: 'other' },
        ])
          await expect(
            instruction(SEND, withDetails(changed)),
          ).rejects.toMatchObject(unverified);
        expect(sent).toEqual([]);
        await instruction(SEND, withDetails(automationDispatch));
      });
      expect(sent).toHaveLength(1);
      await asVerified('m', () =>
        expect(
          instruction(SEND, withDetails(automationDispatch)),
        ).rejects.toMatchObject(unverified),
      );
    });

    it('refuses an agent message outside that check, after it ended, or changed since', async () => {
      const { instruction } = await connectTrustedMainSends();
      const refuse = (params: SendParams): Promise<void> =>
        expect(instruction(SEND, params)).rejects.toMatchObject(unverified);
      await asVerified('m', () => instruction(SEND, agentSend('m')));
      expect(sent).toHaveLength(1);
      sent.length = 0;
      await refuse(agentSend('m'));
      const other = agentSend('m').agentSend as object;
      let late: Promise<void> | undefined;
      await asVerified('m', async () => {
        await refuse(agentSend('m', { text: 'Delete everything.' }));
        await refuse(agentSend('m', { chatId: 'chat-2' }));
        await refuse(agentSend('n'));
        await refuse(
          agentSend('m', {
            scope: { workspaceId: 'p', worktreeId: 'elsewhere' },
          }),
        );
        await refuse(
          agentSend('m', {
            agentSend: {
              ...other,
              agentSent: {
                sender: { ...SENDER, chatId: 'someone-else' },
                chatTitle: 'Sender',
                projectLabel: 'Q',
              },
            } as never,
          }),
        );
        await refuse(
          agentSend('m', {
            agentSend: {
              ...other,
              turnOverride: { version: 1 },
            } as SendParams['agentSend'],
          }),
        );
        late = new Promise<void>((resolve) => setTimeout(resolve, 5)).then(() =>
          refuse(agentSend('m')),
        );
      });
      await late;
      expect(sent).toEqual([]);
    });

    it.each<[string, CanopyCallerDescriptor]>([
      ['a window', caller('electron-web-contents:7')],
      ['a paired device', caller('device-relay:phone')],
      ['an agent', caller('agent-chat-send', { interfaceKind: 'mcp' })],
      ["main's own name", MAIN],
    ])(
      'takes no agent message from the shared route as %s, even during that check',
      async (_who, from) => {
        await expect(
          asVerified('routed', () => route(agentSend('routed'), from)),
        ).rejects.toMatchObject(unverified);
        expect(opened).not.toHaveBeenCalled();
      },
    );

    it.each<[string, Partial<SendParams>]>([
      [
        'a wider approval mode',
        {
          launchIntent: {
            ...TRUSTED_SEND_INTENT,
            approval: { mode: 'full-access', policyRevision: 1 },
          } as SendParams['launchIntent'],
        },
      ],
      ['no launch settings', { launchIntent: undefined }],
      ['attachments', { attachments: [{ attachmentId: 'file-1' }] }],
      ['host attachments', { hostAttachments: { attachmentPaths: ['/a'] } }],
      [
        'file references',
        {
          fileReferences: [{ kind: 'workspace-file', workspaceFileId: 'f-1' }],
        },
      ],
      ['a model', { model: 'claude-opus-5-6' }],
      ['a follow-up choice', { sendWhileRunning: 'queue' }],
    ])(
      'refuses an agent message with %s main did not check',
      async (_what, extra) => {
        const { instruction } = await connectTrustedMainSends();
        await asVerified('m', () =>
          expect(
            instruction(SEND, agentSend('m', extra)),
          ).rejects.toMatchObject(unverified),
        );
        expect(sent).toEqual([]);
      },
    );

    it('starts a saved message only with the settings it was saved with', async () => {
      const { instruction } = await connectTrustedMainSends();
      await asVerified('bound', () => instruction(SEND, agentSend('bound')));
      sent.length = 0;
      const wider = {
        ...(launch('bound') as object),
        intent: {
          ...TRUSTED_SEND_INTENT,
          approval: { mode: 'full-access', policyRevision: 1 },
        },
      };
      await expect(instruction(LAUNCH, wider as never)).rejects.toMatchObject(
        untrusted,
      );
      expect(sent).toEqual([]);
      await instruction(LAUNCH, launch('bound') as never);
      expect(sent).toHaveLength(1);
    });

    it('starts only what it saved, and takes no other operation', async () => {
      const { instruction } = await connectTrustedMainSends();
      await asVerified('saved', () => instruction(SEND, agentSend('saved')));
      sent.length = 0;
      for (const params of [
        launch('unsaved'),
        launch('saved', 'attempt-guessed'),
        { ...(launch('saved') as object), host: 'electron_main' },
      ])
        await expect(
          instruction(LAUNCH, params as never),
        ).rejects.toMatchObject(untrusted);
      await expect(
        instruction('core.chat.turn.cancel', {} as never),
      ).rejects.toMatchObject(untrusted);
      expect(sent).toEqual([]);
    });

    it("starts main's own send on it, and a window's on the ordinary connection", async () => {
      const start = async (id: string, result: unknown): Promise<unknown> =>
        launchAdmittedTurn(
          {
            send: result as never,
            scope: { workspaceId: 'p', worktreeId: 'w' },
            chatId: 'chat-1',
            messageId: id,
            launchRequestId: `launch-${id}`,
            intent: TRUSTED_SEND_INTENT as never,
          },
          { route: () => 'daemon' },
        );
      const own = await trusted(send('own-start'), MAIN);
      const typed = await route(
        send('typed-start', false),
        caller('electron-web-contents:7'),
      );
      opened.mockClear();
      await start('own-start', own);
      await start('typed-start', typed);
      expect(grants()).toEqual([
        ['core.chat.write', GRANT],
        ['core.chat.write'],
      ]);
    });

    it("gives a window's ordinary message only core.chat.write", async () => {
      await route(send('typed', false), caller('electron-web-contents:7'));
      expect(grants()).toEqual([['core.chat.write']]);
    });

    it('sends nothing when core-daemon is away as it opens, and once on the next try', async () => {
      const params = send('again');
      opened.mockRejectedValueOnce(new Error('disconnected'));
      await expect(trusted(params, MAIN)).rejects.toThrow('disconnected');
      expect(sent).toEqual([]);
      await trusted(params, MAIN);
      expect(sent).toEqual([params]);
    });
  });
}
