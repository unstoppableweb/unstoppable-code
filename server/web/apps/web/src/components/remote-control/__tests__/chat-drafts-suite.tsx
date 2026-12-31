import { attachedIn, attachTo, sendFromComposer } from './returned-sends-suite';
import { WEB_BRANDS } from '@canopy/brand/web';
import { BrandProvider } from '@/components/brand-provider';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { requestChatComposerText, type CanopyClient } from '@canopy/app-core';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import {
  ChatDraftOwnerProvider,
  dropChatDrafts,
} from '@/lib/remote-control/chat-drafts';
import { AttachmentSendDiscardedError } from '@/lib/remote-control/attachment-send-identity';
import { DirectComposerProvider } from '../chat/direct-composer-client';
import { RemoteControlChatView } from '../remote-control-chat-view';
import type { RemoteControlCommandResult } from '../remote-control-panel-stub';
import type * as SharedChatPanelModule from '../remote-control-shared-chat-panel';
import { emptyRemoteControlShellState } from '../remote-control-types';

type SharedChatPanel =
  typeof SharedChatPanelModule.RemoteControlSharedChatPanel;
type PanelProps = Parameters<SharedChatPanel>[0];
type OnSend = NonNullable<PanelProps['onSend']>;

interface ChatDraftsHost {
  readonly SharedChatPanel: SharedChatPanel;
  readonly fakeClient: () => CanopyClient;
  readonly panel: () => PanelProps | undefined;
}

interface Owner {
  readonly account?: string;
  readonly computer?: string;
}

const MINE = 'not sent yet';
const OTHER = 'for the other chat';
const FILE = 'plan.txt';
const SECOND_FILE = 'sketch.txt';
const MENTION = 'notes.md';
const REFUSED = 'The computer refused this message.';
const LIMIT = 60_000;

const settle = (work: () => void = () => undefined): Promise<void> =>
  act(async () => {
    work();
    for (let turn = 0; turn < 20; turn += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
  });

const times = (whole: string, part: string): number =>
  whole.split(part).length - 1;

export function registerChatDraftsSuite({
  SharedChatPanel,
  fakeClient,
  panel,
}: ChatDraftsHost): void {
  describe('an unsent message stays in its own web chat (L2-WEB-DRAFTS, CAN-9908)', () => {
    let host: HTMLDivElement;
    let client: CanopyClient;
    let close: () => Promise<void>;
    let render: (owner: Owner, node: ReactNode) => Promise<void>;
    let uploads: unknown[];
    const fonts = Object.getOwnPropertyDescriptor(document, 'fonts');
    const subtle = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle');

    function filesClient(): CanopyClient {
      const command = (name: string, args: unknown): Promise<unknown> => {
        if (name !== 'chat.attachments.upload') return Promise.resolve();
        uploads.push(args);
        return Promise.resolve({
          attachmentId: `upload-${uploads.length}`,
          filename: FILE,
          mediaType: 'text/plain',
          size: 1,
          contentSha256: '00',
          storageKind: 'blob',
          source: 'test',
        });
      };
      return new Proxy(fakeClient(), {
        get: (target, key): unknown =>
          key === 'capabilitiesFor'
            ? (): object => ({ chatAttachments: true })
            : key === 'command'
              ? command
              : Reflect.get(target, key),
      });
    }

    beforeAll(async () => {
      Object.defineProperty(document, 'fonts', {
        configurable: true,
        value: { ready: Promise.resolve() },
      });
      await import('../chat/remote-control-slate-editor');
    }, LIMIT);

    afterAll(() => {
      if (fonts) Object.defineProperty(document, 'fonts', fonts);
      else Reflect.deleteProperty(document, 'fonts');
    });

    beforeEach(() => {
      Object.defineProperty(globalThis.crypto, 'subtle', {
        configurable: true,
        value: { digest: () => Promise.resolve(new ArrayBuffer(32)) },
      });
      uploads = [];
      client = filesClient();
      host = document.body.appendChild(document.createElement('div'));
      const root = createRoot(host);
      close = () => settle(() => root.unmount());
      render = ({ account = 'me', computer = 'laptop' }, node) =>
        settle(() =>
          root.render(
            <CanopyClientProvider client={client}>
              <DirectComposerProvider
                client={client}
                secretRequestSupport="unknown"
              >
                <ChatDraftOwnerProvider account={account} computer={computer}>
                  <BrandProvider brand={WEB_BRANDS[0]}>{node}</BrandProvider>
                </ChatDraftOwnerProvider>
              </DirectComposerProvider>
            </CanopyClientProvider>,
          ),
        );
    });

    afterEach(async () => {
      await close();
      host.remove();
      dropChatDrafts();
      if (subtle) Object.defineProperty(globalThis.crypto, 'subtle', subtle);
      else Reflect.deleteProperty(globalThis.crypto, 'subtle');
    });

    const type = (chatId: string, text: string): Promise<void> =>
      settle(() => {
        if (!requestChatComposerText({ chatId, text }))
          throw new Error(`No message box for ${chatId}`);
      });
    const mention = (): Promise<void> =>
      settle(() => {
        document.dispatchEvent(
          new CustomEvent('canopy:insert-file-reference', {
            detail: { displayPath: MENTION, referenceId: 'ref-notes' },
          }),
        );
      });
    const attach = (...names: string[]): Promise<void> =>
      settle(() => attachTo(host, names.length === 0 ? [FILE] : names));
    const send = (): Promise<void> => settle(() => sendFromComposer(host));
    const attached = (): string[] => attachedIn(host);
    const files = (): number =>
      times(
        host.querySelector('[data-testid="remote-control-pending-attachments"]')
          ?.textContent ?? '',
        FILE,
      );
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
      readonly sent: Parameters<OnSend>[];
      show(chatId: string, owner?: Owner): Promise<void>;
    }

    function openPanel(answer?: Promise<void>): OpenPanel {
      const sent: OpenPanel['sent'] = [];
      const onSend: OnSend = (text, context) => {
        sent.push([text, context]);
        return sent.length === 1 ? answer : undefined;
      };
      return {
        sent,
        show: (chatId, owner = {}) =>
          render(
            owner,
            <SharedChatPanel
              chatId={chatId}
              startedAsChatId="new-chat"
              workspaceLocalId="project"
              worktreeLocalId="worktree"
              snapshotMessages={[]}
              onSend={onSend}
            />,
          ),
      };
    }

    it.each([
      ['its text', { text: MINE, attached: 0 }],
      ['its file', { text: '', attached: 1 }],
      ['its text and its file', { text: MINE, attached: 1 }],
    ])(
      'with %s, each time its chat is opened again, until it is sent',
      async (_name, { text, attached }) => {
        const open = openPanel();
        await open.show('chat-a');
        if (text) await type('chat-a', text);
        if (attached) await attach();
        await open.show('chat-b');
        expect([box(), files()]).toEqual(['', 0]);
        await type('chat-b', OTHER);
        await open.show('chat-a');
        expect([box(), files()]).toEqual([text, attached]);
        await open.show('chat-b');
        expect([box(), files()]).toEqual([OTHER, 0]);
        await open.show('chat-a');
        expect([box(), files()]).toEqual([text, attached]);
        await send();
        expect(open.sent).toHaveLength(1);
        expect(open.sent[0]?.[0]).toBe(text);
        expect(
          open.sent[0]?.[1].cloudAttachments?.map((file) => file.attachmentId),
        ).toEqual(attached ? [`upload-${uploads.length}`] : undefined);
        await open.show('chat-b');
        await open.show('chat-a');
        expect([box(), files()]).toEqual(['', 0]);
      },
      LIMIT,
    );

    it(
      'with the file it names',
      async () => {
        const open = openPanel();
        await open.show('chat-a');
        await type('chat-a', 'Read');
        await mention();
        const written = box();
        expect(written).toContain(MENTION);
        await open.show('chat-b');
        expect(box()).toBe('');
        await open.show('chat-a');
        expect(box()).toBe(written);
        await send();
        const [text, context] = open.sent[0] ?? [];
        const [file] = context?.fileReferences ?? [];
        expect(file).toMatchObject({ referenceId: 'ref-notes' });
        expect(text?.slice(file?.textStart)).toMatch(/^notes\.md/);
      },
      LIMIT,
    );

    it(
      'but not once its text is deleted and its file removed',
      async () => {
        const open = openPanel();
        await open.show('chat-a');
        await attach();
        await settle(() =>
          host
            .querySelector<HTMLButtonElement>(`[aria-label="Remove ${FILE}"]`)
            ?.click(),
        );
        expect(files()).toBe(0);
        await open.show('chat-b');
        await open.show('chat-a');
        expect([box(), files()]).toEqual(['', 0]);
      },
      LIMIT,
    );

    it(
      'after the whole view was closed',
      async () => {
        const open = openPanel();
        await open.show('chat-a');
        await type('chat-a', MINE);
        await attach();
        await render({}, null);
        await open.show('chat-a');
        expect([box(), files()]).toEqual([MINE, 1]);
      },
      LIMIT,
    );

    it(
      'and is dropped when the account changes',
      async () => {
        const open = openPanel();
        await open.show('chat-a');
        await type('chat-a', MINE);
        await attach();
        await open.show('chat-b');
        await open.show('chat-a');
        expect([box(), files()]).toEqual([MINE, 1]);
        await open.show('chat-a', { account: 'next' });
        expect([box(), files()]).toEqual(['', 0]);
        await open.show('chat-a');
        expect([box(), files()]).toEqual(['', 0]);
      },
      LIMIT,
    );

    it(
      'and is dropped at sign-out, also what is typed before the page is gone',
      async () => {
        const open = openPanel();
        await open.show('chat-a');
        await type('chat-a', MINE);
        await attach();
        await render({}, null);
        await open.show('chat-a');
        expect([box(), files()]).toEqual([MINE, 1]);
        dropChatDrafts();
        await type('chat-a', OTHER);
        await render({}, null);
        await open.show('chat-a');
        expect([box(), files()]).toEqual(['', 0]);
      },
      LIMIT,
    );

    it(
      'and on its own computer, also when another has a chat with the same ID',
      async () => {
        const open = openPanel();
        await open.show('chat-a');
        await type('chat-a', MINE);
        await attach();
        await open.show('chat-a', { computer: 'desk' });
        expect([box(), files()]).toEqual(['', 0]);
        await type('chat-a', OTHER);
        await open.show('chat-a');
        expect([box(), files()]).toEqual([MINE, 1]);
        await open.show('chat-a', { computer: 'desk' });
        expect([box(), files()]).toEqual([OTHER, 0]);
        await send();
        expect(open.sent.map(([text]) => text)).toEqual([OTHER]);
      },
      LIMIT,
    );

    it(
      'above a refused message that comes back, which stays on its computer too',
      async () => {
        const answer = Promise.withResolvers<void>();
        const open = openPanel(answer.promise);
        await open.show('chat-a');
        await type('chat-a', MINE);
        await send();
        await type('chat-a', OTHER);
        await open.show('chat-a', { computer: 'desk' });
        await settle(() => answer.reject(new Error(REFUSED)));
        expect(box()).toBe('');
        await open.show('chat-b');
        expect(box()).toBe('');
        for (const again of ['chat-a', 'chat-b', 'chat-a'])
          await open.show(again);
        expect(times(box(), OTHER)).toBe(1);
        expect(times(box(), MINE)).toBe(1);
        expect(box().indexOf(OTHER)).toBeLessThan(box().indexOf(MINE));
        expect(open.sent).toHaveLength(1);
      },
      LIMIT,
    );

    it(
      'and moves once to the ID its new chat gets',
      async () => {
        const open = openPanel();
        await open.show('new-chat');
        await type('new-chat', MINE);
        await attach();
        for (const again of ['chat-a', 'chat-b', 'chat-a']) {
          await open.show(again);
          expect([box(), files()]).toEqual(
            again === 'chat-a' ? [MINE, 1] : ['', 0],
          );
        }
      },
      LIMIT,
    );

    it(
      'in standalone chats',
      async () => {
        const sent: unknown[] = [];
        const show = (chatId: string, owner: Owner = {}): Promise<void> =>
          render(
            owner,
            <RemoteControlChatView
              sessionId="direct"
              state={{
                ...emptyRemoteControlShellState('active'),
                standaloneChats: ['solo', 'duo'].map((localId) => ({
                  localId,
                  projectLocalId: 'project',
                  title: localId,
                })),
              }}
              target={{ kind: 'standalone-chat', standaloneChatId: chatId }}
              visibleStatus="active"
              commandsDisabled={false}
              hydrating={false}
              onSendCommand={(command) => {
                if (command.type === 'portal.standalone_chat.send')
                  sent.push(command.payload);
                return Promise.resolve({
                  commandId: 'sent',
                  queuedWhileReconnecting: false,
                });
              }}
            />,
          );
        await show('solo');
        await type('solo', MINE);
        await mention();
        const written = box();
        expect(written).toContain(MENTION);
        await show('duo');
        expect(box()).toBe('');
        await type('duo', OTHER);
        await show('solo');
        expect(box()).toBe(written);
        await show('duo');
        expect(box()).toBe(OTHER);
        await show('solo', { computer: 'desk' });
        expect(box()).toBe('');
        await show('solo');
        expect(box()).toBe(written);
        await send();
        expect(sent).toHaveLength(1);
        expect(JSON.stringify(sent[0])).toContain('ref-notes');
        await show('duo');
        await show('solo');
        expect(box()).toBe('');
        await show('duo', { account: 'next' });
        expect(box()).toBe('');
      },
      LIMIT,
    );

    describe('and the files of a refused message (L2-WEB-REFUSED-FILES)', () => {
      const uploadsOf = (sent: Parameters<OnSend> | undefined): string[] =>
        (sent?.[1].cloudAttachments ?? []).map((file) => file.attachmentId);

      it.each([
        ['one file', { text: '', names: [FILE] }],
        ['several files', { text: '', names: [FILE, SECOND_FILE] }],
        ['its text and a file', { text: MINE, names: [FILE] }],
      ])(
        'come back once, with %s, when its chat was left',
        async (_name, { text, names }) => {
          const answer = Promise.withResolvers<void>();
          const open = openPanel(answer.promise);
          await open.show('chat-a');
          if (text) await type('chat-a', text);
          await attach(...names);
          await send();
          await open.show('chat-b');
          await settle(() => answer.reject(new Error(REFUSED)));
          expect([box(), attached()]).toEqual(['', []]);
          for (const again of ['chat-a', 'chat-b', 'chat-a']) {
            await open.show(again);
            expect([box(), attached()]).toEqual(
              again === 'chat-a' ? [text, names] : ['', []],
            );
          }
          expect(open.sent).toHaveLength(1);
          await send();
          expect(open.sent).toHaveLength(2);
          expect(open.sent[1]?.[0]).toBe(text);
          expect(uploadsOf(open.sent[1])).toEqual(uploadsOf(open.sent[0]));
          expect(uploads).toHaveLength(names.length);
          await open.show('chat-b');
          await open.show('chat-a');
          expect([box(), attached()]).toEqual(['', []]);
        },
        LIMIT,
      );

      it(
        'come back to a chat that was opened again before the refusal',
        async () => {
          const answer = Promise.withResolvers<void>();
          const open = openPanel(answer.promise);
          await open.show('chat-a');
          await type('chat-a', MINE);
          await attach();
          await send();
          await open.show('chat-b');
          await open.show('chat-a');
          expect([box(), attached()]).toEqual(['', []]);
          await settle(() => answer.reject(new Error(REFUSED)));
          expect([box(), attached()]).toEqual([MINE, [FILE]]);
          expect(open.sent).toHaveLength(1);
        },
        LIMIT,
      );

      it(
        'stay once in a box that was never left',
        async () => {
          const answer = Promise.withResolvers<void>();
          const open = openPanel(answer.promise);
          await open.show('chat-a');
          await type('chat-a', MINE);
          await attach();
          await send();
          await settle(() => answer.reject(new Error(REFUSED)));
          expect([box(), attached()]).toEqual([MINE, [FILE]]);
          await open.show('chat-b');
          await open.show('chat-a');
          expect([box(), attached()]).toEqual([MINE, [FILE]]);
        },
        LIMIT,
      );

      it(
        'come back beside what was typed and attached since',
        async () => {
          const answer = Promise.withResolvers<void>();
          const open = openPanel(answer.promise);
          await open.show('chat-a');
          await type('chat-a', MINE);
          await attach(FILE);
          await send();
          await open.show('chat-b');
          await open.show('chat-a');
          await type('chat-a', OTHER);
          await attach(SECOND_FILE);
          await open.show('chat-b');
          await settle(() => answer.reject(new Error(REFUSED)));
          expect([box(), attached()]).toEqual(['', []]);
          await open.show('chat-a');
          expect(attached()).toEqual([SECOND_FILE, FILE]);
          expect(times(box(), OTHER)).toBe(1);
          expect(times(box(), MINE)).toBe(1);
          await send();
          expect(open.sent).toHaveLength(2);
          expect(new Set(uploadsOf(open.sent[1])).size).toBe(2);
          expect(attached()).toEqual([]);
        },
        LIMIT,
      );

      it(
        'stay with their computer',
        async () => {
          const answer = Promise.withResolvers<void>();
          const open = openPanel(answer.promise);
          await open.show('chat-a');
          await attach();
          await send();
          await open.show('chat-a', { computer: 'desk' });
          await settle(() => answer.reject(new Error(REFUSED)));
          expect(attached()).toEqual([]);
          await open.show('chat-a');
          expect(attached()).toEqual([FILE]);
        },
        LIMIT,
      );

      it(
        'are dropped with its text when the account changed before the refusal or after it',
        async () => {
          for (const refusedFirst of [false, true]) {
            const answer = Promise.withResolvers<void>();
            const refuse = (): Promise<void> =>
              settle(() => answer.reject(new Error(REFUSED)));
            const open = openPanel(answer.promise);
            await open.show('chat-a');
            await type('chat-a', MINE);
            await attach();
            await send();
            await open.show('chat-b');
            if (refusedFirst) await refuse();
            await open.show('chat-a', { account: 'next' });
            if (!refusedFirst) await refuse();
            expect([box(), attached()]).toEqual(['', []]);
            await open.show('chat-a');
            expect([box(), attached()]).toEqual(['', []]);
          }
        },
        LIMIT,
      );

      it(
        'are dropped with its text at sign-out, before the refusal or after it',
        async () => {
          for (const refusedFirst of [false, true]) {
            const answer = Promise.withResolvers<void>();
            const refuse = (): Promise<void> =>
              settle(() => answer.reject(new Error(REFUSED)));
            const open = openPanel(answer.promise);
            await open.show('chat-a');
            await type('chat-a', MINE);
            await attach();
            await send();
            await open.show('chat-b');
            if (refusedFirst) await refuse();
            dropChatDrafts();
            if (!refusedFirst) await refuse();
            await render({}, null);
            await open.show('chat-a');
            expect([box(), attached()]).toEqual(['', []]);
          }
        },
        LIMIT,
      );

      it(
        'are uploaded again when the first upload was deleted',
        async () => {
          const answer = Promise.withResolvers<void>();
          const open = openPanel(answer.promise);
          await open.show('chat-a');
          await type('chat-a', MINE);
          await attach();
          await send();
          await open.show('chat-b');
          await settle(() =>
            answer.reject(new AttachmentSendDiscardedError('interrupted')),
          );
          await open.show('chat-a');
          expect([box(), attached()]).toEqual([MINE, [FILE]]);
          await settle(() =>
            host
              .querySelector<HTMLButtonElement>(
                `[aria-label="Try again for ${FILE}"]`,
              )
              ?.click(),
          );
          await send();
          expect(uploads).toHaveLength(2);
          expect(uploadsOf(open.sent[1])).toEqual(['upload-2']);
        },
        LIMIT,
      );

      it.each([
        ['when its chat was left', { left: true, followUp: false }],
        ['when its chat stayed open', { left: false, followUp: false }],
        [
          'when the first message opened a chat',
          { left: true, followUp: true },
        ],
      ])(
        'come back after the computer took the command, %s',
        async (_name, { left, followUp }) => {
          const answer = Promise.withResolvers<RemoteControlCommandResult>();
          const sent: unknown[] = [];
          function DrawnPanel(): ReactNode {
            const props = panel();
            return props ? <SharedChatPanel {...props} /> : null;
          }
          const show = async (
            chatId: string,
            failedCommandErrors: Record<string, string> = {},
          ): Promise<void> => {
            const view = (): ReactNode => (
              <>
                <RemoteControlChatView
                  sessionId="direct"
                  state={{
                    ...emptyRemoteControlShellState('active'),
                    failedCommandErrors,
                    chatSummaries: (chatId === 'pending-worktree'
                      ? []
                      : ['chat-a', 'chat-b']
                    ).map((id) => ({
                      localId: id,
                      chatId: id,
                      scope: 'worktree',
                      workspaceLocalId: 'project',
                      worktreeLocalId: 'worktree',
                      title: id,
                    })),
                  }}
                  target={{
                    kind: 'worktree',
                    workspaceLocalId: 'project',
                    worktreeLocalId: 'worktree',
                  }}
                  selectedWorktreeChat={
                    chatId === 'pending-worktree'
                      ? undefined
                      : {
                          worktreeLocalId: 'worktree',
                          chatId,
                        }
                  }
                  visibleStatus="active"
                  commandsDisabled={false}
                  hydrating={false}
                  hideChatTabBar
                  onSendCommand={(command) => {
                    if (command.type !== 'portal.chat.send')
                      return Promise.resolve({
                        commandId: 'other',
                        queuedWhileReconnecting: false,
                      });
                    sent.push(command.payload);
                    if (followUp && sent.length === 2)
                      return Promise.resolve({
                        commandId: 'taken',
                        queuedWhileReconnecting: false,
                        ok: true,
                      });
                    return answer.promise;
                  }}
                />
                <DrawnPanel />
              </>
            );
            await render({}, view());
            await render({}, view());
            expect(panel()?.chatId).toBe(chatId);
          };
          const source = followUp ? 'pending-worktree' : 'chat-a';
          await show(source);
          if (followUp) {
            await type(source, 'Open this chat');
            await send();
            await settle(() =>
              answer.resolve({
                commandId: 'first',
                chatId: 'chat-a',
                queuedWhileReconnecting: false,
                ok: true,
              }),
            );
            await show('chat-a');
          }
          await type('chat-a', MINE);
          await attach();
          expect(attached()).toEqual([FILE]);
          await send();
          if (!followUp)
            await settle(() =>
              answer.resolve({
                commandId: 'taken',
                queuedWhileReconnecting: false,
                ok: true,
              }),
            );
          expect([box(), attached()]).toEqual(['', []]);
          if (left) {
            await show('chat-b');
            await show('chat-b', { taken: REFUSED });
            expect([box(), attached()]).toEqual(['', []]);
          }
          await show('chat-a', { taken: REFUSED });
          expect([box(), attached()]).toEqual([MINE, [FILE]]);
          expect(sent).toHaveLength(followUp ? 2 : 1);
          expect(uploads).toHaveLength(2);
          if (followUp) {
            await show('pending-worktree');
            expect([box(), attached()]).toEqual(['', []]);
            await show('chat-a');
            expect([box(), attached()]).toEqual([MINE, [FILE]]);
          }
        },
        LIMIT,
      );
    });
  });
}
