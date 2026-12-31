/** @jest-environment jsdom */
import {
  act,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ComponentType,
  type JSX,
  type ReactNode,
} from 'react';
import type * as ReactModule from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  CanopyCapabilities,
  CanopyClient,
  ChatMessageEvent,
} from '@canopy/app-core';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import {
  appendContinuedParts,
  persistedMessageToRemoteControlMessage,
  type PersistedChatMessage,
} from '@canopy/agent-transcript';
import {
  computeIncrementalTurnGroups,
  createEmptyTurnGroupCache,
  useChatStoreApi,
} from '@canopy/app-state';
import { WEB_BRANDS } from '@canopy/brand/web';
import type {
  ChatInputDeliveryView,
  RemoteControlChatMessage,
  RemoteControlChatPart,
} from '@canopy/protocol/remote-control/shell';
import { BrandProvider } from '@/components/brand-provider';
import { RemoteContentImagePolicy } from '@/components/remote-content-image-policy';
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
import { WebWorkflowAgentTranscript } from '../chat/workflow-agent-transcript';
import { RemoteControlDeliveryList } from '../remote-control-delivery-list';
import { registerChatDraftsSuite } from './chat-drafts-suite';
import { registerReturnedSendsSuite } from './returned-sends-suite';
import { dispatchReceiptlessRemoteCommand } from '@/lib/canopy-client/remote-shell-commands';
import {
  RemoteControlPluginSaveRefusedError,
  saveRemoteControlChatPluginSelections,
  saveRemoteControlDeferredPluginPolicy,
  saveRemoteControlStandalonePluginSelections,
} from '@/lib/remote-control/state-mutation-service';
import { RemoteTransportDisconnectedError } from '@canopy/protocol/remote-control';
import { botTriggerMessageText } from '@canopy/protocol/bots/bot-triggers';
import { DirectControlError } from '@/lib/remote-control-direct/client';
import { keepKnownPluginLists } from '@/components/chat/use-direct-chat-projection';
import {
  ChatTranscript as RemoteControlTranscript,
  RemoteControlChatView,
} from '../remote-control-chat-view';
import type * as SharedChatPanelModule from '../remote-control-shared-chat-panel';
import type * as ChatInputModule from '../chat/chat-input';
import type * as MessageRendererModule from '../chat/message-renderer';
import type * as TurnFilesModule from '../../../../../../packages/ui-app/src/code/TurnFiles';
import { turnMessagesByTurn } from '../../../../../../packages/ui-app/src/code/turn-messages';
import { withReturnedSends } from '@/lib/remote-control/returned-sends';
import {
  ChatDraftOwnerProvider,
  dropChatDrafts,
  onReturnedSend,
  takeReturnedSends,
} from '@/lib/remote-control/chat-drafts';
import {
  REMOTE_CONTROL_DEFAULT_PANEL_LAYOUT,
  remoteControlPanelWorktreeKey,
} from '../panels/panel-layout-persistence';
import {
  renderRemoteControlPanelContent,
  type RemoteControlPanelRegistryContext,
} from '../panels/remote-control-panel-registry';
import { useRemoteControlChatPanels } from '../panels/use-remote-control-chat-panels';
import {
  applyRemoteControlEntity,
  emptyRemoteControlShellState,
  worktreeChatListKey,
  type RemoteControlChatMessageView,
  type RemoteControlChatSummaryEntity,
} from '../remote-control-types';

type SharedChatPanelProps = Parameters<
  typeof SharedChatPanelModule.RemoteControlSharedChatPanel
>[0];
const mockSharedPanel = jest.fn<void, [SharedChatPanelProps]>();
let mockDrawsPanel = false;
jest.mock('../remote-control-shared-chat-panel', () => {
  const actual = jest.requireActual<typeof SharedChatPanelModule>(
    '../remote-control-shared-chat-panel',
  );
  const ActualPanel = actual.RemoteControlSharedChatPanel;
  return {
    ...actual,
    RemoteControlSharedChatPanel: (props: SharedChatPanelProps): ReactNode => {
      mockSharedPanel(props);
      return mockDrawsPanel ? <ActualPanel {...props} /> : null;
    },
  };
});
let mockUsesRealInput = false;
type ChatInputProps = Parameters<typeof ChatInputModule.ChatInput>[0];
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
        onChange={(event): void => setComposerText(event.currentTarget.value)}
      />
      <button
        type="button"
        onClick={(): void => {
          void Promise.resolve(
            props.onSend({ text: composerText, fileReferences: [] }),
          ).catch(() => undefined);
        }}
      />
    </>
  );
}
jest.mock('../chat/chat-input', () => {
  const actual =
    jest.requireActual<typeof ChatInputModule>('../chat/chat-input');
  const ActualInput = actual.ChatInput;
  return {
    ...actual,
    ChatInput: (props: ChatInputProps): ReactNode =>
      !mockUsesRealInput ? (
        <MockPlainInput {...props} />
      ) : (
        <ActualInput {...props} />
      ),
  };
});

type Loaded = { readonly default: ComponentType<object> };
jest.mock('next/dynamic', () => ({
  __esModule: true,
  default: (
    load: () => Promise<Loaded | ComponentType<object>>,
  ): ((props: object) => JSX.Element) => {
    const { createElement, lazy, Suspense } =
      jest.requireActual<typeof ReactModule>('react');
    const Part = lazy(async () => {
      const part = await load();
      return 'default' in part ? part : { default: part };
    });
    return (props) =>
      createElement(Suspense, { fallback: null }, createElement(Part, props));
  },
}));

const mockDrawnTurns: string[] = [];
jest.mock('../../../../../../packages/ui-app/src/code/TurnFiles', () => {
  const actual = jest.requireActual<typeof TurnFilesModule>(
    '../../../../../../packages/ui-app/src/code/TurnFiles',
  );
  const ActualTurnFiles = actual.TurnFiles;
  return {
    ...actual,
    TurnFiles: (
      props: Parameters<typeof TurnFilesModule.TurnFiles>[0],
    ): ReactNode => {
      mockDrawnTurns.push(props.turnId);
      return <ActualTurnFiles {...props} />;
    },
  };
});
const mockDrawnMessages: string[] = [];
jest.mock('../chat/message-renderer', () => {
  const actual = jest.requireActual<typeof MessageRendererModule>(
    '../chat/message-renderer',
  );
  const ActualRenderer = actual.ChatMessageRenderer;
  return {
    ...actual,
    ChatMessageRenderer: (
      props: Parameters<typeof MessageRendererModule.ChatMessageRenderer>[0],
    ): ReactNode => {
      mockDrawnMessages.push(props.message.localMessageId);
      return <ActualRenderer {...props} />;
    },
  };
});

const CHAT_ID = 'chat-1';

let container: HTMLDivElement;
let root: Root;
const commands: Array<[string, unknown]> = [];

function fakeClient(
  editTokens = false,
  refuse?: (args: unknown) => Error | undefined,
  subscribe: (
    name: string,
    handler: (event: ChatMessageEvent) => void,
  ) => () => void = () => () => undefined,
): CanopyClient {
  const client = {
    capabilitiesFor: (): Partial<CanopyCapabilities> =>
      editTokens ? { chatDeliveryEditTokens: true } : {},
    command: (name: string, args: unknown): Promise<unknown> => {
      commands.push([name, args]);
      const refusal = refuse?.(args);
      return refusal ? Promise.reject(refusal) : Promise.resolve(undefined);
    },
    query: (): Promise<unknown> => Promise.resolve(undefined),
    subscribe,
    subscribeOnboardingTipsSourceChange: () => () => undefined,
  };
  return new Proxy(client, {
    get: (target, key) =>
      key in target
        ? target[key as keyof typeof target]
        : (): Promise<undefined> => Promise.resolve(undefined),
  }) as unknown as CanopyClient;
}

const EDITING: ChatInputDeliveryView = {
  id: 'row-1',
  revision: 3,
  state: 'editing',
  text: 'Sent from the browser',
  attachmentCount: 0,
  canWithdraw: false,
};

function Seed({
  rows,
  messages = [],
}: {
  rows: readonly ChatInputDeliveryView[];
  messages?: readonly RemoteControlChatMessage[];
}): null {
  const store = useChatStoreApi();
  store.getState().hydrate(CHAT_ID, messages, {
    route: {
      scope: 'worktree',
      workspaceLocalId: 'project',
      worktreeLocalId: 'worktree',
    },
    inputDelivery: [...rows],
  });
  return null;
}

function Panel({
  requireLocalEdit,
  client = fakeClient(),
  rows = [EDITING],
}: {
  requireLocalEdit: boolean;
  client?: CanopyClient;
  rows?: readonly ChatInputDeliveryView[];
}): JSX.Element {
  return (
    <CanopyClientProvider client={client}>
      <Seed rows={rows} />
      <ChatPanel
        chatId={CHAT_ID}
        queueActionsEnabled
        requireLocalEdit={requireLocalEdit}
      />
    </CanopyClientProvider>
  );
}

beforeEach(() => {
  commands.length = 0;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const wait = (ms: number): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

function editor(): HTMLTextAreaElement {
  const element = container.querySelector(
    '[data-testid="input-delivery-editor"]',
  );
  if (!(element instanceof HTMLTextAreaElement))
    throw new Error('The delivery editor is not a text area');
  return element;
}

describe('the plugins picker of a paired chat (CAN-9908)', () => {
  type Selections = RemoteControlPluginsPickerProps['selections'];
  const only = (...collectionIds: string[]): Selections => ({
    collectionIds,
    skillRefs: [],
    pluginRefs: [],
  });
  const picker = (
    props: Pick<RemoteControlPluginsPickerProps, 'selections' | 'onChange'> &
      Partial<RemoteControlPluginsPickerProps>,
  ): void =>
    act(() =>
      root.render(
        <RemoteControlPluginsPicker
          open
          hideTrigger
          catalog={{ collections: [], skills: [], plugins: [], mcpServers: [] }}
          brandDisplayName="Canopy"
          {...props}
        />,
      ),
    );
  const save = async (): Promise<void> => {
    const button = document.querySelector(
      '[data-testid="remote-control-plugins-save"]',
    );
    if (!(button instanceof HTMLElement)) throw new Error('No Save button');
    act(() => button.click());
    await wait(0);
  };

  it('names the list it opened on, not the newest one', async () => {
    const onChange = jest.fn(() => Promise.resolve());
    picker({ selections: only('a'), onChange });
    picker({ selections: only('a', 'added-there'), onChange });
    await save();
    expect(onChange).toHaveBeenCalledWith(only('a'), { selections: only('a') });
  });

  it("says so when the chat's list is unknown, and saves nothing until it is read", async () => {
    const onChange = jest.fn(() => Promise.resolve());
    const onRetry = jest.fn();
    picker({ selections: only(), onChange, unreadSelections: { onRetry } });
    await wait(0);
    expect(document.body.textContent).toContain(
      "Couldn't load this chat's plugins.",
    );
    expect(document.body.textContent).not.toContain('0 selected');
    await save();
    expect(onChange).not.toHaveBeenCalled();
    const retry = document.querySelector(
      '[data-testid="remote-control-plugins-unread-retry"]',
    );
    if (!(retry instanceof HTMLElement)) throw new Error('No Try again');
    act(() => retry.click());
    expect(onRetry).toHaveBeenCalledTimes(1);

    const real = {
      ...only('a'),
      pluginRefs: [{ marketplaceId: 'market', pluginName: 'gone' }],
    };
    picker({ selections: real, onChange });
    await wait(0);
    expect(document.body.textContent).toContain('2 selected');
    picker({ selections: only(), onChange, unreadSelections: { onRetry } });
    await save();
    expect(onChange).toHaveBeenCalledWith(real, { selections: real });
  });

  it('names the tools permission it opened on with a save that sets it', async () => {
    const set = jest.fn(() => Promise.resolve());
    const onChange = jest.fn();
    const deferredTools = { key: 'chat', allowed: true, save: set };
    picker({ selections: only('a'), onChange, deferredTools });
    picker({
      selections: only('a', 'added-there'),
      onChange,
      deferredTools: { ...deferredTools, allowed: false },
    });
    await save();
    expect(onChange).not.toHaveBeenCalled();
    expect(set).toHaveBeenCalledWith(only('a'), false, {
      selections: only('a'),
      deferredToolsAllowed: true,
    });
  });

  it('stays open with the reason when the computer refuses a save', async () => {
    const reason = 'This would remove plugin choices, so nothing was saved.';
    const send = jest.fn(() => Promise.resolve({ error: reason }));
    const chat = {
      workspaceLocalId: 'project',
      worktreeLocalId: 'worktree',
      chatId: CHAT_ID,
      selections: only(),
    };
    for (const attempt of [
      (): Promise<void> => saveRemoteControlChatPluginSelections(send, chat),
      (): Promise<void> =>
        saveRemoteControlDeferredPluginPolicy(send, {
          kind: 'worktree',
          ...chat,
          deferredToolsAllowed: true,
        }),
      (): Promise<void> =>
        saveRemoteControlStandalonePluginSelections(send, {
          projectLocalId: 'project',
          chatId: CHAT_ID,
          selections: only(),
        }),
    ])
      await expect(attempt()).rejects.toEqual(
        new RemoteControlPluginSaveRefusedError(reason),
      );
    const onOpenChange = jest.fn();
    const refuse = (): Promise<void> =>
      Promise.reject(new PluginsPickerSaveRefusedError(reason));
    const onChange = refuse;
    const deferredTools = { key: 'chat', allowed: true, save: refuse };
    for (const host of [{ onChange }, { onChange, deferredTools }]) {
      picker({ selections: only('a'), onOpenChange, ...host });
      await save();
      expect(document.body.textContent).toContain(reason);
    }
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    picker({
      selections: only('a'),
      onOpenChange,
      onChange: () => Promise.reject(new Error('ECONNRESET')),
    });
    await save();
    expect(document.body.textContent).toContain("Couldn't save plugins.");
    expect(document.body.textContent).not.toContain('ECONNRESET');
  });
});

describe('the composer of a chat that was just opened (CAN-9913)', () => {
  const TARGET = {
    kind: 'worktree',
    workspaceLocalId: 'project',
    worktreeLocalId: 'worktree',
  } as const;
  const CLOUD_TARGET = {
    ...TARGET,
    workspaceLocalId: 'cloud:project',
  } as const;
  const LAYOUT = remoteControlPanelWorktreeKey({
    sessionId: 'direct',
    ...TARGET,
  });
  const HOST_STATE = { viewModeReady: true };
  let client: CanopyClient;
  const nothing = (): void => undefined;
  type State = ReturnType<typeof emptyRemoteControlShellState>;
  type SendCommand = RemoteControlPanelRegistryContext['onSendCommand'];
  type Answer = Awaited<ReturnType<SendCommand>>;
  const answered = { commandId: 'command', queuedWhileReconnecting: false };
  const send: SendCommand = () => Promise.resolve(answered);

  const holdFirstSend = (): {
    send: SendCommand;
    messages: Array<{ userMessageId: string }>;
    answer: (answer: Answer) => Promise<void>;
    fail: () => Promise<void>;
  } => {
    const messages: Array<{ userMessageId: string }> = [];
    let resolveFirst: (answer: Answer) => void = nothing;
    let rejectFirst: (error: Error) => void = nothing;
    const first = new Promise<Answer>((resolve, reject) => {
      resolveFirst = resolve;
      rejectFirst = reject;
    });
    return {
      messages,
      send: ({ type, payload }) => {
        if (
          type !== 'portal.chat.send' ||
          typeof payload !== 'object' ||
          payload === null ||
          !('userMessageId' in payload) ||
          typeof payload.userMessageId !== 'string'
        )
          return Promise.resolve(answered);
        messages.push({ ...payload, userMessageId: payload.userMessageId });
        return messages.length === 1 ? first : Promise.resolve(answered);
      },
      answer: async (answer) => {
        resolveFirst(answer);
        await wait(0);
      },
      fail: async () => {
        rejectFirst(new Error('No answer'));
        await wait(0);
      },
    };
  };

  const listed = (
    chatIds: readonly string[],
    facts: Partial<RemoteControlChatSummaryEntity> = {},
  ): State => ({
    ...emptyRemoteControlShellState('active'),
    worktreeChatLists: {
      [worktreeChatListKey('project', 'worktree')]: 'loaded',
    },
    chatSummaries: chatIds.map((chatId, order) => ({
      localId: chatId,
      chatId,
      scope: 'worktree',
      workspaceLocalId: 'project',
      worktreeLocalId: 'worktree',
      title: chatId,
      order,
      ...facts,
    })),
  });

  const listedInCloud = (
    chatIds: readonly string[],
    facts: Partial<RemoteControlChatSummaryEntity> = {},
  ): State => ({
    ...listed(chatIds, {
      workspaceLocalId: CLOUD_TARGET.workspaceLocalId,
      ...facts,
    }),
    worktreeChatLists: {
      [worktreeChatListKey(CLOUD_TARGET.workspaceLocalId, 'worktree')]:
        'loaded',
    },
  });

  function Panes({
    chatIds,
    activeChatId,
    facts,
    onSendCommand,
  }: {
    chatIds: readonly string[];
    activeChatId?: string;
    facts?: Partial<RemoteControlChatSummaryEntity>;
    onSendCommand: SendCommand;
  }): JSX.Element {
    const state = useMemo(() => listed(chatIds, facts), [chatIds, facts]);
    const chats = useMemo(
      () => chatIds.map((chatId) => ({ chatId, title: chatId })),
      [chatIds],
    );
    useRemoteControlChatPanels({
      worktreeKey: LAYOUT,
      chats,
      activeChatId,
      onChatActivated: nothing,
      worktreeListed: true,
    });
    const context: RemoteControlPanelRegistryContext = {
      sessionId: 'direct',
      state,
      target: TARGET,
      visibleStatus: 'active',
      commandsDisabled: false,
      hydrating: false,
      onSendCommand,
      ...(activeChatId === undefined
        ? {}
        : { effectiveWorktreeChatId: activeChatId }),
      onSelectedChatIdChange: nothing,
      codeSelection: null,
      codeSelectionNonce: 0,
      onOpenCode: nothing,
      onFilesRenamed: nothing,
      onCloseCode: nothing,
    };
    return (
      <PanelContentRoot
        worktreeKey={LAYOUT}
        hostState={HOST_STATE}
        renderPanelContent={(panel): ReactNode =>
          panel.kind === 'chat'
            ? renderRemoteControlPanelContent(panel, context)
            : null
        }
      />
    );
  }

  let page: HTMLDivElement;
  beforeEach(() => {
    client = fakeClient();
    mockDrawsPanel = true;
    page = document.createElement('div');
    document.body.append(page);
    usePanelLayoutStore
      .getState()
      .initializeLayout(LAYOUT, REMOTE_CONTROL_DEFAULT_PANEL_LAYOUT);
  });
  afterEach(() => {
    mockDrawsPanel = false;
    act(() => {
      root.render(null);
      usePanelLayoutStore.getState().disposeLayout(LAYOUT);
    });
    resetPanelContentContainersForTests();
    page.remove();
    dropChatDrafts();
  });

  const showPanes = async (
    chatIds: readonly string[],
    activeChatId?: string,
    {
      facts,
      onSendCommand = send,
    }: {
      facts?: Partial<RemoteControlChatSummaryEntity>;
      onSendCommand?: SendCommand;
    } = {},
  ): Promise<void> => {
    act(() =>
      root.render(
        <CanopyClientProvider client={client}>
          <ChatDraftOwnerProvider account="me" computer="laptop">
            <Panes
              chatIds={chatIds}
              activeChatId={activeChatId}
              facts={facts}
              onSendCommand={onSendCommand}
            />
          </ChatDraftOwnerProvider>
        </CanopyClientProvider>,
      ),
    );
    await wait(0);
  };
  const showView = async (
    state: State,
    activeChatId?: string,
    onSendCommand: SendCommand = send,
    {
      target = TARGET,
      transcriptPending = false,
    }: {
      target?: typeof TARGET | typeof CLOUD_TARGET;
      transcriptPending?: boolean;
    } = {},
  ): Promise<HTMLTextAreaElement> => {
    act(() =>
      root.render(
        <CanopyClientProvider client={client}>
          <ChatDraftOwnerProvider account="me" computer="laptop">
            <BrandProvider brand={WEB_BRANDS[0]}>
              <RemoteControlChatView
                sessionId="direct"
                state={state}
                target={target}
                visibleStatus="active"
                commandsDisabled={false}
                transcriptPending={transcriptPending}
                hydrating={false}
                hideChatTabBar
                onSendCommand={onSendCommand}
                {...(activeChatId === undefined
                  ? {}
                  : { effectiveWorktreeChatId: activeChatId })}
              />
            </BrandProvider>
          </ChatDraftOwnerProvider>
        </CanopyClientProvider>,
      ),
    );
    await wait(0);
    return textAreaIn(container);
  };
  const chatTabs = (): string[] =>
    (getPanelLayoutViewModel(LAYOUT)?.groups ?? []).flatMap((group) =>
      group.tabs.filter((tab) => tab.kind === 'chat').map((tab) => tab.panelId),
    );
  const textAreaIn = (host: ParentNode): HTMLTextAreaElement => {
    const element = host.querySelector('[data-testid="composer-text"]');
    if (!(element instanceof HTMLTextAreaElement))
      throw new Error('No composer');
    return element;
  };
  const composer = (): HTMLTextAreaElement => {
    const group = getPanelLayoutViewModel(LAYOUT)?.groups.find((candidate) =>
      candidate.tabs.some((tab) => tab.kind === 'chat'),
    );
    const tab = group?.tabs.find(
      (candidate) => candidate.panelId === group.activePanelId,
    );
    if (!tab) throw new Error('No chat pane on screen');
    const host = acquirePanelContentElement(
      LAYOUT,
      tab.contentId ?? tab.panelId,
    );
    if (host.parentElement !== page) page.append(host);
    return textAreaIn(host);
  };
  const typeIn = (element: HTMLTextAreaElement, text: string): void =>
    act(() => {
      element.focus();
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set?.call(element, text);
      element.dispatchEvent(new Event('input', { bubbles: true }));
    });
  const sendIn = async (
    element: HTMLTextAreaElement,
    text: string,
  ): Promise<void> => {
    typeIn(element, text);
    const button = element.nextElementSibling;
    if (!(button instanceof HTMLButtonElement)) throw new Error('No Send');
    act(() => button.click());
    await wait(0);
  };

  it('goes on with its text and focus when the first chat takes the pane over', async () => {
    await showPanes([]);
    const before = composer();
    typeIn(before, 'Half a question');

    await showPanes(['chat-1'], 'chat-1');
    expect(chatTabs()).toEqual(['panel-chat-chat-1']);
    expect(composer()).toBe(before);
    expect(before.value).toBe('Half a question');
    expect(document.activeElement).toBe(before);
  });

  it('goes on with its text and focus when the list names a chat already shown', async () => {
    await showPanes([]);
    await showPanes([], 'chat-1');
    const before = composer();
    typeIn(before, 'A follow-up');

    await showPanes(['chat-1'], 'chat-1');
    expect(chatTabs()).toEqual(['panel-chat-chat-1']);
    expect(composer()).toBe(before);
    expect(before.value).toBe('A follow-up');
    expect(document.activeElement).toBe(before);
  });

  it("shows another chat's own draft, never the text of the chat before it", async () => {
    await showPanes([]);
    typeIn(composer(), 'For the first');
    const both = ['chat-1', 'chat-2'];
    await showPanes(both, 'chat-1');
    expect(composer().value).toBe('For the first');

    await showPanes(both, 'chat-2');
    expect(composer().value).toBe('');
    typeIn(composer(), 'For the second');
    await showPanes(both, 'chat-1');
    expect(composer().value).toBe('For the first');
    await showPanes(both, 'chat-2');
    expect(composer().value).toBe('For the second');
  });

  it('does the same in the one chat view a phone shows', async () => {
    const before = await showView(listed([]));
    typeIn(before, 'Half a question');
    const both = listed(['chat-1', 'chat-2']);
    const first = await showView(both, 'chat-1');
    expect(first).toBe(before);
    expect(first.value).toBe('Half a question');

    const second = await showView(both, 'chat-2');
    expect(second).not.toBe(before);
    expect(second.value).toBe('');
  });

  it('keeps a follow-up to the first message out of another chat listed before its own', async () => {
    const held = holdFirstSend();
    const options = { onSendCommand: held.send };
    await showPanes([], undefined, options);
    await sendIn(composer(), 'The first message');
    typeIn(composer(), 'A follow-up');

    await showPanes(['other'], 'other', options);
    expect(chatTabs()).toEqual(['panel-chat-other']);
    expect(composer().value).toBe('');
    expect(page.textContent).not.toContain('A follow-up');
    expect(held.messages).toEqual([
      expect.objectContaining({ text: 'The first message' }),
    ]);
  });

  it('sends what is typed in that other chat to it, never to the chat of the first message', async () => {
    const held = holdFirstSend();
    const options = { onSendCommand: held.send };
    await showPanes([], undefined, options);
    await sendIn(composer(), 'The first message');
    await showPanes(['other'], 'other', options);
    await sendIn(composer(), 'For the other chat');

    const sent = [
      expect.objectContaining({ text: 'The first message' }) as unknown,
      expect.objectContaining({
        chatId: 'other',
        text: 'For the other chat',
      }) as unknown,
    ];
    expect(held.messages).toEqual(sent);
    await held.answer({ ...answered, chatId: 'mine' });
    expect(held.messages).toEqual(sent);
  });

  it('keeps what is typed behind a held first message for the chat reserved for it', async () => {
    const holding = (chatIds: readonly string[]): State => ({
      ...listed(chatIds),
      worktrees: [
        {
          localId: 'worktree',
          workspaceLocalId: 'project',
          branch: 'task',
          cloudFirstMessage: {
            chatId: 'reserved',
            text: 'The first message',
            status: 'held',
            error: null,
          },
        },
      ],
    });
    typeIn(await showView(holding([])), 'A follow-up');
    const other = await showView(holding(['other']), 'other');
    expect(other.value).toBe('');

    const back = await showView(holding([]));
    expect(back.value).toBe('A follow-up');
    typeIn(back, '');
  });

  it('starts empty in a chat that already has a conversation', async () => {
    await showPanes([]);
    const before = composer();
    typeIn(before, 'Half a question');

    await showPanes(['chat-1'], 'chat-1', { facts: { messageCount: 2 } });
    expect(chatTabs()).toEqual(['panel-chat-chat-1']);
    expect(composer()).not.toBe(before);
    expect(composer().value).toBe('');
  });

  it('starts empty in a used cloud chat whose messages are still loading', async () => {
    const held = holdFirstSend();
    const before = await showView(listedInCloud([]), undefined, held.send, {
      target: CLOUD_TARGET,
    });
    typeIn(before, 'Half a question');

    const used = await showView(
      listedInCloud(['cloud:used'], { cloudTitleIsPlaceholder: true }),
      'cloud:used',
      held.send,
      { target: CLOUD_TARGET, transcriptPending: true },
    );
    expect(used).not.toBe(before);
    expect(used.value).toBe('');
    expect(container.textContent).not.toContain('Half a question');
    await sendIn(used, 'For this chat');
    expect(held.messages).toEqual([
      expect.objectContaining({ chatId: 'cloud:used', text: 'For this chat' }),
    ]);
  });

  it('goes on with its text in a cloud chat nobody has used', async () => {
    const options = { target: CLOUD_TARGET };
    const before = await showView(listedInCloud([]), undefined, send, options);
    typeIn(before, 'Half a question');

    const unused = await showView(
      listedInCloud(['cloud:unused'], { cloudTitleIsPlaceholder: true }),
      'cloud:unused',
      send,
      options,
    );
    expect(unused).toBe(before);
    expect(unused.value).toBe('Half a question');
  });

  it('goes on with its text in the cloud chat reserved for the held first message', async () => {
    const options = { target: CLOUD_TARGET };
    const reserving = (state: State, status: 'held' | 'sent'): State => ({
      ...state,
      worktrees: [
        {
          localId: 'worktree',
          workspaceLocalId: CLOUD_TARGET.workspaceLocalId,
          branch: 'task',
          cloudFirstMessage: {
            chatId: 'reserved',
            text: status === 'held' ? 'The first message' : null,
            status,
            error: null,
          },
        },
      ],
    });
    const before = await showView(
      reserving(listedInCloud([]), 'held'),
      undefined,
      send,
      options,
    );
    typeIn(before, 'A follow-up');

    const reserved = await showView(
      reserving(listedInCloud(['cloud:reserved']), 'sent'),
      'cloud:reserved',
      send,
      { ...options, transcriptPending: true },
    );
    expect(reserved).toBe(before);
    expect(reserved.value).toBe('A follow-up');
    typeIn(reserved, '');
  });

  it('takes its speed and project folder along into the chat its first message opened', async () => {
    const held = holdFirstSend();
    const project = (state: State): State => ({
      ...state,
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
    });
    const before = await showView(project(listed([])), undefined, held.send);
    act(() => {
      const panel = mockSharedPanel.mock.lastCall?.[0];
      panel?.onFastModeChange?.(true);
      panel?.onSelectRepo?.('repo-2');
    });
    await sendIn(before, 'The first message');
    typeIn(before, 'A follow-up');

    await held.answer({ ...answered, chatId: 'chat-1' });
    const after = await showView(
      project(listed(['chat-1'], { messageCount: 2 })),
      'chat-1',
      held.send,
    );
    expect(after).toBe(before);
    expect(after.value).toBe('A follow-up');
    await sendIn(after, 'A follow-up');
    expect(held.messages[1]).toEqual(
      expect.objectContaining({
        chatId: 'chat-1',
        text: 'A follow-up',
        modelConfig: expect.objectContaining({ fastMode: true }) as unknown,
        selectedRepoId: 'repo-2',
      }),
    );
  });

  it('gives a failed first message back once its chat has its real id', async () => {
    const held = holdFirstSend();
    const before = await showView(listed([]), undefined, held.send);
    await sendIn(before, 'The first message');
    const [message] = held.messages;
    if (!message) throw new Error('Nothing was sent');

    const after = await showView(
      {
        ...listed(['chat-1'], { messageCount: 1 }),
        chatMessages: [
          {
            scope: 'worktree',
            localChatId: 'chat-1',
            localMessageId: message.userMessageId,
            workspaceLocalId: 'project',
            worktreeLocalId: 'worktree',
            role: 'user',
            status: 'complete',
            content: 'The first message',
            occurredAt: new Date(2_000).toISOString(),
          },
        ],
      },
      'chat-1',
      held.send,
    );
    expect(after).toBe(before);
    expect(after.value).toBe('');
    await held.fail();
    expect(after.value).toBe('The first message');
  });

  const sendFirstInCloud = async (): Promise<{
    held: ReturnType<typeof holdFirstSend>;
    before: HTMLTextAreaElement;
    ownChatId: string;
    list: () => Promise<HTMLTextAreaElement>;
  }> => {
    const held = holdFirstSend();
    const options = { target: CLOUD_TARGET };
    const before = await showView(
      listedInCloud([]),
      undefined,
      held.send,
      options,
    );
    await sendIn(before, 'The first message');
    const message: object | undefined = held.messages[0];
    if (
      message === undefined ||
      !('startedChatId' in message) ||
      typeof message.startedChatId !== 'string'
    )
      throw new Error('The first message does not name its chat');
    const ownChatId = message.startedChatId;
    return {
      held,
      before,
      ownChatId,
      list: () =>
        showView(listedInCloud([ownChatId]), ownChatId, held.send, options),
    };
  };

  it('goes on with a follow-up when its cloud chat is listed before the first message is sent', async () => {
    const { held, before, ownChatId, list } = await sendFirstInCloud();
    typeIn(before, 'A follow-up');

    const after = await list();
    expect(after).toBe(before);
    expect(after.value).toBe('A follow-up');
    await held.answer({ ...answered, chatId: ownChatId });
    expect(textAreaIn(container)).toBe(before);
    expect(before.value).toBe('A follow-up');
  });

  it('keeps a follow-up when the first message fails after its cloud chat is listed', async () => {
    const { held, before, list } = await sendFirstInCloud();
    typeIn(before, 'A follow-up');
    await list();
    await held.fail();
    expect(textAreaIn(container)).toBe(before);
    expect(before.value).toBe('A follow-up\n\nThe first message');
  });

  it('gives a failed first message back in its cloud chat listed before the failure', async () => {
    const { held, before, list } = await sendFirstInCloud();
    const after = await list();
    expect(after).toBe(before);
    expect(after.value).toBe('');
    await held.fail();
    expect(textAreaIn(container).value).toBe('The first message');
  });

  it('holds a follow-up sent in the listed cloud chat until the first message is sent', async () => {
    const { held, ownChatId, list } = await sendFirstInCloud();
    await sendIn(await list(), 'A follow-up');
    expect(held.messages).toEqual([
      expect.objectContaining({ text: 'The first message' }),
    ]);
    expect(mockSharedPanel.mock.lastCall?.[0].queuedMessages).toEqual([
      expect.objectContaining({ text: 'A follow-up' }),
    ]);

    await held.answer({ ...answered, chatId: ownChatId });
    expect(held.messages).toEqual([
      expect.objectContaining({ text: 'The first message' }),
      expect.objectContaining({ chatId: ownChatId, text: 'A follow-up' }),
    ]);
    expect(textAreaIn(container).value).toBe('');
  });

  it('gives a held follow-up back, unsent, when the first message fails', async () => {
    const { held, list } = await sendFirstInCloud();
    await sendIn(await list(), 'A follow-up');
    await held.fail();
    await wait(0);
    expect(held.messages).toHaveLength(1);
    expect(textAreaIn(container).value).toBe(
      'The first message\n\nA follow-up',
    );
  });

  it("puts a follow-up back once a computer's answer names the chat it listed before", async () => {
    const held = holdFirstSend();
    const before = await showView(listed([]), undefined, held.send);
    await sendIn(before, 'The first message');
    typeIn(before, 'A follow-up');

    await showView(listed(['chat-1']), 'chat-1', held.send);
    await held.answer({ ...answered, chatId: 'chat-1' });
    expect(textAreaIn(container).value).toBe('A follow-up');
  });

  it("does not put a follow-up over what was typed since in a computer's chat", async () => {
    const held = holdFirstSend();
    const before = await showView(listed([]), undefined, held.send);
    await sendIn(before, 'The first message');
    typeIn(before, 'A follow-up');

    typeIn(await showView(listed(['chat-1']), 'chat-1', held.send), 'Newer');
    await held.answer({ ...answered, chatId: 'chat-1' });
    expect(textAreaIn(container).value).toBe('Newer\n\nA follow-up');
    typeIn(textAreaIn(container), '');
    expect(textAreaIn(container).value).toBe('');
  });

  it('gives a failed first message back when a computer listed its chat first, and keeps it when that chat is discarded', async () => {
    const held = holdFirstSend();
    await sendIn(
      await showView(listed([]), undefined, held.send),
      'The first message',
    );
    await showView(listed(['chat-1']), 'chat-1', held.send);
    await held.fail();
    expect(textAreaIn(container).value).toBe('The first message');

    const back = await showView(listed([]), undefined, held.send);
    expect(back.value).toBe('The first message');
  });

  it('forgets the chat of an answered first message once that chat is gone', async () => {
    const held = holdFirstSend();
    await sendIn(
      await showView(listed([]), undefined, held.send),
      'The first message',
    );
    await held.answer({ ...answered, chatId: 'chat-1' });
    await showView(
      listed(['chat-1'], { messageCount: 2 }),
      'chat-1',
      held.send,
    );

    const before = await showView(listed([]), undefined, held.send);
    typeIn(before, 'Half a question');
    const next = await showView(listed(['chat-2']), 'chat-2', held.send);
    expect(next).toBe(before);
    expect(next.value).toBe('Half a question');
  });

  it('says in the real chat why its first message failed', async () => {
    const held = holdFirstSend();
    await sendIn(
      await showView(listed([]), undefined, held.send),
      'The first message',
    );
    const [message] = held.messages;
    if (!message) throw new Error('Nothing was sent');
    await showView(
      {
        ...listed(['chat-1'], { messageCount: 1 }),
        chatMessages: [
          {
            scope: 'worktree',
            localChatId: 'chat-1',
            localMessageId: message.userMessageId,
            workspaceLocalId: 'project',
            worktreeLocalId: 'worktree',
            role: 'user',
            status: 'complete',
            content: 'The first message',
            occurredAt: new Date(2_000).toISOString(),
          },
        ],
      },
      'chat-1',
      held.send,
    );
    await held.fail();
    expect(
      container.querySelector('[data-testid="remote-control-chat-send-error"]'),
    ).not.toBeNull();
  });

  it('keeps its text when its tab is pinned and unpinned', async () => {
    await showPanes([]);
    await showPanes(['chat-1'], 'chat-1');
    const before = composer();
    typeIn(before, 'Half a question');
    const pin = (pinned: boolean): void => {
      const group = getPanelLayoutViewModel(LAYOUT)?.groups.find((candidate) =>
        candidate.tabs.some((tab) => tab.kind === 'chat'),
      );
      if (!group) throw new Error('No chat pane');
      act(() =>
        usePanelLayoutStore
          .getState()
          .setTabPinned(LAYOUT, group.groupId, 'panel-chat-chat-1', pinned),
      );
    };

    pin(true);
    expect(composer()).toBe(before);
    pin(false);
    expect(composer()).toBe(before);
    expect(before.value).toBe('Half a question');
  });
});

describe("the plugin list of a computer's worktree chat (CAN-9908)", () => {
  type Row = RemoteControlChatSummaryEntity;
  const only = (
    ...collectionIds: string[]
  ): NonNullable<Row['pluginSelectionsDetail']> => ({
    collectionIds,
    skillRefs: [],
    pluginRefs: [],
  });
  const row = (plugins: Partial<Row>): Row => ({
    localId: CHAT_ID,
    chatId: CHAT_ID,
    scope: 'worktree',
    workspaceLocalId: 'project',
    worktreeLocalId: 'worktree',
    title: 'Chat',
    ...plugins,
  });

  it('gives its panel an unknown list as unknown, reads again on Try again, and shows a save until the computer reports', async () => {
    const client = fakeClient();
    const send = jest.fn((_request: { type: string; payload: unknown }) =>
      Promise.resolve({ commandId: 'command', queuedWhileReconnecting: false }),
    );
    const show = async (plugins: Partial<Row>): Promise<void> => {
      act(() =>
        root.render(
          <CanopyClientProvider client={client}>
            <RemoteControlChatView
              sessionId="direct"
              state={{
                ...emptyRemoteControlShellState('active'),
                chatSummaries: [row(plugins)],
              }}
              target={{
                kind: 'worktree',
                workspaceLocalId: 'project',
                worktreeLocalId: 'worktree',
              }}
              visibleStatus="active"
              commandsDisabled={false}
              hydrating={false}
              hideChatTabBar
              onSendCommand={send}
            />
          </CanopyClientProvider>,
        ),
      );
      await wait(0);
    };
    const panel = (): SharedChatPanelProps => {
      const props = mockSharedPanel.mock.lastCall?.[0];
      if (!props) throw new Error('The chat view drew no panel');
      return props;
    };

    await show({ pluginSelectionsUnread: true });
    expect(panel().chatId).toBe(CHAT_ID);
    act(() => panel().unreadPluginSelections?.onRetry());
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'portal.state.request',
        payload: {
          scope: 'worktree',
          target: { workspaceLocalId: 'project', worktreeLocalId: 'worktree' },
        },
      }),
    );

    await show({ pluginSelectionsDetail: only('a') });
    expect(panel().unreadPluginSelections).toBeUndefined();
    expect(panel().pluginSelections).toEqual(only('a'));
    await act(async () => {
      await panel().onChangePluginSelections?.(only('a', 'b'), {
        selections: only('a'),
      });
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'portal.chat.set_plugin_selections',
        payload: expect.objectContaining({
          basedOnChatPlugins: { pluginSelections: only('a') },
        }) as unknown,
      }),
    );
    expect(panel().pluginSelections).toEqual(only('a', 'b'));
    await show({ pluginSelectionsUnread: true });
    expect(panel().pluginSelections).toEqual(only('a', 'b'));
    await show({ pluginSelectionsDetail: only('a', 'b', 'added-there') });
    expect(panel().pluginSelections).toEqual(only('a', 'b', 'added-there'));
  });

  it('keeps the list it has while a refresh could not read it, and drops the mark with the next one read', () => {
    const unread = row({ pluginSelectionsUnread: true });
    const listed = row({ pluginSelectionsDetail: only('a') });
    expect(keepKnownPluginLists([unread], [listed])).toEqual([
      expect.objectContaining({
        pluginSelectionsDetail: only('a'),
        pluginSelectionsUnread: undefined,
      }),
    ]);
    expect(keepKnownPluginLists([unread])).toEqual([unread]);
    expect(keepKnownPluginLists([unread], [row({})])).toEqual([unread]);
    expect(
      keepKnownPluginLists([row({ pluginSelectionsDetail: only() })], [listed]),
    ).toEqual([row({ pluginSelectionsDetail: only() })]);

    const entity = (
      payload: Row,
    ): Parameters<typeof applyRemoteControlEntity>[1] => ({
      entityType: 'chat_summary',
      localId: CHAT_ID,
      payload,
    });
    const marked = applyRemoteControlEntity(
      emptyRemoteControlShellState('active'),
      entity(unread),
    );
    expect(marked.chatSummaries[0]?.pluginSelectionsUnread).toBe(true);
    const read = applyRemoteControlEntity(marked, entity(listed));
    expect(read.chatSummaries[0]?.pluginSelectionsUnread).toBeUndefined();
    expect(read.chatSummaries[0]?.pluginSelectionsDetail).toEqual(only('a'));
  });
});

it('says why a refused agent message was not delivered, never its stored code (CAN-9967)', async () => {
  const refused = (id: string, reason: string): ChatInputDeliveryView => ({
    ...EDITING,
    id,
    state: 'cancelled',
    reason,
  });
  act(() =>
    root.render(
      <Panel
        requireLocalEdit
        rows={[
          refused('gone', 'agent_send:not_found'),
          refused('unknown', 'agent_send:from_a_newer_version'),
          refused(
            'handed-back',
            'agent_send:authorization_conflict. Falling back to ordinary delivery.',
          ),
          refused('prose', 'The active turn no longer accepts steering.'),
        ]}
      />,
    ),
  );
  await wait(0);
  const text = container.textContent ?? '';
  expect(text).toContain(
    'The chat that sent this message, or this chat, is no longer available.',
  );
  expect(text).toContain("The sender's message couldn't be verified.");
  expect(text).toContain(
    'The sender can no longer message this chat. Falling back to ordinary delivery.',
  );
  expect(text).toContain('The active turn no longer accepts steering.');
  expect(text).not.toContain('agent_send');
});

it("loads a paired computer's transcript images only from https: off Canopy sites on web, so nothing it names requests this origin or another host (CAN-9440)", async () => {
  const sources: Record<string, string> = {
    https: 'https://images.example/a.png',
    data: 'data:image/png;base64,iVBORw0KGgo=',
    network: '//evil.example/b.png',
    unc: '\\\\\\\\evil.example\\\\c.png',
    relative: 'pic.png',
    root: '/invite/abc/accept',
    http: 'http://images.example/d.png',
    file: 'file:///etc/passwd',
    sameSite: `https://${window.location.host}/auth/consume?code=1`,
  };
  const text = Object.entries(sources)
    .map(([name, src]) => `![${name}](${src})`)
    .join('\n\n');
  act(() =>
    root.render(
      <RemoteContentImagePolicy>
        <CanopyClientProvider client={fakeClient()}>
          <Seed
            rows={[]}
            messages={[
              {
                messageId: 'm-0',
                chatId: CHAT_ID,
                role: 'user',
                status: 'complete',
                text: 'Show me the pictures',
                createdAtMs: 1_699_999_999_000,
              },
              {
                messageId: 'm-1',
                chatId: CHAT_ID,
                role: 'assistant',
                status: 'complete',
                text,
                createdAtMs: 1_700_000_000_000,
              },
            ]}
          />
          <ChatPanel chatId={CHAT_ID} />
        </CanopyClientProvider>
      </RemoteContentImagePolicy>,
    ),
  );
  for (let i = 0; i < 50 && !container.querySelector('img'); i += 1)
    await wait(20);
  const loaded = [...container.querySelectorAll('img')].map((img) =>
    img.getAttribute('alt'),
  );
  expect(loaded).toEqual(['https']);
  const unavailable = [
    ...container.querySelectorAll('[data-testid="markdown-image-unavailable"]'),
  ].map((span) => span.textContent);
  expect(unavailable.sort()).toEqual(
    ['data', 'file', 'http', 'network', 'relative', 'root', 'sameSite', 'unc']
      .map((name) => `${name} (image unavailable)`)
      .sort(),
  );
  expect(container.innerHTML).not.toContain('evil.example');
  expect(container.innerHTML).not.toContain('/invite/abc/accept');
  expect(container.innerHTML).not.toContain('/auth/consume');
});

it.each([false, true])(
  "shows a paired computer's message text before the tool call it wrote after it, as desktop does, from a row per block: %s (CAN-9614)",
  async (rowPerBlock) => {
    const toolBlocks = [
      {
        type: 'tool_use',
        toolUseId: 'tu-1',
        toolName: 'Grep',
        input: '{"pattern":"readRun"}',
      },
      {
        type: 'tool_result',
        toolUseId: 'tu-1',
        toolName: 'Grep',
        output: 'a.ts:1',
        isError: false,
      },
    ];
    const project = (message: object): RemoteControlChatMessage =>
      persistedMessageToRemoteControlMessage({
        scope: 'worktree',
        chatId: CHAT_ID,
        message: message as PersistedChatMessage,
      });
    const intro = { type: 'text', text: 'I will search the repository.' };
    const answer = project({
      id: 'm-1',
      role: 'assistant',
      blocks: rowPerBlock ? [intro] : [intro, ...toolBlocks],
      timestamp: 2,
    });
    const continued = project({
      id: 'm-1:2',
      role: 'assistant',
      blocks: toolBlocks,
      timestamp: 2,
    });
    const messages = [
      {
        id: 'm-0',
        role: 'user',
        blocks: [{ type: 'text', text: 'Find the callers' }],
        timestamp: 1,
      },
      {
        id: 'm-2',
        role: 'assistant',
        blocks: [{ type: 'text', text: 'Found one caller.' }],
        timestamp: 3,
      },
    ].map(project);
    messages.splice(
      1,
      0,
      rowPerBlock
        ? {
            ...answer,
            parts: appendContinuedParts(answer, continued.parts ?? []),
          }
        : answer,
    );
    act(() =>
      root.render(
        <CanopyClientProvider client={fakeClient()}>
          <Seed rows={[]} messages={messages} />
          <ChatPanel chatId={CHAT_ID} />
        </CanopyClientProvider>,
      ),
    );
    const content = (): Element | undefined =>
      [
        ...container.querySelectorAll('[data-testid="chat-message-content"]'),
      ].find((element) => element.textContent?.includes('I will search'));
    for (let i = 0; i < 50 && !content(); i += 1) await wait(20);
    const text = content();
    const group = container.querySelector(
      '[data-testid="chat-tool-step-group"]',
    );
    const toggle = group?.querySelector('button[aria-expanded]');
    if (!text || !group || !(toggle instanceof HTMLButtonElement)) {
      throw new Error('The reply and its tool group did not render');
    }
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(
      text.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const tool = [
      ...group.querySelectorAll('[data-testid="chat-message-parts"]'),
    ].find((element) => element.textContent?.includes('readRun'));
    if (!tool) throw new Error('The search did not render in the open group');
    expect(
      text.compareDocumentPosition(tool) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  },
);

it("shows a workflow agent's text before the tool call it wrote after it, as the desktop card does (CAN-9614)", async () => {
  const line = JSON.stringify({
    type: 'assistant',
    uuid: 'a1',
    timestamp: '2026-12-07T10:00:01.000Z',
    message: {
      id: 'm1',
      role: 'assistant',
      content: [
        { type: 'text', text: 'I will search the repository.' },
        {
          type: 'tool_use',
          id: 'tu-1',
          name: 'Grep',
          input: { pattern: 'readRun' },
        },
      ],
    },
  });
  const client = {
    workflowRuns: {
      agentTranscripts: {
        supports: () => true,
        read: () => Promise.resolve({ kind: 'transcript', lines: [line] }),
      },
    },
  };
  act(() =>
    root.render(
      <CanopyClientProvider client={client as unknown as CanopyClient}>
        <WebWorkflowAgentTranscript
          scope={{
            workspaceId: 'project',
            worktreeId: 'worktree',
            chatId: CHAT_ID,
          }}
          runId="wf_1"
          agentId="agent-1"
          resultPreview="Preview"
        />
      </CanopyClientProvider>,
    ),
  );
  const text = (): Element | null =>
    container.querySelector('[data-testid="chat-message-content"]');
  for (let i = 0; i < 50 && !text(); i += 1) await wait(20);
  const tool = container.querySelector('[data-testid="chat-tool-call"]');
  const content = text();
  if (!content || !tool) throw new Error('The agent transcript did not render');
  expect(
    content.compareDocumentPosition(tool) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});

it('shows each Bot trigger event as one row in the shared chat panel: its source, its title, an Open link and its body behind the row, also from trimmed text; other watcher messages keep their row (CAN-10217)', async () => {
  const user = (
    messageId: string,
    kind: string,
    text: string,
  ): RemoteControlChatMessage => ({
    messageId,
    chatId: CHAT_ID,
    role: 'user',
    status: 'complete',
    text,
    watcherFired: { kind },
    createdAtMs: 1_700_000_000_000,
  });
  act(() =>
    root.render(
      <CanopyClientProvider client={fakeClient()}>
        <Seed
          rows={[]}
          messages={[
            user(
              'e-1',
              'bot-trigger:v1:github:caught-up',
              botTriggerMessageText({
                title: 'CI failed on #13842',
                url: 'https://github.com/example/app/pull/13842',
                body: 'Two checks failed.\nSee the run.',
              }),
            ),
            user('e-2', 'bot-trigger:v1:webhook:live', 'Webhook call'),
            user(
              'e-3',
              'bot-trigger:v1:linear:live',
              botTriggerMessageText({
                title: '',
                url: 'https://linear.app/example/issue/ENG-1',
                body: '',
              }).trim(),
            ),
            user('w-1', 'Pipeline completion (Deploy)', 'Deploy finished.'),
          ]}
        />
        <ChatPanel chatId={CHAT_ID} />
      </CanopyClientProvider>,
    ),
  );
  const rows = (): HTMLElement[] => [
    ...container.querySelectorAll<HTMLElement>(
      '[data-testid="bot-trigger-event"]',
    ),
  ];
  for (let i = 0; i < 50 && rows().length < 3; i += 1) await wait(20);
  const [github, webhook, linear] = rows();
  if (!github || !webhook || !linear)
    throw new Error('The event rows did not render');
  expect(github.textContent).toMatch(
    /^GitHub: CI failed on #13842 \(caught up\)/,
  );
  expect(webhook.textContent).toContain('Webhook: Webhook call');
  expect(webhook.textContent).not.toContain('(caught up)');
  expect(linear.textContent).toContain('Linear: Untitled event');
  const links = [
    ...container.querySelectorAll<HTMLAnchorElement>(
      '[data-testid="bot-trigger-event-open"]',
    ),
  ];
  expect(
    links.map((link) => [link.textContent, link.href, link.target]),
  ).toEqual([
    ['Open', 'https://github.com/example/app/pull/13842', '_blank'],
    ['Open', 'https://linear.app/example/issue/ENG-1', '_blank'],
  ]);
  expect(container.textContent).not.toContain('Two checks failed.');
  expect(webhook.getAttribute('aria-expanded')).toBeNull();
  expect(linear.getAttribute('aria-expanded')).toBeNull();
  act(() => github.click());
  expect(container.textContent).toContain('Two checks failed.\nSee the run.');
  expect(
    container.querySelector('[data-testid="wake-turn-boundary"]')?.textContent,
  ).toContain('Woke up: Pipeline completion (Deploy)');
});

it('gives a row the desktop opened for editing neither focus nor a draft in a worktree chat until Edit is pressed in the browser (CAN-8779)', async () => {
  act(() => root.render(<Panel requireLocalEdit />));
  await wait(0);
  const input = editor();
  expect(document.activeElement).not.toBe(input);
  act(() => {
    Reflect.set(
      HTMLTextAreaElement.prototype,
      'value',
      'Typed for the composer',
      input,
    );
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await wait(400);
  expect(commands.filter(([name]) => name === 'chat.inputDelivery')).toEqual(
    [],
  );
});

it('keeps a panel without it following its rows into the editor', async () => {
  act(() => root.render(<Panel requireLocalEdit={false} />));
  await wait(0);
  expect(document.activeElement).toBe(editor());
});

function sentDeliveries(): Record<string, unknown>[] {
  return commands
    .filter(([name]) => name === 'chat.inputDelivery')
    .map(([, args]) =>
      typeof args === 'object' && args !== null
        ? Object.fromEntries(Object.entries(args))
        : {},
    );
}

function type(text: string): void {
  const input = editor();
  act(() => {
    Reflect.set(HTMLTextAreaElement.prototype, 'value', text, input);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function pressEdit(): Promise<void> {
  await act(async () => {
    container
      .querySelector<HTMLElement>('[data-testid="input-delivery-edit"]')
      ?.click();
    await Promise.resolve();
  });
}

const CANCELLED: ChatInputDeliveryView = {
  ...EDITING,
  revision: 2,
  state: 'cancelled',
};

const SURFACES: ReadonlyArray<
  readonly [
    string,
    (
      client: CanopyClient,
      rows: readonly ChatInputDeliveryView[],
    ) => JSX.Element,
  ]
> = [
  [
    'the shared chat panel',
    (client, rows) => <Panel requireLocalEdit client={client} rows={rows} />,
  ],
  [
    "a standalone chat's list",
    (client, rows) => (
      <CanopyClientProvider client={client}>
        <RemoteControlDeliveryList
          rows={rows}
          target={{
            projectId: 'project',
            worktreeId: 'worktree',
            chatId: CHAT_ID,
          }}
          onError={() => undefined}
          onFocusedRowRemoved={() => undefined}
          send={async (request) => {
            await dispatchReceiptlessRemoteCommand(client, request);
          }}
        />
      </CanopyClientProvider>
    ),
  ],
];

describe.each(SURFACES)('%s (CAN-8814)', (_surface, render) => {
  it("sends this browser's session to a host that checks it, and saves drafts within it", async () => {
    const client = fakeClient(true);
    act(() => root.render(render(client, [CANCELLED])));
    await wait(0);
    await pressEdit();
    const [edit] = sentDeliveries();
    const mine = edit?.editToken;
    expect(edit).toMatchObject({ action: 'edit', rowRevision: 2 });
    expect(typeof mine).toBe('string');
    act(() =>
      root.render(render(client, [{ ...EDITING, editToken: String(mine) }])),
    );
    await wait(0);
    type('Mine');
    await wait(400);
    expect(sentDeliveries().at(-1)).toMatchObject({
      action: 'save-draft',
      text: 'Mine',
      editToken: mine,
    });
  });

  it("reads the computer's stale refusal of Save as stale: nothing more goes out until Save is pressed again, which replaces the newer draft (CAN-8921)", async () => {
    const client = fakeClient(true, () =>
      sentDeliveries().filter((args) => args.action === 'save').length === 1 &&
      sentDeliveries().at(-1)?.action === 'save'
        ? new DirectControlError({
            name: 'RpcRemoteError',
            message:
              'The message changed. Review its current status before trying again.',
            code: 'external.message_changed',
          })
        : undefined,
    );
    act(() => root.render(render(client, [CANCELLED])));
    await wait(0);
    await pressEdit();
    const mine = String(sentDeliveries()[0]?.editToken);
    const row = (revision: number, draft?: string): ChatInputDeliveryView => ({
      ...EDITING,
      revision,
      editToken: mine,
      ...(draft !== undefined ? { draft } : {}),
    });
    const pressSave = async (): Promise<void> => {
      const save = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Save',
      );
      await act(async () => {
        save?.click();
        await Promise.resolve();
      });
    };
    act(() => root.render(render(client, [row(3)])));
    await wait(0);
    type('Mine');
    await wait(400);
    act(() => root.render(render(client, [row(4, 'Mine')])));
    act(() => root.render(render(client, [row(5, 'Typed there')])));
    await wait(0);
    type('Mine, more');
    await wait(400);
    await pressSave();
    await wait(0);
    expect(sentDeliveries().at(-1)).toMatchObject({
      action: 'save',
      rowRevision: 4,
    });
    await wait(600);
    expect(sentDeliveries().at(-1)).toMatchObject({
      action: 'save',
      rowRevision: 4,
    });
    await pressSave();
    expect(sentDeliveries().at(-1)).toMatchObject({
      action: 'save',
      rowRevision: 5,
      text: 'Mine, more',
    });
  });

  it("spends a stale refusal once the editor adopts a newer draft, so a later one can't move the base under typed text (CAN-8921)", async () => {
    const client = fakeClient(true, () =>
      sentDeliveries().at(-1)?.action === 'close-editor'
        ? new DirectControlError({
            name: 'RpcRemoteError',
            message:
              'The message changed. Review its current status before trying again.',
            code: 'external.message_changed',
          })
        : undefined,
    );
    act(() => root.render(render(client, [CANCELLED])));
    await wait(0);
    await pressEdit();
    const mine = String(sentDeliveries()[0]?.editToken);
    const row = (revision: number, draft?: string): ChatInputDeliveryView => ({
      ...EDITING,
      revision,
      editToken: mine,
      ...(draft !== undefined ? { draft } : {}),
    });
    const press = async (label: string): Promise<void> => {
      const button = Array.from(container.querySelectorAll('button')).find(
        (candidate) => candidate.textContent?.trim() === label,
      );
      await act(async () => {
        button?.click();
        await Promise.resolve();
      });
    };
    act(() => root.render(render(client, [row(3)])));
    await wait(0);
    await press('Close');
    await wait(0);
    act(() => root.render(render(client, [row(4, 'Typed there')])));
    await wait(0);
    type('Typed there, and mine');
    act(() => root.render(render(client, [row(5, 'Typed there again')])));
    await wait(0);
    await press('Save');
    expect(sentDeliveries().at(-1)).toMatchObject({
      action: 'save',
      rowRevision: 4,
    });
  });

  it('keeps autosave on a draft adopted while a Close was pending, when the refusal arrives after it (CAN-8921)', async () => {
    let rejectClose: ((error: Error) => void) | undefined;
    const plain = fakeClient(true);
    const client = new Proxy(plain, {
      get: (target, key) =>
        key === 'command'
          ? (name: string, args: unknown): Promise<unknown> => {
              if (
                typeof args === 'object' &&
                args !== null &&
                'action' in args &&
                args.action === 'close-editor'
              ) {
                commands.push([name, args]);
                return new Promise((_resolve, reject) => {
                  rejectClose = reject;
                });
              }
              return target.command(name as never, args as never);
            }
          : Reflect.get(target, key),
    });
    act(() => root.render(render(client, [CANCELLED])));
    await wait(0);
    await pressEdit();
    const mine = String(sentDeliveries()[0]?.editToken);
    const row = (revision: number, draft?: string): ChatInputDeliveryView => ({
      ...EDITING,
      revision,
      editToken: mine,
      ...(draft !== undefined ? { draft } : {}),
    });
    act(() => root.render(render(client, [row(3)])));
    await wait(0);
    const close = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Close',
    );
    await act(async () => {
      close?.click();
      await Promise.resolve();
    });
    act(() => root.render(render(client, [row(4, 'Typed there')])));
    await wait(0);
    await act(async () => {
      rejectClose?.(
        new DirectControlError({
          name: 'RpcRemoteError',
          message:
            'The message changed. Review its current status before trying again.',
          code: 'external.message_changed',
        }),
      );
      await Promise.resolve();
    });
    await wait(0);
    type('Typed there, and mine');
    await wait(400);
    expect(sentDeliveries().at(-1)).toMatchObject({
      action: 'save-draft',
      text: 'Typed there, and mine',
      editToken: mine,
    });
  });

  it('autosaves text typed on a draft adopted after a stale refusal (CAN-8921)', async () => {
    const client = fakeClient(true, () =>
      sentDeliveries().at(-1)?.action === 'close-editor'
        ? new DirectControlError({
            name: 'RpcRemoteError',
            message:
              'The message changed. Review its current status before trying again.',
            code: 'external.message_changed',
          })
        : undefined,
    );
    act(() => root.render(render(client, [CANCELLED])));
    await wait(0);
    await pressEdit();
    const mine = String(sentDeliveries()[0]?.editToken);
    const row = (revision: number, draft?: string): ChatInputDeliveryView => ({
      ...EDITING,
      revision,
      editToken: mine,
      ...(draft !== undefined ? { draft } : {}),
    });
    act(() => root.render(render(client, [row(3)])));
    await wait(0);
    const close = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Close',
    );
    await act(async () => {
      close?.click();
      await Promise.resolve();
    });
    await wait(0);
    act(() => root.render(render(client, [row(4, 'Typed there')])));
    await wait(0);
    type('Typed there, and mine');
    await wait(400);
    expect(sentDeliveries().at(-1)).toMatchObject({
      action: 'save-draft',
      text: 'Typed there, and mine',
      editToken: mine,
    });
  });

  it("doesn't move the base to a coalesced row past the refused revision, so a draft saved after the refusal can't be replaced unseen (CAN-8921)", async () => {
    const client = fakeClient(true, () =>
      sentDeliveries().filter((args) => args.action === 'save').length === 1 &&
      sentDeliveries().at(-1)?.action === 'save'
        ? new DirectControlError({
            name: 'RpcRemoteError',
            message:
              'The message changed. Review its current status before trying again.',
            code: 'external.message_changed',
          })
        : undefined,
    );
    act(() => root.render(render(client, [CANCELLED])));
    await wait(0);
    await pressEdit();
    const mine = String(sentDeliveries()[0]?.editToken);
    const row = (revision: number, draft?: string): ChatInputDeliveryView => ({
      ...EDITING,
      revision,
      editToken: mine,
      ...(draft !== undefined ? { draft } : {}),
    });
    const pressSave = async (): Promise<void> => {
      const save = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Save',
      );
      await act(async () => {
        save?.click();
        await Promise.resolve();
      });
    };
    act(() => root.render(render(client, [row(4)])));
    await wait(0);
    type('Mine');
    await pressSave();
    await wait(0);
    act(() => root.render(render(client, [row(6, 'Typed there again')])));
    await wait(0);
    await pressSave();
    expect(sentDeliveries().at(-1)).toMatchObject({
      action: 'save',
      rowRevision: 4,
      text: 'Mine',
    });
  });

  it("doesn't move the base to a draft the host saved after its refusal, so that draft can't be replaced unseen (CAN-8921)", async () => {
    const client = fakeClient(true, () =>
      sentDeliveries().filter((args) => args.action === 'save').length === 1 &&
      sentDeliveries().at(-1)?.action === 'save'
        ? new DirectControlError({
            name: 'RpcRemoteError',
            message:
              'The message changed. Review its current status before trying again.',
            code: 'external.message_changed',
          })
        : undefined,
    );
    act(() => root.render(render(client, [CANCELLED])));
    await wait(0);
    await pressEdit();
    const mine = String(sentDeliveries()[0]?.editToken);
    const row = (revision: number, draft?: string): ChatInputDeliveryView => ({
      ...EDITING,
      revision,
      editToken: mine,
      ...(draft !== undefined ? { draft } : {}),
    });
    const pressSave = async (): Promise<void> => {
      const save = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Save',
      );
      await act(async () => {
        save?.click();
        await Promise.resolve();
      });
    };
    act(() => root.render(render(client, [row(4)])));
    await wait(0);
    type('Mine');
    act(() => root.render(render(client, [row(5, 'Typed there')])));
    await wait(0);
    await pressSave();
    await wait(0);
    act(() => root.render(render(client, [row(6, 'Typed there again')])));
    await wait(0);
    await pressSave();
    expect(sentDeliveries().at(-1)).toMatchObject({
      action: 'save',
      rowRevision: 5,
      text: 'Mine',
    });
  });

  it("keeps the base for any other refusal, so a Save after it can't replace a newer draft (CAN-8921)", async () => {
    const client = fakeClient(true, () =>
      sentDeliveries().at(-1)?.action === 'save'
        ? new DirectControlError({
            name: 'RpcRemoteError',
            message: 'Something changed since this started.',
            code: 'external.state_changed',
          })
        : undefined,
    );
    act(() => root.render(render(client, [CANCELLED])));
    await wait(0);
    await pressEdit();
    const mine = String(sentDeliveries()[0]?.editToken);
    const row = (revision: number, draft?: string): ChatInputDeliveryView => ({
      ...EDITING,
      revision,
      editToken: mine,
      ...(draft !== undefined ? { draft } : {}),
    });
    const pressSave = async (): Promise<void> => {
      const save = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Save',
      );
      await act(async () => {
        save?.click();
        await Promise.resolve();
      });
    };
    act(() => root.render(render(client, [row(3)])));
    await wait(0);
    type('Mine');
    act(() => root.render(render(client, [row(4, 'Typed there')])));
    await wait(0);
    await pressSave();
    await wait(0);
    act(() => root.render(render(client, [row(5, 'Typed there again')])));
    await wait(0);
    await pressSave();
    expect(sentDeliveries().filter((args) => args.action === 'save')).toEqual([
      expect.objectContaining({ rowRevision: 3 }),
      expect.objectContaining({ rowRevision: 3 }),
    ]);
  });

  it.each([
    [
      'a dropped connection',
      (): Error => new RemoteTransportDisconnectedError('chat:command'),
    ],
    [
      'a call that timed out',
      (): Error =>
        new DirectControlError({
          name: 'RpcRemoteError',
          message: 'The other computer took too long to answer.',
          code: 'timeout',
        }),
    ],
    [
      'a session that shut down mid-call',
      (): Error =>
        new DirectControlError({
          name: 'RemoteSessionError',
          message: 'The session was shut down.',
          code: 'shut_down',
          outcome: 'unknown',
        }),
    ],
  ])(
    'keeps its session through an Edit the computer never answered, from %s (CAN-8921)',
    async (_path, unanswered) => {
      const client = fakeClient(true, (args) =>
        typeof args === 'object' &&
        args !== null &&
        'action' in args &&
        args.action === 'edit'
          ? unanswered()
          : undefined,
      );
      act(() => root.render(render(client, [CANCELLED])));
      await wait(0);
      await pressEdit();
      const mine = sentDeliveries()[0]?.editToken;
      expect(typeof mine).toBe('string');
      act(() =>
        root.render(render(client, [{ ...EDITING, editToken: String(mine) }])),
      );
      await wait(0);
      type('Mine');
      await wait(400);
      expect(sentDeliveries().at(-1)).toMatchObject({
        action: 'save-draft',
        text: 'Mine',
        editToken: mine,
      });
    },
  );

  it('keeps the editor as it was for an older host: no session token, and its draft still saves', async () => {
    const client = fakeClient();
    act(() => root.render(render(client, [CANCELLED])));
    await wait(0);
    await pressEdit();
    act(() => root.render(render(client, [EDITING])));
    await wait(0);
    type('Older host');
    await wait(400);
    expect(sentDeliveries()).toEqual([
      expect.objectContaining({ action: 'edit', rowRevision: 2 }),
      expect.objectContaining({ action: 'save-draft', text: 'Older host' }),
    ]);
    expect(sentDeliveries().some((args) => 'editToken' in args)).toBe(false);
  });
});

describe('agent-sent runs (CAN-9126)', () => {
  const sender = (verified: boolean) =>
    ({
      kind: 'external_agent',
      connectionId: '00000000-0000-4000-8000-000000000001',
      clientName: 'Helper',
      verified,
      userId: '00000000-0000-4000-8000-000000000002',
    }) as const;
  const STEERING: RemoteControlChatPart[] = [{ kind: 'steering', data: {} }];
  const byTestId = (id: string): Element[] =>
    Array.from(container.querySelectorAll(`[data-testid="${id}"]`));
  async function rendered(count: number): Promise<Element[]> {
    for (let i = 0; i < 100; i += 1) {
      if (byTestId('agent-sent-message').length >= count) break;
      await wait(20);
    }
    const boxes = byTestId('agent-sent-message');
    expect(boxes).toHaveLength(count);
    return boxes;
  }

  function renderPanel(
    steers: readonly { id: string; verified?: boolean; reply?: string }[],
  ): void {
    const messages: RemoteControlChatMessage[] = [
      {
        chatId: CHAT_ID,
        messageId: 'prompt',
        role: 'user',
        status: 'complete',
        text: 'Start',
        createdAtMs: 1_000,
      },
    ];
    steers.forEach((steer, index) => {
      messages.push({
        chatId: CHAT_ID,
        messageId: steer.id,
        role: 'user',
        continuesTurn: true,
        status: 'complete',
        text: `Note ${steer.id}`,
        parts: STEERING,
        createdAtMs: 2_000 + index * 10,
        agentSent: sender(steer.verified ?? true),
      });
      if (steer.reply !== undefined)
        messages.push({
          chatId: CHAT_ID,
          messageId: `${steer.id}-reply`,
          role: 'assistant',
          status: 'complete',
          text: steer.reply,
          createdAtMs: 2_005 + index * 10,
        });
    });
    act(() =>
      root.render(
        <CanopyClientProvider client={fakeClient()}>
          <Seed rows={[]} messages={messages} />
          <ChatPanel chatId={CHAT_ID} queueActionsEnabled />
        </CanopyClientProvider>,
      ),
    );
  }

  function renderRemoteControl(
    prompts: readonly { id: string; verified?: boolean; reply?: string }[],
  ): void {
    const views: RemoteControlChatMessageView[] = [];
    prompts.forEach((prompt, index) => {
      views.push({
        scope: 'worktree',
        localChatId: CHAT_ID,
        localMessageId: prompt.id,
        workspaceLocalId: 'project',
        worktreeLocalId: 'worktree',
        role: 'user',
        status: 'complete',
        content: `Note ${prompt.id}`,
        occurredAt: new Date(2_000 + index * 10).toISOString(),
        parts: [{ kind: 'prompt_source', data: { source: 'automated' } }],
        agentSent: sender(prompt.verified ?? true),
      });
      if (prompt.reply !== undefined)
        views.push({
          scope: 'worktree',
          localChatId: CHAT_ID,
          localMessageId: `${prompt.id}-reply`,
          workspaceLocalId: 'project',
          worktreeLocalId: 'worktree',
          role: 'assistant',
          status: 'complete',
          content: prompt.reply,
          occurredAt: new Date(2_005 + index * 10).toISOString(),
        });
    });
    act(() =>
      root.render(
        <CanopyClientProvider client={fakeClient()}>
          <RemoteControlTranscript
            messages={views}
            hydrating={false}
            turnInFlight={false}
            chatId={CHAT_ID}
          />
        </CanopyClientProvider>,
      ),
    );
  }

  describe.each([
    ['web Bot chat panel', renderPanel],
    ['Remote Control chat', renderRemoteControl],
  ] as const)('%s', (_surface, render) => {
    it('draws a run of three under one "Message from" line and one footer', async () => {
      render([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
      const boxes = await rendered(3);
      expect(byTestId('agent-sent-from-line')).toHaveLength(1);
      expect(byTestId('agent-sent-stamp')).toHaveLength(1);
      expect(
        boxes[0].querySelector('[data-testid="agent-sent-from-line"]'),
      ).not.toBeNull();
      expect(
        boxes[2].querySelector('[data-testid="agent-sent-stamp"]'),
      ).not.toBeNull();
      expect(container.textContent).not.toContain('Sent automatically');
      expect(
        byTestId('agent-sent-stamp-actions').map(
          (actions) => actions.childElementCount,
        ),
      ).toEqual([0]);
    });

    it("repeats an unverified app's warning on the run's later bubbles", async () => {
      render([
        { id: 'a', verified: false },
        { id: 'b', verified: false },
        { id: 'c', verified: false },
      ]);
      const boxes = await rendered(3);
      const repeated = boxes.map(
        (box) =>
          box.querySelector(
            '[data-testid="agent-sent-continuation-unverified"]',
          ) !== null,
      );
      expect(repeated).toEqual([false, true, true]);
      expect(byTestId('agent-sent-from-line')).toHaveLength(1);
    });

    it('ends a run at a row drawn between its messages', async () => {
      render([{ id: 'a', reply: 'On it.' }, { id: 'b' }, { id: 'c' }]);
      const boxes = await rendered(3);
      expect(byTestId('agent-sent-from-line')).toHaveLength(2);
      expect(byTestId('agent-sent-stamp')).toHaveLength(2);
      expect(
        boxes[1].querySelector('[data-testid="agent-sent-from-line"]'),
      ).not.toBeNull();
    });
  });
});

describe('a Resume names the message it continued', () => {
  const saved = (
    id: string,
    more: Partial<PersistedChatMessage>,
  ): RemoteControlChatMessage =>
    persistedMessageToRemoteControlMessage({
      scope: 'worktree',
      workspaceLocalId: 'project',
      worktreeLocalId: 'worktree',
      chatId: CHAT_ID,
      message: {
        id,
        role: 'user',
        timestamp: 1_000,
        blocks: [{ type: 'text', text: `Text of ${id}` }],
        ...more,
      },
    });
  const renderPanel = (messages: RemoteControlChatMessage[]): JSX.Element => (
    <>
      <Seed rows={[]} messages={messages} />
      <ChatPanel chatId={CHAT_ID} queueActionsEnabled />
    </>
  );
  const renderRemoteControl = (
    messages: RemoteControlChatMessage[],
  ): JSX.Element => (
    <RemoteControlTranscript
      messages={messages.map((message): RemoteControlChatMessageView => ({
        scope: 'worktree',
        localChatId: CHAT_ID,
        localMessageId: message.messageId,
        workspaceLocalId: 'project',
        worktreeLocalId: 'worktree',
        role: message.role,
        status: 'complete',
        content: message.text,
        occurredAt: new Date(message.createdAtMs).toISOString(),
        parts: message.parts,
        ...(message.agentSent && { agentSent: message.agentSent }),
      }))}
      hydrating={false}
      turnInFlight={false}
      chatId={CHAT_ID}
    />
  );
  const AUTOMATIC = [
    'Sent automatically · re-sent an automatic message',
    'Sent automatically · continued an automatic message',
  ];
  const TYPED = [
    'Sent automatically · re-sent your last message',
    'Sent automatically: Text of continue',
  ];
  const SENDERS: readonly [
    string,
    string,
    Partial<PersistedChatMessage>,
    readonly string[],
  ][] = [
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

  describe.each([
    ['web chat panel', renderPanel],
    ['Remote Control chat', renderRemoteControl],
  ] as const)('%s', (_surface, render) => {
    it.each(SENDERS)('sent by %s', async (_sender, id, sender, shown) => {
      const messages = [
        saved(id, sender),
        ...['resend', 'continue'].map((resume) =>
          saved(resume, {
            userMessageSource: 'auto_resume',
            autoResume: {
              reason: 'app_shutdown',
              resumesUserMessageId: id,
              resendsUserMessage: resume === 'resend',
            },
          }),
        ),
      ];
      act(() =>
        root.render(
          <CanopyClientProvider client={fakeClient()}>
            {render(messages)}
          </CanopyClientProvider>,
        ),
      );
      const attributions = (): (string | null)[] =>
        Array.from(
          container.querySelectorAll(
            '[data-testid="auto-resume-marker-attribution"]',
          ),
        ).map(({ textContent }) => textContent);
      for (let tries = 0; tries < 100; tries += 1) {
        if (attributions().length >= shown.length) break;
        await wait(20);
      }
      expect(attributions()).toEqual(shown);
    });
  });
});

describe('a long chat redraws only the turns that changed (CAN-9913)', () => {
  const TURNS = 4;
  const LATEST = `u${TURNS}`;
  const SETTLE_MS = 400;
  const text = (id: string): string =>
    id.startsWith('u') ? `Prompt ${id}.` : `Answer ${id}.`;
  const messages = (): RemoteControlChatMessage[] =>
    Array.from({ length: TURNS }, (_, index) => index + 1).flatMap(
      (turn): RemoteControlChatMessage[] => [
        {
          chatId: CHAT_ID,
          messageId: `u${turn}`,
          role: 'user',
          status: 'complete',
          text: text(`u${turn}`),
          createdAtMs: turn * 1_000,
        },
        {
          chatId: CHAT_ID,
          messageId: `n${turn}`,
          role: 'assistant',
          status: 'complete',
          text: text(`n${turn}`),
          createdAtMs: turn * 1_000 + 10,
        },
        {
          chatId: CHAT_ID,
          messageId: `a${turn}`,
          role: 'assistant',
          status: turn === TURNS ? 'streaming' : 'complete',
          text: text(`a${turn}`),
          createdAtMs: turn * 1_000 + 20,
        },
      ],
    );
  const messageOf = (id: string): RemoteControlChatMessage => {
    const message = messages().find((entry) => entry.messageId === id);
    if (!message) throw new Error(`No message ${id}`);
    return message;
  };
  const views = (
    scope: 'worktree' | 'standalone',
    changed: Readonly<Record<string, string>> = {},
  ): RemoteControlChatMessageView[] =>
    messages().map((message) => ({
      scope,
      localChatId: CHAT_ID,
      localMessageId: message.messageId,
      ...(scope === 'worktree'
        ? { workspaceLocalId: 'project', worktreeLocalId: 'worktree' }
        : {}),
      role: message.role,
      status: message.status,
      content: changed[message.messageId] ?? message.text,
      occurredAt: new Date(message.createdAtMs).toISOString(),
    }));
  const send = (): Promise<{
    commandId: string;
    queuedWhileReconnecting: boolean;
  }> =>
    Promise.resolve({ commandId: 'command', queuedWhileReconnecting: false });
  const typeText = (value: string): void => {
    const input = container.querySelector('[data-testid="composer-text"]');
    if (!(input instanceof HTMLTextAreaElement)) throw new Error('No composer');
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )?.set?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(input.value).toBe(value);
  };
  const forget = (): void => {
    mockDrawnTurns.length = 0;
    mockDrawnMessages.length = 0;
  };
  const shown = async (value: string): Promise<void> => {
    for (let i = 0; i < 100; i += 1) {
      if (container.textContent?.includes(value)) return;
      await wait(20);
    }
    throw new Error(`The chat never showed ${value}`);
  };

  beforeEach(() => {
    mockDrawsPanel = true;
    forget();
  });
  afterEach(() => {
    mockDrawsPanel = false;
  });

  describe('the messages each turn is given', () => {
    let cache: ReturnType<typeof createEmptyTurnGroupCache>;
    let given: ReturnType<typeof turnMessagesByTurn>;
    const give = (
      list: readonly RemoteControlChatMessage[],
    ): ReturnType<typeof turnMessagesByTurn> => {
      given = turnMessagesByTurn(
        computeIncrementalTurnGroups(CHAT_ID, list, cache, true),
        Object.fromEntries(list.map((entry) => [entry.messageId, entry])),
        given,
      );
      return given;
    };
    let list: RemoteControlChatMessage[];
    let first: ReturnType<typeof turnMessagesByTurn>;
    beforeEach(() => {
      cache = createEmptyTurnGroupCache();
      given = new Map();
      list = messages();
      first = give(list);
    });
    const expectOnlyChanged = (
      next: ReturnType<typeof turnMessagesByTurn>,
      changed: string,
    ): void => {
      expect(
        [...next.keys()].filter((turn) => next.get(turn) !== first.get(turn)),
      ).toEqual([changed]);
    };

    it('stay the same for finished turns while the newest reply grows', () => {
      const next = give(
        list.map((entry) =>
          entry.messageId === 'a4' ? { ...entry, text: 'Longer.' } : entry,
        ),
      );
      expect(next.size).toBe(TURNS);
      expectOnlyChanged(next, LATEST);
      expect(next.get(LATEST)?.a4?.text).toBe('Longer.');
    });

    it.each(['u2', 'n2', 'a2'])(
      'are new for a finished turn whose %s changed',
      (id) => {
        const next = give(
          list.map((entry) =>
            entry.messageId === id ? { ...entry, text: 'Changed.' } : entry,
          ),
        );
        expectOnlyChanged(next, 'u2');
        expect(next.get('u2')?.[id]?.text).toBe('Changed.');
      },
    );

    it('are new for a finished turn that gained a message', () => {
      const added: RemoteControlChatMessage = {
        ...messageOf('n2'),
        messageId: 'extra',
        createdAtMs: 2_015,
      };
      const next = give(
        list.flatMap((entry) =>
          entry.messageId === 'n2' ? [entry, added] : [entry],
        ),
      );
      expectOnlyChanged(next, 'u2');
      expect(next.get('u2')?.extra).toBe(added);
    });

    it('are new for a finished turn that lost a message', () => {
      const next = give(list.filter((entry) => entry.messageId !== 'n2'));
      expectOnlyChanged(next, 'u2');
      expect(next.get('u2')).not.toHaveProperty('n2');
    });
  });

  describe('a worktree chat', () => {
    const open = async (): Promise<
      (message: RemoteControlChatMessage) => void
    > => {
      const handlers = new Set<(event: ChatMessageEvent) => void>();
      const client = fakeClient(false, undefined, (name, handler) => {
        if (name !== 'chat.message') return () => undefined;
        handlers.add(handler);
        return () => {
          handlers.delete(handler);
        };
      });
      act(() =>
        root.render(
          <CanopyClientProvider client={client}>
            <BrandProvider brand={WEB_BRANDS[0]}>
              <RemoteControlChatView
                sessionId="direct"
                state={{
                  ...emptyRemoteControlShellState('active'),
                  worktreeChatLists: {
                    [worktreeChatListKey('project', 'worktree')]: 'loaded',
                  },
                  chatSummaries: [
                    {
                      localId: CHAT_ID,
                      chatId: CHAT_ID,
                      scope: 'worktree',
                      workspaceLocalId: 'project',
                      worktreeLocalId: 'worktree',
                      title: 'Chat',
                      turnActive: true,
                    },
                  ],
                  chatMessages: views('worktree'),
                }}
                target={{
                  kind: 'worktree',
                  workspaceLocalId: 'project',
                  worktreeLocalId: 'worktree',
                }}
                visibleStatus="active"
                commandsDisabled={false}
                hydrating={false}
                hideChatTabBar
                effectiveWorktreeChatId={CHAT_ID}
                onSendCommand={send}
              />
            </BrandProvider>
          </CanopyClientProvider>,
        ),
      );
      await shown(text('a3'));
      await wait(SETTLE_MS);
      expect(new Set(mockDrawnTurns)).toEqual(
        new Set(['u1', 'u2', 'u3', LATEST]),
      );
      expect(handlers.size).toBeGreaterThan(0);
      forget();
      return (message) =>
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
    };
    const finishedDrawn = (): string[] => [
      ...new Set(mockDrawnTurns.filter((turn) => turn !== LATEST)),
    ];

    it('leaves finished turns alone for each streamed chunk', async () => {
      const receive = await open();
      for (const [index, more] of ['More.', 'More words.'].entries())
        receive({
          ...messageOf('a4'),
          text: `${text('a4')} ${more}`,
          updatedAtMs: 5_000 + index,
        });
      await wait(0);
      expect(mockDrawnTurns).toContain(LATEST);
      expect(finishedDrawn()).toEqual([]);
    });

    it('leaves finished turns alone while someone types', async () => {
      await open();
      typeText('H');
      typeText('Hi');
      await wait(0);
      expect(finishedDrawn()).toEqual([]);
    });

    it('shows the new text of a finished turn, and redraws only that one', async () => {
      const receive = await open();
      receive({
        ...messageOf('a2'),
        text: 'A corrected answer.',
        updatedAtMs: 6_000,
      });
      await shown('A corrected answer.');
      expect(container.textContent).not.toContain(text('a2'));
      expect(finishedDrawn()).toEqual(['u2']);
    });
  });

  describe('a standalone chat', () => {
    const client = fakeClient();
    const open = (changed?: Readonly<Record<string, string>>): void =>
      act(() =>
        root.render(
          <CanopyClientProvider client={client}>
            <BrandProvider brand={WEB_BRANDS[0]}>
              <RemoteControlChatView
                sessionId="direct"
                state={{
                  ...emptyRemoteControlShellState('active'),
                  standaloneChats: [{ localId: CHAT_ID, title: 'Chat' }],
                  chatMessages: views('standalone', changed),
                }}
                target={{ kind: 'standalone-chat', standaloneChatId: CHAT_ID }}
                visibleStatus="active"
                commandsDisabled={false}
                hydrating={false}
                onSendCommand={send}
              />
            </BrandProvider>
          </CanopyClientProvider>,
        ),
      );

    it('leaves every message alone while someone types, and still shows a changed one', async () => {
      open();
      await shown(text('a3'));
      await wait(SETTLE_MS);
      expect(new Set(mockDrawnMessages).size).toBe(messages().length);
      forget();

      typeText('H');
      typeText('Hi');
      await wait(0);
      expect(mockDrawnMessages).toEqual([]);

      open({ a2: 'A corrected answer.' });
      await shown('A corrected answer.');
      expect(container.textContent).not.toContain(text('a2'));
      expect(mockDrawnMessages).toContain('a2');
    });
  });
});

describe('returned web messages', () => {
  beforeEach(() => {
    mockUsesRealInput = true;
  });
  afterEach(() => {
    mockUsesRealInput = false;
  });
  registerReturnedSendsSuite({
    SharedChatPanel: jest.requireActual<typeof SharedChatPanelModule>(
      '../remote-control-shared-chat-panel',
    ).RemoteControlSharedChatPanel,
    fakeClient: () => fakeClient(),
    panel: () => mockSharedPanel.mock.lastCall?.[0],
  });

  registerChatDraftsSuite({
    SharedChatPanel: jest.requireActual<typeof SharedChatPanelModule>(
      '../remote-control-shared-chat-panel',
    ).RemoteControlSharedChatPanel,
    fakeClient: () => fakeClient(),
    panel: () => mockSharedPanel.mock.lastCall?.[0],
  });
});
