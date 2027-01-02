import {
  ChatDraftOwnerProvider,
  dropChatDrafts,
} from '@/lib/remote-control/chat-drafts';
import { act, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { WEB_BRANDS } from '@canopy/brand/web';
import { BrandProvider } from '@/components/brand-provider';
import {
  requestChatComposerText,
  type CanopyClient,
  type ShellCommandReceipt,
} from '@canopy/app-core';
import { RemoteTransportDisconnectedError } from '@canopy/protocol/remote-control';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import { useAttachedRemoteClient } from '@/components/chat/use-attached-remote-client';
import { dispatchRemoteShellCommand } from '@/lib/canopy-client/remote-shell-commands';
import { createWorkspacesCanopyClient } from '@/lib/canopy-client/workspaces-canopy-client';
import { DirectComposerProvider } from '../chat/direct-composer-client';
import { RemoteControlAppAdvisorChat } from '../remote-control-app-advisor-chat';
import { RemoteControlChatView } from '../remote-control-chat-view';
import type { RemoteControlCommandResult } from '../remote-control-panel-stub';
import type * as SharedChatPanelModule from '../remote-control-shared-chat-panel';
import {
  emptyRemoteControlShellState,
  type RemoteControlSessionShellState,
} from '../remote-control-types';

type SharedChatPanel =
  typeof SharedChatPanelModule.RemoteControlSharedChatPanel;
type PanelProps = Parameters<SharedChatPanel>[0];

interface ReturnedSendsHost {
  readonly SharedChatPanel: SharedChatPanel;
  readonly fakeClient: () => CanopyClient;
  readonly panel: () => PanelProps | undefined;
}

interface Command {
  readonly type: string;
  readonly payload: unknown;
}

const FIRST = 'the first one';
const SECOND = 'a follow-up';
const SINCE = 'typed since';
const REFUSED = 'The computer refused this message.';
const FILE = 'plan.txt';
const LIMIT = 60_000;
const WORKTREE = {
  kind: 'worktree',
  workspaceLocalId: 'project',
  worktreeLocalId: 'worktree',
} as const;
const PROVISIONAL = 'pending-worktree';

const settle = (work: () => void = () => undefined): Promise<void> =>
  act(async () => {
    work();
    for (let turn = 0; turn < 20; turn += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
  });

const times = (whole: string, part: string): number =>
  whole.split(part).length - 1;

export function registerReturnedSendsSuite({
  SharedChatPanel,
  fakeClient,
  panel,
}: ReturnedSendsHost): void {
  describe('a refused message comes back to the web message box (L2-TEXT-10, CAN-9908)', () => {
    let host: HTMLDivElement;
    const undo: (() => Promise<void>)[] = [];

    const actEnvironment = Object.getOwnPropertyDescriptor(
      globalThis,
      'IS_REACT_ACT_ENVIRONMENT',
    );
    const fonts = Object.getOwnPropertyDescriptor(document, 'fonts');
    beforeAll(async () => {
      Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
      Object.defineProperty(document, 'fonts', {
        configurable: true,
        value: { ready: Promise.resolve() },
      });
      await import('../chat/remote-control-slate-editor');
    }, LIMIT);

    afterAll(() => {
      if (actEnvironment)
        Object.defineProperty(
          globalThis,
          'IS_REACT_ACT_ENVIRONMENT',
          actEnvironment,
        );
      else Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
      if (fonts) Object.defineProperty(document, 'fonts', fonts);
      else Reflect.deleteProperty(document, 'fonts');
    });

    beforeEach(() => {
      host = document.body.appendChild(document.createElement('div'));
    });

    afterEach(async () => {
      for (const back of undo.splice(0).reverse()) await back();
      host.remove();
      dropChatDrafts();
    });

    function screen(): (
      client: CanopyClient,
      node: ReactNode,
      account?: string,
    ) => Promise<void> {
      const place = host.appendChild(document.createElement('div'));
      const root = createRoot(place);
      undo.push(() => settle(() => root.unmount()));
      return (client, node, account = 'me') =>
        settle(() =>
          root.render(
            <CanopyClientProvider client={client}>
              <ChatDraftOwnerProvider account={account} computer="laptop">
                <BrandProvider brand={WEB_BRANDS[0]}>{node}</BrandProvider>
              </ChatDraftOwnerProvider>
            </CanopyClientProvider>,
          ),
        );
    }

    const type = (chatId: string, text: string): Promise<void> =>
      settle(() => {
        if (!requestChatComposerText({ chatId, text }))
          throw new Error(`No message box for ${chatId}`);
      });
    const send = (): Promise<void> => settle(() => sendFromComposer(host));
    const box = (): string => {
      const typed = host
        .querySelector('[data-testid="remote-control-chat-composer"]')
        ?.cloneNode(true);
      if (!(typed instanceof Element)) throw new Error('No message box');
      for (const filler of Array.from(
        typed.querySelectorAll(
          '[data-slate-placeholder], [data-slate-zero-width]',
        ),
      ))
        filler.remove();
      return (typed.textContent ?? '').replace(/\uFEFF/g, '');
    };

    interface OpenPanel {
      readonly sent: Parameters<NonNullable<PanelProps['onSend']>>[];
      show(chatId: string, account?: string): Promise<void>;
      refuse(): Promise<void>;
    }

    async function openPanel(): Promise<OpenPanel> {
      const mine = fakeClient();
      const render = screen();
      const sent: OpenPanel['sent'] = [];
      const answer = Promise.withResolvers<void>();
      const onSend: NonNullable<PanelProps['onSend']> = (text, context) => {
        sent.push([text, context]);
        return sent.length === 1 ? answer.promise : undefined;
      };
      const show: OpenPanel['show'] = (chatId, account = 'me') =>
        render(
          account === 'me' ? mine : fakeClient(),
          <SharedChatPanel
            chatId={chatId}
            snapshotMessages={[]}
            onSend={onSend}
          />,
          account,
        );
      await show('chat-a');
      return {
        sent,
        show,
        refuse: () => settle(() => answer.reject(new Error(REFUSED))),
      };
    }

    it(
      'beside what was typed since, and is not sent again by itself',
      async () => {
        const open = await openPanel();
        await type('chat-a', FIRST);
        await send();
        expect(box()).toBe('');
        await type('chat-a', SINCE);
        await open.refuse();
        expect(times(box(), SINCE)).toBe(1);
        expect(times(box(), FIRST)).toBe(1);
        expect(open.sent).toHaveLength(1);
      },
      LIMIT,
    );

    it(
      'when its chat is opened again, and in no other chat',
      async () => {
        const open = await openPanel();
        await type('chat-a', FIRST);
        await send();
        await open.show('chat-b');
        await open.refuse();
        expect(box()).toBe('');
        await open.show('chat-a');
        expect(box()).toBe(FIRST);
        await open.show('chat-b');
        expect(box()).toBe('');
      },
      LIMIT,
    );

    it(
      'but not for the next account',
      async () => {
        const open = await openPanel();
        await type('chat-a', FIRST);
        await send();
        await open.show('chat-a', 'next');
        await open.refuse();
        expect(box()).toBe('');
      },
      LIMIT,
    );

    it(
      'with the file it named',
      async () => {
        const open = await openPanel();
        await type('chat-a', 'Read');
        await settle(() => {
          document.dispatchEvent(
            new CustomEvent('canopy:insert-file-reference', {
              detail: { displayPath: 'notes.md', referenceId: 'ref-notes' },
            }),
          );
        });
        await send();
        await type('chat-a', SINCE);
        await open.refuse();
        await send();
        const [text, context] = open.sent[1] ?? [];
        const [file] = context?.fileReferences ?? [];
        expect(file).toMatchObject({
          displayPath: 'notes.md',
          referenceId: 'ref-notes',
        });
        expect(text?.slice(file?.textStart)).toMatch(/^notes\.md/);
        expect(text).toContain(SINCE);
      },
      LIMIT,
    );

    interface OpenView {
      readonly answers: PromiseWithResolvers<RemoteControlCommandResult>;
      readonly sent: Command[];
      show(change?: Partial<RemoteControlSessionShellState>): Promise<void>;
    }

    async function openView(
      view: (
        state: RemoteControlSessionShellState,
        onSendCommand: (
          command: Command,
        ) => Promise<RemoteControlCommandResult>,
      ) => ReactNode,
      sendType: string,
      drawsPanel: boolean,
      refuseFollowUps = false,
    ): Promise<OpenView> {
      const client = fakeClient();
      const renderView = screen();
      const renderPanel = drawsPanel ? screen() : undefined;
      const answers = Promise.withResolvers<RemoteControlCommandResult>();
      const sent: Command[] = [];
      const onSendCommand = (
        command: Command,
      ): Promise<RemoteControlCommandResult> => {
        if (command.type !== sendType)
          return Promise.resolve({
            commandId: 'other',
            queuedWhileReconnecting: false,
          });
        sent.push(command);
        if (refuseFollowUps && sent.length > 1)
          return Promise.resolve({
            commandId: `refused-${sent.length}`,
            queuedWhileReconnecting: false,
            ok: false,
            error: REFUSED,
          });
        return answers.promise;
      };
      let state = emptyRemoteControlShellState('active');
      const show: OpenView['show'] = async (change = {}) => {
        state = { ...state, ...change };
        await renderView(client, view(state, onSendCommand));
        const props = panel();
        if (!renderPanel) return;
        if (!props) throw new Error('The view drew no panel');
        await renderPanel(client, <SharedChatPanel {...props} />);
      };
      await show();
      return { answers, sent, show };
    }

    const openWorktree = (refuseFollowUps = false): Promise<OpenView> =>
      openView(
        (state, onSendCommand) => (
          <RemoteControlChatView
            sessionId="direct"
            state={state}
            target={WORKTREE}
            visibleStatus="active"
            commandsDisabled={false}
            hydrating={false}
            hideChatTabBar
            onSendCommand={onSendCommand}
          />
        ),
        'portal.chat.send',
        true,
        refuseFollowUps,
      );
    const listedChat = (
      chatId: string,
    ): Partial<RemoteControlSessionShellState> => ({
      chatSummaries: [
        {
          localId: chatId,
          chatId,
          scope: 'worktree',
          workspaceLocalId: WORKTREE.workspaceLocalId,
          worktreeLocalId: WORKTREE.worktreeLocalId,
          title: 'Chat',
        },
      ],
    });
    const inWorktree = listedChat('chat-1');

    it(
      "with the follow-ups behind it, when it was a chat's first message",
      async () => {
        const open = await openWorktree();
        await type(PROVISIONAL, FIRST);
        await send();
        await open.show();
        await type(PROVISIONAL, SECOND);
        await send();
        expect(open.sent).toHaveLength(1);
        await settle(() => open.answers.reject(new Error(REFUSED)));
        await open.show();
        expect(times(box(), FIRST)).toBe(1);
        expect(times(box(), SECOND)).toBe(1);
        expect(box().indexOf(FIRST)).toBeLessThan(box().indexOf(SECOND));
        expect(open.sent).toHaveLength(1);
      },
      LIMIT,
    );

    it.each([
      ['two refused follow-ups', true],
      ['one refused follow-up and a newer draft', false],
    ] as const)(
      'returns %s to the real chat after a switch, never to a later new chat',
      async (_what, sendBoth) => {
        const open = await openWorktree(true);
        const third = 'another question';
        await type(PROVISIONAL, FIRST);
        await send();
        await open.show();
        await type(PROVISIONAL, SECOND);
        await send();
        await type(PROVISIONAL, sendBoth ? third : SINCE);
        if (sendBoth) await send();
        expect(open.sent).toHaveLength(1);

        await open.show(listedChat('other'));
        expect(panel()?.chatId).toBe('other');
        expect(box()).toBe('');
        await settle(() =>
          open.answers.resolve({
            commandId: 'taken',
            queuedWhileReconnecting: false,
            ok: true,
            chatId: 'chat-1',
          }),
        );
        const followUps = sendBoth ? [SECOND, third] : [SECOND];
        expect(open.sent.slice(1).map((command) => command.payload)).toEqual(
          followUps.map((text) =>
            expect.objectContaining({ chatId: 'chat-1', text }),
          ),
        );
        expect(box()).toBe('');

        await open.show(inWorktree);
        expect(panel()?.chatId).toBe('chat-1');
        const restored = box();
        await open.show({ chatSummaries: [] });
        expect(panel()?.chatId).toBe(PROVISIONAL);
        expect(box()).toBe('');
        expect(times(restored, SECOND)).toBe(1);
        expect(restored).not.toContain(FIRST);
        expect(times(restored, sendBoth ? third : SINCE)).toBe(1);
        if (sendBoth)
          expect(restored.indexOf(SECOND)).toBeLessThan(
            restored.indexOf(third),
          );
        expect(open.sent).toHaveLength(1 + followUps.length);
      },
      LIMIT,
    );

    it(
      'when the computer refuses it after taking the command',
      async () => {
        const open = await openWorktree();
        await open.show(inWorktree);
        await type('chat-1', FIRST);
        await send();
        await settle(() =>
          open.answers.resolve({
            commandId: 'taken',
            queuedWhileReconnecting: false,
            ok: true,
          }),
        );
        expect(box()).toBe('');
        await open.show({ failedCommandErrors: { taken: REFUSED } });
        expect(box()).toBe(FIRST);
      },
      LIMIT,
    );

    it(
      'and words typed before a new chat has its ID stay in its box',
      async () => {
        const open = await openWorktree();
        await type(PROVISIONAL, FIRST);
        await send();
        await type(PROVISIONAL, SINCE);
        await settle(() =>
          open.answers.resolve({
            commandId: 'taken',
            queuedWhileReconnecting: false,
            ok: true,
            chatId: 'chat-1',
          }),
        );
        await open.show(inWorktree);
        expect(panel()?.chatId).toBe('chat-1');
        expect(box()).toBe(SINCE);
      },
      LIMIT,
    );

    it(
      'in a standalone chat',
      async () => {
        const open = await openView(
          (state, onSendCommand) => (
            <RemoteControlChatView
              sessionId="direct"
              state={state}
              target={{ kind: 'standalone-chat', standaloneChatId: 'solo' }}
              visibleStatus="active"
              commandsDisabled={false}
              hydrating={false}
              onSendCommand={onSendCommand}
            />
          ),
          'portal.standalone_chat.send',
          false,
        );
        await open.show({
          standaloneChats: [
            { localId: 'solo', projectLocalId: 'project', title: 'Solo' },
          ],
        });
        await type('solo', FIRST);
        await send();
        expect(open.sent).toHaveLength(1);
        await type('solo', SINCE);
        await settle(() => open.answers.reject(new Error(REFUSED)));
        expect(times(box(), SINCE)).toBe(1);
        expect(times(box(), FIRST)).toBe(1);
      },
      LIMIT,
    );

    it(
      "in the Orchestrator's chat",
      async () => {
        const open = await openView(
          (state, onSendCommand) => (
            <RemoteControlAppAdvisorChat
              mobile
              sessionId="direct"
              state={{
                ...state,
                appAdvisorChats: [
                  { localId: 'primary', chatId: 'primary', title: 'Primary' },
                ],
              }}
              visibleStatus="active"
              commandsDisabled={false}
              onSendCommand={onSendCommand}
            />
          ),
          'portal.app_advisor.send',
          true,
        );
        await type('primary', FIRST);
        await send();
        expect(open.sent).toHaveLength(1);
        await settle(() => open.answers.reject(new Error(REFUSED)));
        expect(box()).toBe(FIRST);
      },
      LIMIT,
    );

    describe('after its chat was closed', () => {
      const subtle = Object.getOwnPropertyDescriptor(
        globalThis.crypto,
        'subtle',
      );
      beforeEach(() => {
        Object.defineProperty(globalThis.crypto, 'subtle', {
          configurable: true,
          value: { digest: () => Promise.resolve(new ArrayBuffer(32)) },
        });
      });
      afterEach(() => {
        if (subtle) Object.defineProperty(globalThis.crypto, 'subtle', subtle);
        else Reflect.deleteProperty(globalThis.crypto, 'subtle');
      });

      const CHATS = [
        { chat: 'a worktree chat', chatId: 'chat-1', files: [FILE] },
        { chat: 'a Cowork chat', chatId: 'solo', files: [] },
      ] as const;
      type ChatId = (typeof CHATS)[number]['chatId'];

      function DrawnPanel(): ReactNode {
        const props = panel();
        return props ? <SharedChatPanel {...props} /> : null;
      }

      function Page({
        computer,
        chatId,
        replying,
      }: {
        computer: CanopyClient;
        chatId: ChatId | null;
        replying: boolean;
      }): ReactNode {
        const [client] = useState(() =>
          createWorkspacesCanopyClient({
            cloud: null,
            remote: null,
            isRemoteCommandEligible: () => true,
          }),
        );
        useAttachedRemoteClient(client, computer, 'direct:laptop');
        const view = {
          sessionId: 'direct',
          visibleStatus: 'active',
          commandsDisabled: false,
          hydrating: false,
          onSendCommand: (
            command: Parameters<typeof dispatchRemoteShellCommand>[1],
          ): Promise<RemoteControlCommandResult> =>
            dispatchRemoteShellCommand(client, command) ??
            Promise.resolve({
              commandId: 'other',
              queuedWhileReconnecting: false,
            }),
        } as const;
        return (
          <CanopyClientProvider client={client}>
            <DirectComposerProvider
              client={computer}
              secretRequestSupport="unknown"
            >
              <ChatDraftOwnerProvider account="me" computer="laptop">
                <BrandProvider brand={WEB_BRANDS[0]}>
                  {chatId === 'chat-1' && (
                    <>
                      <RemoteControlChatView
                        {...view}
                        state={{
                          ...emptyRemoteControlShellState('active'),
                          chatSummaries: (inWorktree.chatSummaries ?? []).map(
                            (chat) => ({ ...chat, turnActive: replying }),
                          ),
                        }}
                        target={WORKTREE}
                        selectedWorktreeChat={{
                          worktreeLocalId: WORKTREE.worktreeLocalId,
                          chatId,
                        }}
                        hideChatTabBar
                      />
                      <DrawnPanel />
                    </>
                  )}
                  {chatId === 'solo' && (
                    <RemoteControlChatView
                      {...view}
                      state={{
                        ...emptyRemoteControlShellState('active'),
                        standaloneChats: [
                          {
                            localId: chatId,
                            projectLocalId: 'project',
                            title: 'Solo',
                          },
                        ],
                        chatMessages: replying
                          ? [
                              {
                                scope: 'standalone',
                                localChatId: chatId,
                                localMessageId: 'reply',
                                role: 'assistant',
                                status: 'streaming',
                                content: 'Working on it',
                                occurredAt: '2026-01-01T00:00:00.000Z',
                              },
                            ]
                          : [],
                      }}
                      target={{
                        kind: 'standalone-chat',
                        standaloneChatId: chatId,
                      }}
                    />
                  )}
                </BrandProvider>
              </ChatDraftOwnerProvider>
            </DirectComposerProvider>
          </CanopyClientProvider>
        );
      }

      interface OpenPage {
        readonly answer: PromiseWithResolvers<ShellCommandReceipt>;
        readonly sent: string[];
        reconnect(sharesOnlyFiles: boolean): void;
        readonly failStops: (() => void)[];
        startReply(): Promise<void>;
        openChat(): Promise<void>;
        closeChat(): Promise<void>;
        leave(): Promise<void>;
      }

      function openPage(chatId: ChatId): OpenPage {
        const answer = Promise.withResolvers<ShellCommandReceipt>();
        const sent: string[] = [];
        const failStops: (() => void)[] = [];
        const command = (name: string): Promise<unknown> => {
          if (name === 'chat.send' || name === 'standaloneChat.send') {
            sent.push(name);
            return answer.promise;
          }
          if (name === 'chat.cancel' || name === 'standaloneChat.cancel') {
            const stop = Promise.withResolvers<ShellCommandReceipt>();
            failStops.push(() =>
              stop.reject(
                name === 'chat.cancel'
                  ? new RemoteTransportDisconnectedError(name)
                  : new Error(REFUSED),
              ),
            );
            return stop.promise;
          }
          return Promise.resolve(
            name === 'chat.attachments.upload'
              ? {
                  attachmentId: 'upload-1',
                  filename: FILE,
                  mediaType: 'text/plain',
                  size: 1,
                  contentSha256: '00',
                  storageKind: 'blob',
                  source: 'test',
                }
              : { commandId: 'other', queuedWhileReconnecting: false },
          );
        };
        const connected = (sharesOnlyFiles: boolean): CanopyClient => {
          const capabilities = sharesOnlyFiles
            ? { chatSend: false, chatTabCreation: false }
            : { chatAttachments: true };
          return new Proxy(fakeClient(), {
            get: (target, key): unknown => {
              if (key === 'capabilities') return capabilities;
              if (key === 'capabilitiesFor') return () => capabilities;
              if (key === 'command') return command;
              return Reflect.get(target, key);
            },
          });
        };
        let computer = connected(false);
        let replying = false;
        const root = createRoot(
          host.appendChild(document.createElement('div')),
        );
        undo.push(() => settle(() => root.unmount()));
        const draw = async (shown: ChatId | null): Promise<void> => {
          for (let turn = 0; turn < 2; turn += 1)
            await settle(() =>
              root.render(
                <Page computer={computer} chatId={shown} replying={replying} />,
              ),
            );
        };
        return {
          answer,
          sent,
          reconnect: (sharesOnlyFiles) => {
            computer = connected(sharesOnlyFiles);
          },
          failStops,
          startReply: () => {
            replying = true;
            return draw(chatId);
          },
          openChat: () => draw(chatId),
          closeChat: () => draw(null),
          leave: () => settle(() => root.render(null)),
        };
      }

      const receipt = {
        commandId: 'sent',
        queuedWhileReconnecting: false,
      } as const;

      async function sendFirst(
        page: OpenPage,
        chatId: ChatId,
        files: readonly string[],
      ): Promise<void> {
        await page.openChat();
        await type(chatId, FIRST);
        if (files.length > 0) await settle(() => attachTo(host, files));
        expect(attachedIn(host)).toEqual(files);
        await send();
        expect(page.sent).toHaveLength(1);
        expect([box(), attachedIn(host)]).toEqual(['', files]);
      }

      it.each(
        CHATS.flatMap((row) => [
          { ...row, away: 'closed the chat', close: 'closeChat' } as const,
          { ...row, away: 'went to another page', close: 'leave' } as const,
        ]),
      )(
        'once, under newer words, in $chat when the person $away before the refusal',
        async ({ chatId, files, close }) => {
          const page = openPage(chatId);
          await sendFirst(page, chatId, files);
          await page[close]();
          await page.openChat();
          expect([box(), attachedIn(host)]).toEqual(['', []]);
          await type(chatId, SINCE);
          await page[close]();
          await settle(() =>
            page.answer.resolve({ ...receipt, ok: false, error: REFUSED }),
          );
          for (let visit = 0; visit < 2; visit += 1) {
            await page.openChat();
            expect(times(box(), SINCE)).toBe(1);
            expect(times(box(), FIRST)).toBe(1);
            expect(box().indexOf(SINCE)).toBeLessThan(box().indexOf(FIRST));
            expect(attachedIn(host)).toEqual(files);
            await page[close]();
          }
          expect(page.sent).toHaveLength(1);
        },
        LIMIT,
      );

      it.each(CHATS)(
        'in $chat once its computer, which shared only files for a while, takes chats again',
        async ({ chatId, files }) => {
          const page = openPage(chatId);
          await sendFirst(page, chatId, files);
          page.reconnect(true);
          await page.closeChat();
          await settle(() =>
            page.answer.reject(
              new RemoteTransportDisconnectedError('chat:command'),
            ),
          );
          page.reconnect(false);
          await page.openChat();
          expect([box(), attachedIn(host)]).toEqual([FIRST, files]);
          expect(page.sent).toHaveLength(1);
        },
        LIMIT,
      );

      it.each(CHATS)(
        'but not in $chat when the computer took it, and a Stop that fails there can be pressed again',
        async ({ chatId, files }) => {
          const page = openPage(chatId);
          await sendFirst(page, chatId, files);
          await page.leave();
          await settle(() => page.answer.resolve({ ...receipt, ok: true }));
          await page.openChat();
          expect([box(), attachedIn(host)]).toEqual(['', []]);
          expect(page.sent).toHaveLength(1);
          await page.startReply();
          const stop = (): HTMLButtonElement => {
            const button = host.querySelector<HTMLButtonElement>(
              '[data-testid="remote-control-chat-stop"]',
            );
            if (!button) throw new Error('No Stop button');
            return button;
          };
          const ready = stop().getAttribute('aria-label');
          const isReady = (): boolean =>
            stop().getAttribute('aria-label') === ready;
          for (let press = 0; press < 2; press += 1)
            await settle(() => stop().click());
          expect(page.failStops).toHaveLength(2);
          await settle(page.failStops[0]);
          expect(isReady()).toBe(false);
          await settle(page.failStops[1]);
          expect(isReady()).toBe(true);
        },
        LIMIT,
      );
    });
  });
}

export function attachTo(host: HTMLElement, names: readonly string[]): void {
  const input = host.querySelector(
    '[data-testid="remote-control-chat-attachment-input"]',
  );
  if (!input) throw new Error('No file input');
  Object.defineProperty(input, 'files', {
    configurable: true,
    value: names.map((name) =>
      Object.defineProperty(
        new File(['x'], name, { type: 'text/plain' }),
        'arrayBuffer',
        { value: () => Promise.resolve(new ArrayBuffer(1)) },
      ),
    ),
  });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

export function attachedIn(host: HTMLElement): string[] {
  return Array.from(
    host.querySelectorAll(
      '[data-testid="remote-control-pending-attachments"] [aria-label^="Remove "]',
    ),
    (button) =>
      (button.getAttribute('aria-label') ?? '').slice('Remove '.length),
  );
}

export function sendFromComposer(host: HTMLElement): void {
  const button = host.querySelector<HTMLButtonElement>(
    '[data-testid="remote-control-chat-send"]',
  );
  if (button && !button.disabled) return button.click();
  const editor = host.querySelector<HTMLElement>('[data-slate-editor="true"]');
  if (
    !editor ||
    !host.querySelector('[data-testid="remote-control-chat-stop"]')
  )
    throw new Error('No Send button or active turn');
  Object.defineProperty(editor, 'isContentEditable', {
    configurable: true,
    value: editor.getAttribute('contenteditable') === 'true',
  });
  try {
    const ignored = editor.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      }),
    );
    if (ignored) throw new Error('The message box ignored Enter');
  } finally {
    Reflect.deleteProperty(editor, 'isContentEditable');
  }
}
