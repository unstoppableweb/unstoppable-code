/** @jest-environment jsdom */
import { standIn } from '@/test/stand-in';
import {
  act,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type JSX,
  type ReactNode,
} from 'react';
import type * as ReactModule from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  appendContinuedParts,
  persistedMessageToRemoteControlMessage,
  type PersistedChatMessage,
} from '@canopy/agent-transcript';
import type { CanopyClient, ChatMessageEvent } from '@canopy/app-core';
import { useChatStoreApi } from '@canopy/app-state';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import { WEB_BRANDS } from '@canopy/brand/web';
import { botTriggerMessageText } from '@canopy/protocol/bots/bot-triggers';
import { RemoteTransportDisconnectedError } from '@canopy/protocol/remote-control';
import type {
  ChatInputDeliveryView,
  RemoteControlChatMessage,
} from '@canopy/protocol/remote-control/shell';
import {
  ChatPanel,
  PluginsPickerSaveRefusedError,
  RemoteControlPluginsPicker,
  type RemoteControlPluginsPickerProps,
} from '@canopy/ui-app';
import {
  acquirePanelContentElement,
  PanelContentRoot,
  resetPanelContentContainersForTests,
} from '@canopy/ui-app/panel-content-root';
import {
  getPanelLayoutViewModel,
  usePanelLayoutStore,
} from '@canopy/ui-app/panel-layout-store';
import { BrandProvider } from '@/components/brand-provider';
import {
  PairedChatsContext,
  type PairedChatSource,
} from '@/components/chat/paired-chat-thread';
import { keepKnownPluginLists } from '@/components/chat/use-direct-chat-projection';
import { RemoteContentImagePolicy } from '@/components/remote-content-image-policy';
import { dispatchReceiptlessRemoteCommand } from '@/lib/canopy-client/remote-shell-commands';
import { DirectControlError } from '@/lib/remote-control-direct/client';
import {
  ChatDraftOwnerProvider,
  dropChatDrafts,
  onReturnedSend,
  takeReturnedSends,
} from '@/lib/remote-control/chat-drafts';
import {
  refusedSend,
  withReturnedSends,
} from '@/lib/remote-control/returned-sends';
import {
  RemoteControlPluginSaveRefusedError,
  saveRemoteControlChatPluginSelections,
  saveRemoteControlDeferredPluginPolicy,
  saveRemoteControlStandalonePluginSelections,
} from '@/lib/remote-control/state-mutation-service';
import type * as TurnFilesModule from '../../../../../../packages/ui-app/src/code/TurnFiles';
import type * as ChatInputModule from '../chat/chat-input';
import type * as MessageRendererModule from '../chat/message-renderer';
import { WebWorkflowAgentTranscript } from '../chat/workflow-agent-transcript';
import {
  createRemoteControlPanelLayoutPersistence,
  REMOTE_CONTROL_DEFAULT_PANEL_LAYOUT,
  remoteControlPanelLayoutStorageKey,
  remoteControlPanelWorktreeKey,
} from '../panels/panel-layout-persistence';
import { renderRemoteControlPanelContent } from '../panels/remote-control-panel-registry';
import { useRemoteControlChatPanels } from '../panels/use-remote-control-chat-panels';
import {
  ChatTranscript,
  RemoteControlChatView,
} from '../remote-control-chat-view';
import { RemoteControlDeliveryList } from '../remote-control-delivery-list';
import type * as SharedChatPanelModule from '../remote-control-shared-chat-panel';
import {
  applyRemoteControlEntity,
  emptyRemoteControlShellState,
  worktreeChatListKey,
  type RemoteControlChatMessageView,
  type RemoteControlChatSummaryEntity,
} from '../remote-control-types';
import { registerChatDraftsSuite } from './chat-drafts-suite';
import { registerReturnedSendsSuite } from './returned-sends-suite';

type SharedPanelProps = Parameters<
  typeof SharedChatPanelModule.RemoteControlSharedChatPanel
>[0];
const mockPanel = jest.fn<void, [SharedPanelProps]>();
let mockUsesRealInput = false;
jest.mock('../remote-control-shared-chat-panel', () => {
  const actual = jest.requireActual<typeof SharedChatPanelModule>(
    '../remote-control-shared-chat-panel',
  );
  const Panel = actual.RemoteControlSharedChatPanel;
  return {
    ...actual,
    RemoteControlSharedChatPanel: (props: SharedPanelProps): ReactNode => {
      mockPanel(props);
      return mockUsesRealInput ? null : <Panel {...props} />;
    },
  };
});
type ChatInputProps = Parameters<typeof ChatInputModule.ChatInput>[0];
const mockRefusedSends: string[] = [];
function MockPlainInput(props: ChatInputProps): ReactNode {
  const { composerText, draftKey, setComposerText } = props;
  const shownRef = useRef(composerText);
  useLayoutEffect(() => {
    shownRef.current = composerText;
  }, [composerText]);
  useEffect(() => {
    if (draftKey === undefined) return undefined;
    const take = (): void => {
      const returned = takeReturnedSends(draftKey);
      if (returned.length === 0) return;
      const draft = { text: shownRef.current, fileReferences: [] };
      shownRef.current = withReturnedSends(draft, returned).text;
      setComposerText(shownRef.current);
    };
    take();
    return onReturnedSend(take);
  }, [draftKey, setComposerText]);
  return (
    <>
      <textarea
        key={props.composerKey ?? props.chatId}
        data-testid="composer-text"
        value={composerText}
        onChange={(event) => setComposerText(event.currentTarget.value)}
      />
      <button
        data-testid="composer-send"
        onClick={() => {
          void Promise.resolve(
            props.onSend({ text: composerText, fileReferences: [] }),
          ).catch((error: unknown) => {
            mockRefusedSends.push(composerText);
            expect(String(refusedSend(error).reason)).toMatch(
              /: (No answer|Portal queued send was discarded before delivery\.|Couldn't send your message\. This chat can't run in the background service yet\.)$/,
            );
          });
        }}
      />
    </>
  );
}
jest.mock('../chat/chat-input', () => {
  const actual =
    jest.requireActual<typeof ChatInputModule>('../chat/chat-input');
  const { ChatInput } = actual;
  return {
    ...actual,
    ChatInput: (props: ChatInputProps): ReactNode =>
      mockUsesRealInput ? (
        <ChatInput {...props} />
      ) : (
        <MockPlainInput {...props} />
      ),
  };
});
type Loaded = { readonly default: ComponentType<object> };
jest.mock('next/dynamic', () => ({
  __esModule: true,
  default: (load: () => Promise<Loaded | ComponentType<object>>) => {
    const { createElement, lazy, Suspense } =
      jest.requireActual<typeof ReactModule>('react');
    const Part = lazy(async () => {
      const part = await load();
      return 'default' in part ? part : { default: part };
    });
    return (props: object): JSX.Element =>
      createElement(Suspense, { fallback: null }, createElement(Part, props));
  },
}));
const mockDrawn: string[] = [];
jest.mock('../../../../../../packages/ui-app/src/code/TurnFiles', () => {
  const actual = jest.requireActual<typeof TurnFilesModule>(
    '../../../../../../packages/ui-app/src/code/TurnFiles',
  );
  const { TurnFiles } = actual;
  return {
    ...actual,
    TurnFiles: (props: Parameters<typeof TurnFiles>[0]): ReactNode => {
      mockDrawn.push(props.turnId);
      return <TurnFiles {...props} />;
    },
  };
});
jest.mock('../chat/message-renderer', () => {
  const actual = jest.requireActual<typeof MessageRendererModule>(
    '../chat/message-renderer',
  );
  const { ChatMessageRenderer } = actual;
  return {
    ...actual,
    ChatMessageRenderer: (
      props: Parameters<typeof ChatMessageRenderer>[0],
    ): ReactNode => {
      mockDrawn.push(props.message.localMessageId);
      return <ChatMessageRenderer {...props} />;
    },
  };
});

type Sent = Record<string, unknown>;
const CHAT_ID = 'chat-1';
const SCOPE = { worktreeId: 'worktree', chatId: CHAT_ID };

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;
let sent: Sent[] = [];
let answer: (args: Sent) => Promise<unknown>;

function fakeClient(overrides: object = {}): CanopyClient {
  const client = {
    capabilitiesFor: () => ({ chatDeliveryEditTokens: true }),
    command: (name: string, args: Sent) => {
      if (name !== 'chat.inputDelivery') return Promise.resolve();
      sent.push(args);
      return answer(args);
    },
    subscribe: () => () => undefined,
    subscribeOnboardingTipsSourceChange: () => () => undefined,
    ...overrides,
  };
  return standIn(
    new Proxy(client, {
      get: (target, key) =>
        Reflect.get(target, key) ?? (() => Promise.resolve()),
    }),
  );
}

function Seed({
  rows,
  messages,
}: {
  rows: readonly ChatInputDeliveryView[];
  messages: readonly RemoteControlChatMessage[];
}): null {
  useChatStoreApi()
    .getState()
    .hydrate(CHAT_ID, messages, {
      route: {
        scope: 'worktree',
        workspaceLocalId: 'project',
        worktreeLocalId: 'worktree',
      },
      inputDelivery: [...rows],
    });
  return null;
}

const panel = (
  rows: readonly ChatInputDeliveryView[],
  messages: readonly RemoteControlChatMessage[] = [],
  client = fakeClient(),
  requireLocalEdit = true,
): JSX.Element => (
  <CanopyClientProvider client={client}>
    <Seed rows={rows} messages={messages} />
    <ChatPanel
      chatId={CHAT_ID}
      queueActionsEnabled
      requireLocalEdit={requireLocalEdit}
    />
  </CanopyClientProvider>
);

const list = (
  rows: readonly ChatInputDeliveryView[],
  client = fakeClient(),
): JSX.Element => (
  <CanopyClientProvider client={client}>
    <RemoteControlDeliveryList
      rows={rows}
      target={{ projectId: 'project', ...SCOPE }}
      onError={() => undefined}
      onFocusedRowRemoved={() => undefined}
      send={async (request) => {
        await dispatchReceiptlessRemoteCommand(client, request);
      }}
    />
  </CanopyClientProvider>
);

const wait = (ms = 0): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
const all = (testId: string): HTMLElement[] => [
  ...container.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`),
];

async function show(element: JSX.Element): Promise<void> {
  act(() =>
    root.render(
      <ChatDraftOwnerProvider account="me" computer="laptop">
        {element}
      </ChatDraftOwnerProvider>,
    ),
  );
  await wait();
}

async function shown(testId: string, count = 1): Promise<HTMLElement[]> {
  for (let i = 0; i < 50 && all(testId).length < count; i += 1) await wait(20);
  expect(all(testId).length).toBeGreaterThanOrEqual(count);
  return all(testId);
}

async function press(label: string): Promise<void> {
  const button = [...container.querySelectorAll('button')].find(
    ({ textContent }) => textContent?.trim() === label,
  );
  if (!button) throw new Error(`There is no ${label} button`);
  act(() => button.click());
  await wait();
}

function type(text: string, [input] = all('input-delivery-editor')): void {
  act(() => {
    input?.focus();
    Reflect.set(HTMLTextAreaElement.prototype, 'value', text, input);
    input?.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function expectBefore(first: Element, second: Element): void {
  expect(
    first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
}

beforeEach(() => {
  sent = [];
  answer = () => Promise.resolve();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const EDITING: ChatInputDeliveryView = {
  id: 'row-1',
  revision: 3,
  state: 'editing',
  text: 'Sent from the browser',
  attachmentCount: 0,
  canWithdraw: false,
};
const CANCELLED: ChatInputDeliveryView = {
  ...EDITING,
  revision: 2,
  state: 'cancelled',
};

describe('editing a pending message from the browser', () => {
  const remoteError = (code: string, extra = {}) =>
    new DirectControlError({
      name: 'RpcRemoteError',
      message: 'Refused by the other computer.',
      code,
      ...extra,
    });
  const STALE = 'external.message_changed';

  const refuse = (action: string, error: Error) => {
    answer = (args) => {
      if (args.action !== action) return Promise.resolve();
      answer = () => Promise.resolve();
      return Promise.reject(error);
    };
  };

  async function pressEdit(surface = list) {
    await show(surface([CANCELLED]));
    act(() => all('input-delivery-edit')[0]?.click());
    await wait();
    const editToken = sent[0]?.editToken;
    return (revision: number, draft?: string) => {
      if (typeof editToken !== 'string' || !editToken)
        throw new Error('Edit did not supply a token');
      return show(
        surface([
          {
            ...EDITING,
            revision,
            editToken,
            ...(draft === undefined ? {} : { draft }),
          },
        ]),
      );
    };
  }

  it('leaves a row the computer opened alone until Edit is pressed here', async () => {
    await show(panel([EDITING]));
    const [input] = all('input-delivery-editor');
    expect(document.activeElement).not.toBe(input);
    type('Typed for the composer');
    await wait(400);
    expect(sent).toEqual([]);
    await show(<div />);
    await show(panel([EDITING], [], fakeClient(), false));
    expect(document.activeElement).toBe(all('input-delivery-editor')[0]);
  });

  it.each([
    ['the chat panel', panel],
    ['a standalone chat', list],
  ])(
    'opens and autosaves within its own session in %s',
    async (_name, surface) => {
      const row = await pressEdit((rows) => surface(rows));
      expect(sent).toEqual([
        expect.objectContaining({
          action: 'edit',
          rowRevision: 2,
          editToken: expect.stringMatching(/.+/),
        }),
      ]);
      await row(3);
      type('Mine');
      await wait(400);
      expect(sent.at(-1)).toMatchObject({
        action: 'save-draft',
        text: 'Mine',
        editToken: sent[0]?.editToken,
      });
      refuse('save', remoteError(STALE));
      await row(4, 'Mine');
      type('Mine, more');
      await show(
        surface([
          {
            ...EDITING,
            revision: 5,
            draft: 'Typed there',
            editToken: String(sent[0]?.editToken),
          },
        ]),
      );
      await press('Save');
      await press('Save');
      expect(sent.slice(-2)).toMatchObject([
        { action: 'save', rowRevision: 4 },
        { action: 'save', rowRevision: 5, text: 'Mine, more' },
      ]);
    },
  );

  it('sends an older computer no session, and still saves the draft', async () => {
    const older = fakeClient({ capabilitiesFor: () => ({}) });
    await pressEdit((rows) => list(rows, older));
    await show(list([EDITING], older));
    type('Older host');
    await wait(400);
    expect(sent).toMatchObject([
      { action: 'edit', rowRevision: 2 },
      { action: 'save-draft', text: 'Older host' },
    ]);
    expect(sent.some((args) => 'editToken' in args)).toBe(false);
  });

  it.each<[string, string, number, number[], number[], number]>([
    ['replaces the draft that was on screen', STALE, 3, [4], [], 4],
    ['cannot replace a draft that skipped ahead', STALE, 4, [], [6], 4],
    ['cannot replace a draft saved after the refusal', STALE, 4, [5], [6], 5],
    [
      'cannot replace any newer draft after another refusal',
      'external.state_changed',
      3,
      [4],
      [5],
      3,
    ],
  ])(
    'after a refused Save, sends nothing by itself and the next Save %s',
    async (_name, code, opened, before, after, retried) => {
      const row = await pressEdit();
      refuse('save', remoteError(code));
      await row(opened);
      type('Mine');
      for (const revision of before) await row(revision, 'Typed there');
      await press('Save');
      for (const revision of after) await row(revision, 'Typed there again');
      await wait(400);
      await press('Save');
      expect(sent.slice(1)).toMatchObject([
        { action: 'save', rowRevision: opened },
        { action: 'save', rowRevision: retried, text: 'Mine' },
      ]);
    },
  );

  it.each([
    ['before', true],
    ['after', false],
  ])(
    'edits the computer’s newer draft normally when a Close is refused %s it arrives',
    async (_name, refusedFirst) => {
      let refuseClose = () => {};
      answer = (args) =>
        args.action === 'close-editor'
          ? new Promise((_resolve, reject) => {
              refuseClose = () => reject(remoteError(STALE));
            })
          : Promise.resolve();
      const row = await pressEdit();
      await row(3);
      await press('Close');
      expect(sent.at(-1)).toMatchObject({
        action: 'close-editor',
        editToken: sent[0]?.editToken,
      });
      if (refusedFirst) refuseClose();
      await wait();
      await row(4, 'Typed there');
      refuseClose();
      await wait();
      type('Typed there, and mine');
      await wait(400);
      expect(sent.at(-1)).toMatchObject({
        action: 'save-draft',
        text: 'Typed there, and mine',
        editToken: sent[0]?.editToken,
      });
      await row(6, 'Typed there again');
      await press('Save');
      expect(sent.at(-1)).toMatchObject({ action: 'save', rowRevision: 4 });
    },
  );

  it.each([
    [
      'the connection dropped',
      new RemoteTransportDisconnectedError('chat:command'),
    ],
    ['the call timed out', remoteError('timeout')],
    [
      'the session shut down mid-call',
      remoteError('shut_down', { outcome: 'unknown' }),
    ],
  ])(
    'keeps an Edit whose answer never came because %s',
    async (_name, error) => {
      refuse('edit', error);
      const row = await pressEdit();
      await row(3);
      type('Mine');
      await wait(400);
      expect(sent.at(-1)).toMatchObject({
        action: 'save-draft',
        text: 'Mine',
        editToken: sent[0]?.editToken,
      });
    },
  );

  it('says why an agent’s message was refused, never the stored code', async () => {
    const reasons = {
      'agent_send:not_found':
        'The chat that sent this message, or this chat, is no longer available.',
      'agent_send:from_a_newer_version':
        "The sender's message couldn't be verified.",
      'agent_send:authorization_conflict. Falling back to ordinary delivery.':
        'The sender can no longer message this chat. Falling back to ordinary delivery.',
      'The active turn no longer accepts steering.':
        'The active turn no longer accepts steering.',
    };
    await show(
      panel(
        Object.keys(reasons).map((reason) => ({
          ...CANCELLED,
          id: reason,
          reason,
        })),
      ),
    );
    for (const text of Object.values(reasons))
      expect(container.textContent).toContain(text);
    expect(container.textContent).not.toContain('agent_send');
  });
});

describe('a paired computer’s transcript', () => {
  const message = (
    messageId: string,
    role: 'user' | 'assistant',
    text: string,
    extra: Partial<RemoteControlChatMessage> = {},
  ): RemoteControlChatMessage => ({
    messageId,
    chatId: CHAT_ID,
    role,
    status: 'complete',
    text,
    createdAtMs: 1_700_000_000_000,
    ...extra,
  });

  it('loads images only over https from other sites, and requests nothing else it names', async () => {
    const blocked = {
      data: 'data:image/png;base64,iVBORw0KGgo=',
      network: '//evil.example/b.png',
      unc: '\\\\\\\\evil.example\\\\c.png',
      relative: 'pic.png',
      root: '/invite/abc/accept',
      http: 'http://images.example/d.png',
      file: 'file:///etc/passwd',
      sameSite: `https://${window.location.host}/auth/consume?code=1`,
    };
    const text = Object.entries({
      https: 'https://images.example/a.png',
      ...blocked,
    })
      .map(([name, src]) => `![${name}](${src})`)
      .join('\n\n');
    await show(
      <RemoteContentImagePolicy>
        {panel(
          [],
          [
            message('m-0', 'user', 'Show me'),
            message('m-1', 'assistant', text),
          ],
        )}
      </RemoteContentImagePolicy>,
    );
    const unavailable = await shown('markdown-image-unavailable', 8);
    expect(unavailable.map(({ textContent }) => textContent)).toEqual(
      Object.keys(blocked).map((name) => `${name} (image unavailable)`),
    );
    expect(
      [...container.querySelectorAll('img')].map(({ alt }) => alt),
    ).toEqual(['https']);
    expect(container.innerHTML).not.toMatch(
      /evil\.example|\/invite\/abc|\/auth\/consume/,
    );
  });

  it.each([false, true])(
    'shows text before the tool call written after it, from a row per block: %s',
    async (rowPerBlock) => {
      const tool = { toolUseId: 'tu-1', toolName: 'Grep' };
      const tools: PersistedChatMessage['blocks'] = [
        { type: 'tool_use', ...tool, input: '{"pattern":"readRun"}' },
        { type: 'tool_result', ...tool, output: 'a.ts:1', isError: false },
      ];
      const intro = { type: 'text', text: 'I will search.' } as const;
      const project = (
        id: string,
        role: 'user' | 'assistant',
        blocks: PersistedChatMessage['blocks'],
        timestamp: number,
      ) =>
        persistedMessageToRemoteControlMessage({
          scope: 'worktree',
          chatId: CHAT_ID,
          message: { id, role, blocks, timestamp },
        });
      const reply = project(
        'm-1',
        'assistant',
        rowPerBlock ? [intro] : [intro, ...tools],
        2,
      );
      const continued = project('m-1:2', 'assistant', tools, 2);
      await show(
        panel(
          [],
          [
            project('m-0', 'user', [{ type: 'text', text: 'Find it' }], 1),
            rowPerBlock
              ? {
                  ...reply,
                  parts: appendContinuedParts(reply, continued.parts ?? []),
                }
              : reply,
            project('m-2', 'assistant', [{ type: 'text', text: 'Found.' }], 3),
          ],
        ),
      );
      const [group] = await shown('chat-tool-step-group');
      const text = all('chat-message-content').find(({ textContent }) =>
        textContent?.includes('I will search.'),
      );
      const toggle = group?.querySelector<HTMLElement>('button[aria-expanded]');
      if (!group || !text || !toggle) throw new Error('The reply is missing');
      expectBefore(text, group);
      expect(group.textContent).not.toContain('readRun');
      act(() => toggle.click());
      expect(group.textContent).toContain('readRun');
    },
  );

  it('shows a workflow agent’s text before its tool call too', async () => {
    const line = JSON.stringify({
      type: 'assistant',
      uuid: 'a1',
      timestamp: '2026-12-07T10:00:01.000Z',
      message: {
        id: 'm1',
        role: 'assistant',
        content: [
          { type: 'text', text: 'I will search.' },
          { type: 'tool_use', id: 'tu-1', name: 'Grep', input: {} },
        ],
      },
    });
    const agentTranscripts = {
      supports: () => true,
      read: async () => ({ kind: 'transcript', lines: [line] }),
    };
    await show(
      <CanopyClientProvider
        client={fakeClient({ workflowRuns: { agentTranscripts } })}
      >
        <WebWorkflowAgentTranscript
          scope={{ workspaceId: 'project', ...SCOPE }}
          runId="wf_1"
          agentId="agent-1"
          resultPreview="Preview"
        />
      </CanopyClientProvider>,
    );
    const [text] = await shown('chat-message-content');
    const [tool] = await shown('chat-tool-call');
    if (text && tool) expectBefore(text, tool);
  });

  it('shows each Bot trigger as one row with its source, title, link and body, and other wake-ups as before', async () => {
    const event = (id: string, kind: string, text: string) =>
      message(id, 'user', text, { watcherFired: { kind } });
    const pullRequest = 'https://github.com/example/app/pull/13842';
    const issue = 'https://linear.app/example/issue/ENG-1';
    await show(
      panel(
        [],
        [
          event(
            'e-1',
            'bot-trigger:v1:github:caught-up',
            botTriggerMessageText({
              title: 'CI failed on #13842',
              url: pullRequest,
              body: 'Two checks failed.',
            }),
          ),
          event('e-2', 'bot-trigger:v1:webhook:live', 'Webhook call'),
          event(
            'e-3',
            'bot-trigger:v1:linear:live',
            botTriggerMessageText({ title: '', url: issue, body: '' }).trim(),
          ),
          event('w-1', 'Pipeline completion (Deploy)', 'Deploy finished.'),
        ],
      ),
    );
    const rows = await shown('bot-trigger-event', 3);
    expect(rows.map(({ textContent }) => textContent)).toEqual([
      expect.stringMatching(/^GitHub: CI failed on #13842 \(caught up\)/),
      expect.stringMatching(/^Webhook: Webhook call(?!.*caught up)/),
      expect.stringMatching(/^Linear: Untitled event/),
    ]);
    expect(
      all('bot-trigger-event-open').map((link) => [
        link.getAttribute('href'),
        link.getAttribute('target'),
      ]),
    ).toEqual([
      [pullRequest, '_blank'],
      [issue, '_blank'],
    ]);
    expect(rows.map((row) => row.getAttribute('aria-expanded'))).toEqual([
      'false',
      null,
      null,
    ]);
    expect(container.textContent).not.toContain('Two checks failed.');
    act(() => rows[0]?.click());
    expect(container.textContent).toContain('Two checks failed.');
    expect(all('wake-turn-boundary')[0]?.textContent).toContain(
      'Woke up: Pipeline completion (Deploy)',
    );
  });

  type Note = { id: string; verified: boolean; reply?: string };
  const sender = (verified: boolean) =>
    ({
      kind: 'external_agent',
      connectionId: '00000000-0000-4000-8000-000000000001',
      clientName: 'Helper',
      verified,
      userId: '00000000-0000-4000-8000-000000000002',
    }) as const;
  const inPanel = (notes: Note[]) =>
    panel(
      [],
      [
        message('prompt', 'user', 'Start'),
        ...notes.flatMap(({ id, verified, reply }) => [
          message(id, 'user', `Note ${id}`, {
            continuesTurn: true,
            parts: [{ kind: 'steering', data: {} }],
            agentSent: sender(verified),
          }),
          ...(reply ? [message(`${id}-reply`, 'assistant', reply)] : []),
        ]),
      ].map((entry, index) => ({ ...entry, createdAtMs: 2_000 + index })),
    );
  const inRemoteControl = (notes: Note[]) => {
    const view = (localMessageId: string, content: string) => ({
      scope: 'worktree' as const,
      localChatId: CHAT_ID,
      localMessageId,
      workspaceLocalId: 'project',
      worktreeLocalId: 'worktree',
      status: 'complete' as const,
      content,
      occurredAt: '2026-12-07T10:00:00.000Z',
    });
    return (
      <CanopyClientProvider client={fakeClient()}>
        <ChatTranscript
          messages={notes.flatMap(({ id, verified, reply }) => [
            {
              ...view(id, `Note ${id}`),
              role: 'user',
              parts: [{ kind: 'prompt_source', data: { source: 'automated' } }],
              agentSent: sender(verified),
            },
            ...(reply
              ? [{ ...view(`${id}-reply`, reply), role: 'assistant' as const }]
              : []),
          ])}
          hydrating={false}
          turnInFlight={false}
          chatId={CHAT_ID}
        />
      </CanopyClientProvider>
    );
  };

  it.each([
    ['the chat panel', inPanel],
    ['Remote Control', inRemoteControl],
  ])(
    'groups an agent’s consecutive messages under one sender and one time in %s, repeating an unverified app’s warning',
    async (_name, render) => {
      const has = async (testId: string, notes: Note[]) => {
        await show(render(notes));
        return (await shown('agent-sent-message', notes.length)).map(
          (box) => box.querySelector(`[data-testid="${testId}"]`) !== null,
        );
      };
      const notes = (verified: boolean, reply?: string): Note[] => [
        { id: 'a', verified, reply },
        { id: 'b', verified },
        { id: 'c', verified },
      ];
      const FROM = 'agent-sent-from-line';
      const STAMP = 'agent-sent-stamp';
      expect(await has(FROM, notes(true))).toEqual([true, false, false]);
      expect(await has(STAMP, notes(true))).toEqual([false, false, true]);
      expect(container.textContent).not.toContain('Sent automatically');
      expect(
        await has('agent-sent-continuation-unverified', notes(false)),
      ).toEqual([false, true, true]);
      const interrupted = notes(true, 'On it.');
      expect(await has(FROM, interrupted)).toEqual([true, true, false]);
      expect(await has(STAMP, interrupted)).toEqual([true, false, true]);
    },
  );

  const AUTOMATIC = [
    'Sent automatically · re-sent an automatic message',
    'Sent automatically · continued an automatic message',
  ];
  const TYPED = [
    'Sent automatically · re-sent your last message',
    'Sent automatically: Text of continue',
  ];
  const transcripts: [
    string,
    (messages: RemoteControlChatMessage[]) => JSX.Element,
  ][] = [
    ['the chat panel', (messages) => panel([], messages)],
    [
      'Remote Control',
      (messages) => (
        <CanopyClientProvider client={fakeClient()}>
          <ChatTranscript
            messages={messages.map((saved) => ({
              scope: 'worktree',
              localChatId: CHAT_ID,
              localMessageId: saved.messageId,
              workspaceLocalId: 'project',
              worktreeLocalId: 'worktree',
              role: saved.role,
              status: 'complete',
              content: saved.text,
              occurredAt: new Date(saved.createdAtMs).toISOString(),
              parts: saved.parts,
              ...(saved.agentSent && { agentSent: saved.agentSent }),
            }))}
            hydrating={false}
            turnInFlight={false}
            chatId={CHAT_ID}
          />
        </CanopyClientProvider>
      ),
    ],
  ];
  const senders: [string, string, Partial<PersistedChatMessage>, string[]][] = [
    [
      'another agent',
      'first',
      {
        userMessageSource: 'agent',
        agentSent: {
          kind: 'managed_delegate',
          delegationId: 'delegation-1',
          title: 'Helper',
        },
      },
      AUTOMATIC,
    ],
    [
      'a wake-up',
      'first',
      { userMessageSource: 'watcher', watcherFired: { kind: 'timer' } },
      AUTOMATIC,
    ],
    ['a schedule', 'automation-1', { userMessageSource: 'human' }, AUTOMATIC],
    ['a person', 'first', { userMessageSource: 'human' }, TYPED],
    ['a sender the chat never saved', 'first', {}, TYPED],
  ];
  describe.each(transcripts)('in %s', (_name, render) => {
    it.each(senders)(
      'a Resume names the message of %s it continued',
      async (_sender, id, sentBy, names) => {
        const saved = (
          messageId: string,
          more: Partial<PersistedChatMessage>,
        ): RemoteControlChatMessage =>
          persistedMessageToRemoteControlMessage({
            scope: 'worktree',
            workspaceLocalId: 'project',
            worktreeLocalId: 'worktree',
            chatId: CHAT_ID,
            message: {
              id: messageId,
              role: 'user',
              timestamp: 1_000,
              blocks: [{ type: 'text', text: `Text of ${messageId}` }],
              ...more,
            },
          });
        const resumed = ['resend', 'continue'].map((resume) =>
          saved(resume, {
            userMessageSource: 'auto_resume',
            autoResume: {
              reason: 'app_shutdown',
              resumesUserMessageId: id,
              resendsUserMessage: resume === 'resend',
            },
          }),
        );
        await show(render([saved(id, sentBy), ...resumed]));
        expect(
          (await shown('auto-resume-marker-attribution', names.length)).map(
            ({ textContent }) => textContent,
          ),
        ).toEqual(names);
      },
    );
  });
});

type Summary = RemoteControlChatSummaryEntity;
type State = ReturnType<typeof emptyRemoteControlShellState>;
type ViewProps = Parameters<typeof RemoteControlChatView>[0];
type Plugins = RemoteControlPluginsPickerProps['selections'];
const COMPUTER = {
  kind: 'worktree',
  workspaceLocalId: 'project',
  worktreeLocalId: 'worktree',
} as const;
const CLOUD = { ...COMPUTER, workspaceLocalId: 'cloud:project' } as const;
type Host = typeof COMPUTER | typeof CLOUD;
const ACCEPTED = { commandId: 'command', queuedWhileReconnecting: false };

const listed = (
  chatIds: readonly string[],
  facts: Partial<Summary> = {},
  { workspaceLocalId, worktreeLocalId }: Host = COMPUTER,
): State => ({
  ...emptyRemoteControlShellState('active'),
  worktreeChatLists: {
    [worktreeChatListKey(workspaceLocalId, worktreeLocalId)]: 'loaded',
  },
  chatSummaries: chatIds.map((chatId, order) => ({
    localId: chatId,
    chatId,
    scope: 'worktree',
    workspaceLocalId,
    worktreeLocalId,
    title: chatId,
    order,
    ...facts,
  })),
});
const chatView = (
  client: CanopyClient,
  state: State,
  props: Partial<ViewProps> = {},
): JSX.Element => (
  <CanopyClientProvider client={client}>
    <BrandProvider brand={WEB_BRANDS[0]}>
      <RemoteControlChatView
        sessionId="direct"
        state={state}
        target={COMPUTER}
        visibleStatus="active"
        commandsDisabled={false}
        hydrating={false}
        hideChatTabBar
        onSendCommand={() => Promise.resolve(ACCEPTED)}
        {...props}
      />
    </BrandProvider>
  </CanopyClientProvider>
);
const only = (...collectionIds: string[]): Plugins => ({
  collectionIds,
  skillRefs: [],
  pluginRefs: [],
});

describe('the message box of a task that gets its first chat', () => {
  const FIRST = 'The first message';
  const DRAFT = 'Half a question';
  let client: CanopyClient;
  let messages: Sent[];
  let first: PromiseWithResolvers<typeof ACCEPTED & { chatId?: string }>;

  beforeEach(() => {
    client = fakeClient();
    messages = [];
    first = Promise.withResolvers();
  });
  afterEach(() => {
    dropChatDrafts();
    expect(mockRefusedSends.splice(0)).toEqual([]);
  });

  const onSendCommand: ViewProps['onSendCommand'] = ({
    type: name,
    payload,
  }) => {
    if (name !== 'portal.chat.send') return Promise.resolve(ACCEPTED);
    messages.push({ ...Object(payload) });
    return messages.length === 1 ? first.promise : Promise.resolve(ACCEPTED);
  };
  const answerFirst = async (chatId: string): Promise<void> => {
    first.resolve({ ...ACCEPTED, chatId });
    await wait();
  };
  const failFirst = async (): Promise<void> => {
    first.reject(new Error('No answer'));
    await wait();
  };
  const box = (host: ParentNode = container): HTMLTextAreaElement => {
    const input = host.querySelector('[data-testid="composer-text"]');
    if (!(input instanceof HTMLTextAreaElement)) throw new Error('No box');
    return input;
  };
  const write = (text: string, input = box()): void => type(text, [input]);
  const send = async (text: string): Promise<void> => {
    write(text);
    act(() => all('composer-send')[0]?.click());
    await wait();
  };
  const open = async (
    chatIds: readonly string[],
    {
      host = COMPUTER,
      facts,
      state,
      pending = false,
    }: {
      host?: Host;
      facts?: Partial<Summary>;
      state?: Partial<State>;
      pending?: boolean;
    } = {},
  ): Promise<HTMLTextAreaElement> => {
    await show(
      chatView(
        client,
        { ...listed(chatIds, facts, host), ...state },
        {
          target: host,
          transcriptPending: pending,
          onSendCommand,
          effectiveWorktreeChatId: chatIds[0],
        },
      ),
    );
    return box();
  };
  const sentText = (text: string, extra: Sent = {}): unknown =>
    expect.objectContaining({ text, ...extra });

  describe('in a pane', () => {
    const PLACE = { sessionId: 'direct', ...COMPUTER };
    const LAYOUT = remoteControlPanelWorktreeKey(PLACE);
    const TITLE = 'Move the payroll';
    const ignoreActivation = (): void => undefined;
    const HOST_STATE = { viewModeReady: true };
    let page: HTMLDivElement;
    beforeEach(() => {
      page = document.createElement('div');
      document.body.append(page);
      usePanelLayoutStore
        .getState()
        .initializeLayout(LAYOUT, REMOTE_CONTROL_DEFAULT_PANEL_LAYOUT);
    });
    afterEach(() => {
      act(() => {
        root.render(null);
        usePanelLayoutStore.getState().disposeLayout(LAYOUT);
      });
      resetPanelContentContainersForTests();
      page.remove();
    });

    interface PanesProps {
      state: State;
      active?: string;
      onShown?: () => void;
    }
    function Panes({ state, active, onShown }: PanesProps) {
      useEffect(() => onShown?.(), [onShown]);
      useRemoteControlChatPanels({
        worktreeKey: LAYOUT,
        chats: state.chatSummaries,
        activeChatId: active,
        onChatActivated: ignoreActivation,
        worktreeListed: true,
      });
      return (
        <PanelContentRoot
          worktreeKey={LAYOUT}
          hostState={HOST_STATE}
          renderPanelContent={(pane) =>
            pane.kind === 'chat'
              ? renderRemoteControlPanelContent(pane, {
                  sessionId: 'direct',
                  state,
                  target: COMPUTER,
                  visibleStatus: 'active',
                  commandsDisabled: false,
                  hydrating: false,
                  onSendCommand,
                  effectiveWorktreeChatId: active,
                  onSelectedChatIdChange: () => undefined,
                  codeSelection: null,
                  codeSelectionNonce: 0,
                  onOpenCode: () => undefined,
                  onFilesRenamed: () => undefined,
                  onCloseCode: () => undefined,
                })
              : null
          }
        />
      );
    }
    const chatPane = () => {
      const group = getPanelLayoutViewModel(LAYOUT)?.groups.find(({ tabs }) =>
        tabs.some(({ kind }) => kind === 'chat'),
      );
      if (!group) throw new Error('No chat pane');
      return group;
    };
    const showPanes = async (
      chatIds: readonly string[],
      active?: string,
    ): Promise<HTMLTextAreaElement> => {
      await show(
        <CanopyClientProvider client={client}>
          <Panes state={listed(chatIds)} active={active} />
        </CanopyClientProvider>,
      );
      return paneBox();
    };
    function PairedPage({
      sources: [first = null, last = first],
      ...panes
    }: PanesProps & { sources: readonly (PairedChatSource | null)[] }) {
      const [source, setSource] = useState(first);
      const showLast = useCallback(() => setSource(last), [last]);
      return (
        <PairedChatsContext.Provider value={source}>
          <Panes {...panes} onShown={showLast} />
        </PairedChatsContext.Provider>
      );
    }
    let visits = 0;
    const pairedTabs = async (
      chatIds: readonly string[],
      ...lists: readonly ({ read: boolean; failure?: string } | null)[]
    ): Promise<(string | undefined)[]> => {
      const all = listed(chatIds, { title: TITLE });
      const state = {
        ...all,
        chatSummaries: all.chatSummaries.map((chat, index) =>
          index === 0 ? { ...chat, title: 'chat' } : chat,
        ),
      };
      const chats = {
        pending: false,
        served: true,
        selected: true,
        failure: null,
        summaries: state.chatSummaries,
        placeOf: () => null,
        refresh: () => undefined,
      };
      const sources = lists.map(
        (list): PairedChatSource | null =>
          list && {
            core: standIn({}),
            chats: { ...chats, ...list },
            sharesChats: true,
            serves: () => false,
          },
      );
      visits += 1;
      await show(
        <CanopyClientProvider client={client}>
          <PairedPage
            key={visits}
            sources={sources}
            state={state}
            active={chatIds[0]}
          />
        </CanopyClientProvider>,
      );
      return chatPane().tabs.map(({ title }) => title);
    };
    const paneBox = (): HTMLTextAreaElement => {
      const { tabs, activePanelId } = chatPane();
      const tab = tabs.find(({ panelId }) => panelId === activePanelId);
      const host = acquirePanelContentElement(
        LAYOUT,
        tab?.contentId ?? activePanelId ?? '',
      );
      if (host.parentElement !== page) page.append(host);
      return box(host);
    };

    it.each([
      ['listed', false],
      ['named before it is listed', true],
    ])(
      'keeps its text and focus when the chat is %s, also through pinning, every chat keeps its own draft, and a paired computer’s saved tabs bring back no title and no chat that is gone',
      async (_when, named) => {
        await showPanes([]);
        const before = await showPanes([], named ? 'chat-1' : undefined);
        write(DRAFT, before);
        expect(await showPanes(['chat-1'], 'chat-1')).toBe(before);
        expect(chatPane().tabs.map(({ panelId }) => panelId)).toEqual([
          'panel-chat-chat-1',
        ]);
        expect(document.activeElement).toBe(before);
        for (const pinned of [true, false]) {
          act(() =>
            usePanelLayoutStore
              .getState()
              .setTabPinned(
                LAYOUT,
                chatPane().groupId,
                'panel-chat-chat-1',
                pinned,
              ),
          );
          expect(paneBox()).toBe(before);
        }
        expect(before.value).toBe(DRAFT);

        const both = ['chat-1', 'chat-2'];
        const second = await showPanes(both, 'chat-2');
        expect(second.value).toBe('');
        write('For the second', second);
        expect((await showPanes(both, 'chat-1')).value).toBe(DRAFT);
        expect((await showPanes(both, 'chat-2')).value).toBe('For the second');

        const saved = new Map<string, string>();
        const texts = (): string => [...saved.values()].join();
        let refuses: 'reads' | 'changes' | undefined;
        const layouts = createRemoteControlPanelLayoutPersistence(
          PLACE,
          {
            getItem: (key) => {
              if (refuses === 'reads') throw new DOMException();
              return saved.get(key) ?? null;
            },
            setItem: (key, value) => {
              if (refuses === 'changes' && saved.has(key))
                throw new DOMException('', 'QuotaExceededError');
              saved.set(key, value);
            },
            removeItem: (key) => void saved.delete(key),
          },
          undefined,
          undefined,
          undefined,
          true,
          true,
        );
        const stop = layouts.subscribe(LAYOUT);
        const titled = ['chat', TITLE];
        expect(await pairedTabs(both, { read: true })).toEqual(titled);
        stop();
        expect(layouts.saveCurrentLayout(LAYOUT, 'Mine')).toBe('saved');
        const live = remoteControlPanelLayoutStorageKey({
          ...PLACE,
          worktreeLocalId: 'worktree:files-and-chats',
        });
        const namedKey = [...saved.keys()].find((key) =>
          key.endsWith(':named'),
        );
        expect([...saved.keys()]).toEqual(
          expect.arrayContaining([live, namedKey]),
        );
        expect(texts()).toContain('panel-chat-chat-2');
        expect(texts()).not.toContain(TITLE);

        const old = usePanelLayoutStore.getState().serializeLayout(LAYOUT);
        const list = JSON.stringify([{ id: 'old', name: 'Mine', layout: old }]);
        const open = async (mine: string): Promise<void> => {
          for (const key of [live, namedKey?.replace(':named', '') ?? ''])
            saved.set(key, JSON.stringify(old));
          saved.set(namedKey ?? '', mine);
          expect(texts()).toContain(TITLE);
          await pairedTabs([], { read: false });
          await act(async () => {
            usePanelLayoutStore.getState().disposeLayout(LAYOUT);
            await layouts.ensureLayout(LAYOUT);
          });
        };
        refuses = 'reads';
        await open(list);
        expect(chatPane().tabs).toHaveLength(1);
        refuses = 'changes';
        await open(list.slice(0, -1));
        expect(layouts.named.list()).toEqual([]);
        await open(list);
        expect(layouts.named.list()).toEqual([{ id: 'old', name: 'Mine' }]);
        const untitled = ['chat', 'chat'];
        expect(chatPane().tabs.map(({ title }) => title)).toEqual(untitled);
        expect(texts()).not.toContain(TITLE);
        expect(await pairedTabs(both, { read: true })).toEqual(titled);
        act(() => void layouts.applyLayout(LAYOUT, { id: 'old' }));
        expect(chatPane().tabs.map(({ title }) => title)).toEqual(titled);

        for (const lists of [
          [{ read: false }],
          [{ read: true, failure: 'No answer' }],
          [null],
          [{ read: true }, { read: false }],
        ])
          expect(await pairedTabs([], ...lists)).toHaveLength(2);
        await pairedTabs([], { read: true });
        expect(chatPane().tabs.map(({ panelId }) => panelId)).toEqual([
          'panel-chat',
        ]);
      },
    );
  });

  const unused = { cloudTitleIsPlaceholder: true as const };
  it.each<[string, boolean, string, Parameters<typeof open>[1]]>([
    ['keeps its text in a new chat', true, 'chat-1', {}],
    [
      'starts empty in a chat with a conversation',
      false,
      'chat-1',
      { facts: { messageCount: 2 } },
    ],
    [
      'keeps its text in a cloud chat nobody has used',
      true,
      'cloud:unused',
      { host: CLOUD, facts: unused },
    ],
    [
      'starts empty in a cloud chat whose messages are still loading',
      false,
      'cloud:used',
      { host: CLOUD, facts: unused, pending: true },
    ],
  ])('%s, and sends to that chat', async (_what, keeps, chatId, options) => {
    const before = await open([], { host: options?.host });
    write(DRAFT);
    const after = await open([chatId], options);
    expect([after === before, after.value]).toEqual([
      keeps,
      keeps ? DRAFT : '',
    ]);
    await send('For this chat');
    expect(messages).toEqual([sentText('For this chat', { chatId })]);
  });

  it('keeps a follow-up for the cloud chat reserved for a first message that waits, and out of any other', async () => {
    const reserving = (
      status: 'held' | 'sent',
    ): Parameters<typeof open>[1] => ({
      host: CLOUD,
      state: {
        worktrees: [
          {
            localId: 'worktree',
            workspaceLocalId: CLOUD.workspaceLocalId,
            branch: 'task',
            cloudFirstMessage: {
              chatId: 'reserved',
              text: status === 'held' ? FIRST : null,
              status,
              error: null,
            },
          },
        ],
      },
    });
    await open([], reserving('held'));
    write(DRAFT);
    expect((await open(['cloud:other'], reserving('held'))).value).toBe('');
    const before = await open([], reserving('held'));
    expect(before.value).toBe(DRAFT);
    const after = await open(['cloud:reserved'], {
      ...reserving('sent'),
      pending: true,
    });
    expect(after).toBe(before);
    expect(after.value).toBe(DRAFT);
  });

  it('never moves a follow-up into another chat listed first, nor that chat’s message out of it', async () => {
    await open([]);
    await send(FIRST);
    write('A follow-up');
    expect((await open(['other'])).value).toBe('');
    expect(container.textContent).not.toContain('A follow-up');
    await send('For the other chat');
    await answerFirst('mine');
    expect(messages).toEqual([
      sentText(FIRST),
      sentText('For the other chat', { chatId: 'other' }),
    ]);
  });

  it('takes the speed and project folder chosen for the first message along', async () => {
    const state: Partial<State> = {
      workspaces: [
        {
          localId: 'project',
          name: 'Project',
          type: 'multi-repo',
          repos: [
            { id: 'repo-1', name: 'One', repoPath: 'one' },
            { id: 'repo-2', name: 'Two', repoPath: 'two' },
          ],
        },
      ],
    };
    await open([], { state });
    act(() => {
      const shownPanel = mockPanel.mock.lastCall?.[0];
      shownPanel?.onFastModeChange?.(true);
      shownPanel?.onSelectRepo?.('repo-2');
    });
    await send(FIRST);
    await answerFirst('chat-1');
    await open(['chat-1'], { state, facts: { messageCount: 2 } });
    await send('A follow-up');
    expect(messages[1]).toEqual(
      sentText('A follow-up', {
        chatId: 'chat-1',
        modelConfig: expect.objectContaining({ fastMode: true }),
        selectedRepoId: 'repo-2',
      }),
    );
  });

  const ownChat = (host: Host): string => {
    if (host !== CLOUD) return 'chat-1';
    const id = messages[0]?.startedChatId;
    if (typeof id !== 'string' || !id)
      throw new Error('The first message does not name its chat');
    return id;
  };

  it.each([
    ['a computer’s chat that shows it', COMPUTER, true],
    ['a computer’s chat listed before it', COMPUTER, false],
    ['its cloud chat', CLOUD, false],
  ])(
    'gets a first message that failed back in %s',
    async (_where, host, arrived) => {
      await open([], { host });
      await send(FIRST);
      const chatId = ownChat(host);
      const after = await open([chatId], {
        host,
        ...(arrived && {
          facts: { messageCount: 1 },
          state: {
            chatMessages: [
              {
                scope: 'worktree',
                localChatId: chatId,
                localMessageId: String(messages[0]?.userMessageId),
                workspaceLocalId: host.workspaceLocalId,
                worktreeLocalId: host.worktreeLocalId,
                role: 'user',
                status: 'complete',
                content: FIRST,
                occurredAt: new Date(2_000).toISOString(),
              },
            ],
          },
        }),
      });
      expect(after.value).toBe('');
      await failFirst();
      expect(mockRefusedSends.splice(0)).toEqual([FIRST]);
      expect(box().value).toBe(FIRST);
      if (arrived)
        expect(all('remote-control-chat-send-error')).toHaveLength(1);
      else if (host === COMPUTER) expect((await open([])).value).toBe(FIRST);
    },
  );

  it.each([
    ['a cloud chat', 'is sent', CLOUD, 'A follow-up'],
    [
      'a cloud chat',
      'fails, and adds that one',
      CLOUD,
      `A follow-up\n\n${FIRST}`,
    ],
    ['a computer’s chat', 'is sent', COMPUTER, 'A follow-up'],
  ])(
    'keeps a follow-up typed before %s was listed when the first message %s',
    async (_where, _outcome, host, kept) => {
      const before = await open([], { host });
      await send(FIRST);
      write('A follow-up');
      const chatId = ownChat(host);
      const after = await open([chatId], { host });
      if (host === CLOUD) expect(after).toBe(before);
      await (kept.includes(FIRST) ? failFirst() : answerFirst(chatId));
      expect(mockRefusedSends.splice(0)).toEqual(
        kept.includes(FIRST) ? [FIRST] : [],
      );
      expect(box().value).toBe(kept);
    },
  );

  it.each(['answers with a refusal', 'fails the command'])(
    'keeps the text of a message the computer refuses over a saved secret, when it %s (CAN-3166)',
    async (how) => {
      const reason =
        "Couldn't send your message. This chat can't run in the background service yet.";
      const copied: string[] = [];
      const before = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: (details: string): Promise<void> => {
            copied.push(details);
            return Promise.resolve();
          },
        },
      });
      try {
        await open(['chat-1']);
        await send(FIRST);
        if (how === 'fails the command') first.reject(new Error(reason));
        else first.resolve({ ...ACCEPTED, ...{ ok: false, error: reason } });
        await wait();
        expect(messages).toEqual([sentText(FIRST)]);
        expect(mockRefusedSends.splice(0)).toEqual([FIRST]);
        expect(box().value).toBe(FIRST);
        expect(container.textContent).toContain("Couldn't send your message.");
        expect(container.textContent).not.toContain(reason);
        await press('Copy details');
        expect(copied).toEqual([reason]);
      } finally {
        if (before) Object.defineProperty(navigator, 'clipboard', before);
        else Reflect.deleteProperty(navigator, 'clipboard');
      }
    },
  );

  it('puts a follow-up after what was typed since, never over it', async () => {
    await open([]);
    await send(FIRST);
    write('A follow-up');
    await open(['chat-1']);
    write('Newer');
    await answerFirst('chat-1');
    expect(box().value).toBe('Newer\n\nA follow-up');
    write('');
    expect(box().value).toBe('');
  });

  it.each([true, false])(
    'holds a follow-up sent in the listed cloud chat until the first message is sent: %s, else gives both back',
    async (answered) => {
      await open([], { host: CLOUD });
      await send(FIRST);
      const chatId = ownChat(CLOUD);
      await open([chatId], { host: CLOUD });
      await send('A follow-up');
      expect(messages).toEqual([sentText(FIRST)]);
      expect(mockPanel.mock.lastCall?.[0].queuedMessages).toEqual([
        sentText('A follow-up'),
      ]);
      await (answered ? answerFirst(chatId) : failFirst());
      expect(messages.slice(1)).toEqual(
        answered ? [sentText('A follow-up', { chatId })] : [],
      );
      expect(mockRefusedSends.splice(0)).toEqual(
        answered ? [] : [FIRST, 'A follow-up'],
      );
      expect(box().value).toBe(answered ? '' : `${FIRST}\n\nA follow-up`);
    },
  );

  it('keeps its text in the next first chat once an earlier one is gone', async () => {
    await open([]);
    await send(FIRST);
    await answerFirst('chat-1');
    await open(['chat-1'], { facts: { messageCount: 2 } });
    const before = await open([]);
    write(DRAFT);
    expect(await open(['chat-2'])).toBe(before);
    expect(before.value).toBe(DRAFT);
  });
});

describe('choosing plugins for a chat on another computer', () => {
  const onChange = jest.fn(() => Promise.resolve());
  beforeEach(() => {
    onChange.mockClear();
  });
  const picker = (
    selections: Plugins,
    props: Partial<RemoteControlPluginsPickerProps> = {},
  ): Promise<void> =>
    show(
      <RemoteControlPluginsPicker
        open
        hideTrigger
        catalog={{ collections: [], skills: [], plugins: [], mcpServers: [] }}
        brandDisplayName="Canopy"
        selections={selections}
        onChange={onChange}
        {...props}
      />,
    );
  const click = async (name: string): Promise<void> => {
    const button = document.querySelector<HTMLElement>(
      `[data-testid="remote-control-plugins-${name}"]`,
    );
    if (!button) throw new Error(`No ${name}`);
    act(() => button.click());
    await wait();
  };
  const text = (): string | null => document.body.textContent;

  it('saves with the list and tools permission the picker opened on, not the newest', async () => {
    await picker(only('a'));
    await picker(only('a', 'added-there'));
    await click('save');
    expect(onChange).toHaveBeenCalledWith(only('a'), { selections: only('a') });
    act(() => root.render(null));
    const save = jest.fn(() => Promise.resolve());
    const deferredTools = { key: 'chat', allowed: true, save };
    await picker(only('a'), { deferredTools });
    await picker(only('a', 'added-there'), {
      deferredTools: { ...deferredTools, allowed: false },
    });
    await click('save');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(only('a'), false, {
      selections: only('a'),
      deferredToolsAllowed: true,
    });
  });

  it('says when the list is unknown, and saves nothing until it is read', async () => {
    const unread = { unreadSelections: { onRetry: jest.fn() } };
    await picker(only(), unread);
    expect(text()).toContain("Couldn't load this chat's plugins.");
    expect(text()).not.toContain('0 selected');
    await click('save');
    expect(onChange).not.toHaveBeenCalled();
    await click('unread-retry');
    expect(unread.unreadSelections.onRetry).toHaveBeenCalledTimes(1);
    const real = {
      ...only('a'),
      pluginRefs: [{ marketplaceId: 'market', pluginName: 'gone' }],
    };
    await picker(real);
    expect(text()).toContain('2 selected');
    await picker(only(), unread);
    await click('save');
    expect(onChange).toHaveBeenCalledWith(real, { selections: real });
  });

  it('stays open with the reason when the computer refuses the save', async () => {
    const reason = 'This would remove plugin choices, so nothing was saved.';
    const refusing = () => Promise.resolve({ error: reason });
    const chat = {
      workspaceLocalId: 'project',
      worktreeLocalId: 'worktree',
      projectLocalId: 'project',
      chatId: CHAT_ID,
      selections: only(),
    };
    for (const attempt of [
      saveRemoteControlChatPluginSelections(refusing, chat),
      saveRemoteControlStandalonePluginSelections(refusing, chat),
      saveRemoteControlDeferredPluginPolicy(refusing, {
        kind: 'worktree',
        ...chat,
        deferredToolsAllowed: true,
      }),
    ])
      await expect(attempt).rejects.toEqual(
        new RemoteControlPluginSaveRefusedError(reason),
      );
    const onOpenChange = jest.fn();
    const refuse = (error: Error) => () => Promise.reject(error);
    const save = refuse(new PluginsPickerSaveRefusedError(reason));
    for (const props of [
      { onChange: save },
      { deferredTools: { key: 'chat', allowed: true, save } },
    ]) {
      await picker(only('a'), { onOpenChange, ...props });
      await click('save');
      expect(text()).toContain(reason);
    }
    await picker(only('a'), {
      onOpenChange,
      onChange: refuse(new Error('ECONNRESET')),
    });
    await click('save');
    expect(text()).toContain("Couldn't save plugins.");
    expect(text()).not.toContain('ECONNRESET');
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it('asks the computer again for an unknown list, and shows a saved one until it reports', async () => {
    const client = fakeClient();
    const onSendCommand = jest.fn<
      Promise<typeof ACCEPTED>,
      Parameters<ViewProps['onSendCommand']>
    >(() => Promise.resolve(ACCEPTED));
    const shownFor = async (facts: Partial<Summary>) => {
      await show(chatView(client, listed([CHAT_ID], facts), { onSendCommand }));
      return current();
    };
    const current = (): SharedPanelProps => {
      const props = mockPanel.mock.lastCall?.[0];
      if (!props) throw new Error('No panel');
      return props;
    };
    const sentCommand = (name: string, payload: object): void =>
      expect(onSendCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          type: name,
          payload: expect.objectContaining(payload),
        }),
      );
    const unknown = await shownFor({ pluginSelectionsUnread: true });
    act(() => unknown.unreadPluginSelections?.onRetry());
    sentCommand('portal.state.request', {
      scope: 'worktree',
      target: { workspaceLocalId: 'project', worktreeLocalId: 'worktree' },
    });
    const known = await shownFor({ pluginSelectionsDetail: only('a') });
    expect(known.unreadPluginSelections).toBeUndefined();
    expect(known.pluginSelections).toEqual(only('a'));
    await act(async () => {
      await known.onChangePluginSelections?.(only('a', 'b'), {
        selections: only('a'),
      });
    });
    sentCommand('portal.chat.set_plugin_selections', {
      basedOnChatPlugins: { pluginSelections: only('a') },
    });
    expect(current().pluginSelections).toEqual(only('a', 'b'));
    const again = await shownFor({ pluginSelectionsUnread: true });
    expect(again.pluginSelections).toEqual(only('a', 'b'));
    const reported = await shownFor({ pluginSelectionsDetail: only('c') });
    expect(reported.pluginSelections).toEqual(only('c'));
  });

  it('keeps the list it knows while a refresh cannot read it', () => {
    const row = (facts: Partial<Summary>): Summary[] =>
      listed([CHAT_ID], facts).chatSummaries;
    const unread = row({ pluginSelectionsUnread: true });
    const known = row({ pluginSelectionsDetail: only('a') });
    const emptied = row({ pluginSelectionsDetail: only() });
    expect(keepKnownPluginLists(unread, known)).toEqual([
      expect.objectContaining({
        pluginSelectionsDetail: only('a'),
        pluginSelectionsUnread: undefined,
      }),
    ]);
    expect(keepKnownPluginLists(unread)).toEqual(unread);
    expect(keepKnownPluginLists(unread, row({}))).toEqual(unread);
    expect(keepKnownPluginLists(emptied, known)).toEqual(emptied);
    const after = (state: State, [payload]: Summary[]): State =>
      applyRemoteControlEntity(state, {
        entityType: 'chat_summary',
        localId: CHAT_ID,
        payload,
      });
    const marked = after(emptyRemoteControlShellState('active'), unread);
    expect(marked.chatSummaries[0]?.pluginSelectionsUnread).toBe(true);
    const [read] = after(marked, known).chatSummaries;
    expect(read?.pluginSelectionsUnread).toBeUndefined();
    expect(read?.pluginSelectionsDetail).toEqual(only('a'));
  });
});

describe('a long chat', () => {
  const TURNS = ['1', '2', '3', '4'];
  const CONTENT = TURNS.flatMap((turn) =>
    ['u', 'n', 'a'].map((kind) => ({
      id: `${kind}${turn}`,
      role: kind === 'u' ? ('user' as const) : ('assistant' as const),
      status:
        kind + turn === 'a4' ? ('streaming' as const) : ('complete' as const),
      text: `Text of ${kind}${turn}.`,
    })),
  );
  const at = (index: number): number => (index + 1) * 1_000;
  const views = (
    scope: 'worktree' | 'standalone',
    changed: Partial<Record<string, string>> = {},
  ): RemoteControlChatMessageView[] =>
    CONTENT.map(({ id, role, status, text }, index) => ({
      scope,
      localChatId: CHAT_ID,
      localMessageId: id,
      ...(scope === 'worktree' && {
        workspaceLocalId: 'project',
        worktreeLocalId: 'worktree',
      }),
      role,
      status,
      content: changed[id] ?? text,
      occurredAt: new Date(at(index)).toISOString(),
    }));
  const drawn = (): string[] => [...new Set(mockDrawn.splice(0))];
  const settled = async (element: JSX.Element): Promise<void> => {
    mockDrawn.length = 0;
    await show(element);
    await wait(400);
  };
  const typeTwice = async (): Promise<void> => {
    for (const text of ['H', 'Hi']) {
      type(text, all('composer-text'));
      expect(all('composer-text')[0]).toHaveProperty('value', text);
    }
    await wait();
  };

  it('redraws only the newest turn while it streams, none while someone types, and a finished one that changed', async () => {
    const handlers = new Set<(event: ChatMessageEvent) => void>();
    const client = fakeClient({
      subscribe: (name: string, handler: (event: ChatMessageEvent) => void) => {
        if (name === 'chat.message') handlers.add(handler);
        return () => handlers.delete(handler);
      },
    });
    let revision = at(CONTENT.length);
    const receive = async (id: string, text: string, like = id) => {
      const index = CONTENT.findIndex((entry) => entry.id === like);
      const { role, status } = CONTENT[index];
      const message: RemoteControlChatMessage = {
        chatId: CHAT_ID,
        messageId: id,
        role,
        status,
        text,
        createdAtMs: at(index) + (id === like ? 0 : 1),
        updatedAtMs: (revision += 1),
      };
      act(() => {
        for (const handler of handlers)
          handler({
            scope: 'worktree',
            workspaceLocalId: 'project',
            worktreeLocalId: 'worktree',
            chatId: CHAT_ID,
            occurredAt: new Date(message.createdAtMs).toISOString(),
            message,
          });
      });
      await wait(100);
    };
    await settled(
      chatView(
        client,
        {
          ...listed([CHAT_ID], { turnActive: true }),
          chatMessages: views('worktree'),
        },
        { effectiveWorktreeChatId: CHAT_ID },
      ),
    );
    expect(drawn().sort()).toEqual(['u1', 'u2', 'u3', 'u4']);
    await receive('a4', 'Text of a4. More.');
    await receive('a4', 'Text of a4. More words.');
    expect(drawn()).toEqual(['u4']);
    await typeTwice();
    expect(drawn().filter((turn) => turn !== 'u4')).toEqual([]);
    for (const [id, like] of [
      ['u2', 'u2'],
      ['n2', 'n2'],
      ['a2', 'a2'],
      ['extra', 'n2'],
    ] as const) {
      await receive(id, `Corrected ${id}.`, like);
      expect([id, drawn().filter((turn) => turn !== 'u4')]).toEqual([
        id,
        ['u2'],
      ]);
    }
    expect(container.textContent).toContain('Corrected u2.');
    expect(container.textContent).toContain('Corrected a2.');
    expect(container.textContent).not.toContain('Text of a2.');
  });

  it('redraws no message of a standalone chat while someone types, and shows one that changed', async () => {
    const client = fakeClient();
    const standalone = (changed?: Partial<Record<string, string>>) =>
      chatView(
        client,
        {
          ...emptyRemoteControlShellState('active'),
          standaloneChats: [{ localId: CHAT_ID, title: 'Chat' }],
          chatMessages: views('standalone', changed),
        },
        { target: { kind: 'standalone-chat', standaloneChatId: CHAT_ID } },
      );
    await settled(standalone());
    expect(drawn()).toHaveLength(CONTENT.length);
    await typeTwice();
    expect(drawn()).toEqual([]);
    await show(standalone({ a2: 'A corrected answer.' }));
    expect(container.textContent).toContain('A corrected answer.');
    expect(container.textContent).not.toContain('Text of a2.');
  });
});

describe('with the real message box', () => {
  beforeEach(() => {
    mockUsesRealInput = true;
  });
  afterEach(() => {
    mockUsesRealInput = false;
  });
  const host = {
    SharedChatPanel: jest.requireActual<typeof SharedChatPanelModule>(
      '../remote-control-shared-chat-panel',
    ).RemoteControlSharedChatPanel,
    fakeClient: () => fakeClient(),
    panel: () => mockPanel.mock.lastCall?.[0],
  };
  registerReturnedSendsSuite(host);
  registerChatDraftsSuite(host);
});
