/** @jest-environment jsdom */
/**
 * The shared chat panel web Remote Control renders for a paired computer's
 * worktree chat: a delivery row the desktop opened for editing takes neither
 * the browser's focus nor a draft until Edit is pressed in the browser
 * (CAN-8779). `RemoteControlSharedChatPanel` passes `requireLocalEdit` to it.
 * A host that checks the editor's session (protocol 31, CAN-8814) gets this
 * browser's token on that panel and on a standalone chat's list, and drafts
 * save only within it; an older host keeps the editor as it was.
 *
 * Back-to-back agent-sent messages from one sender read as one run on both
 * web transcripts, as on desktop (CAN-9126): one "Message from" line above
 * the first, one footer under the last, and an unverified app's warning
 * repeated on its later bubbles. Any row drawn between them ends the run.
 */
import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CanopyCapabilities, CanopyClient } from '@canopy/app-core';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import {
  appendContinuedParts,
  persistedMessageToRemoteControlMessage,
  type PersistedChatMessage,
} from '@canopy/agent-transcript';
import { useChatStoreApi } from '@canopy/app-state';
import type {
  ChatInputDeliveryView,
  RemoteControlChatMessage,
  RemoteControlChatPart,
} from '@canopy/protocol/remote-control/shell';
import { RemoteContentImagePolicy } from '@/components/remote-content-image-policy';
import { ChatPanel } from '@canopy/ui-app';
import { WebWorkflowAgentTranscript } from '../chat/workflow-agent-transcript';
import { RemoteControlDeliveryList } from '../remote-control-delivery-list';
import { dispatchReceiptlessRemoteCommand } from '@/lib/canopy-client/remote-shell-commands';
import { RemoteTransportDisconnectedError } from '@canopy/protocol/remote-control';
import { botTriggerMessageText } from '@canopy/protocol/bots/bot-triggers';
import { DirectControlError } from '@/lib/remote-control-direct/client';
import { ChatTranscript as RemoteControlTranscript } from '../remote-control-chat-view';
import type { RemoteControlChatMessageView } from '../remote-control-types';

const CHAT_ID = 'chat-1';

let container: HTMLDivElement;
let root: Root;
const commands: Array<[string, unknown]> = [];

/**
 * A client whose project's capabilities say whether its host checks a
 * delivery editor's session (CAN-8815), as `capabilitiesFor` reports them.
 */
function fakeClient(
  editTokens = false,
  refuse?: (args: unknown) => Error | undefined,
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
    subscribe: (): (() => void) => () => undefined,
  };
  return new Proxy(client, {
    get: (target, key) =>
      key in target
        ? target[key as keyof typeof target]
        : (): Promise<undefined> => Promise.resolve(undefined),
  }) as unknown as CanopyClient;
}

/** A row the desktop opened for editing, as the host reports it. */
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
  // The transcript loads lazily.
  for (let i = 0; i < 50 && !container.querySelector('img'); i += 1)
    await wait(20);
  const loaded = [...container.querySelectorAll('img')].map((img) =>
    img.getAttribute('alt'),
  );
  // The URL sanitizer already drops `data:` (and `file:`) in a transcript.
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

// A Claude answer is persisted as one row, or as a row per content block that
// the computer merges into one message before it reaches the browser.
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
    // Text first, then the tool call, in the order the agent wrote them.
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
            // As a reader that trimmed the text passes it on.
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
  // An event with no title keeps its title line through a trim.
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
  // The body stays behind the row until it is opened; an empty one has none.
  expect(container.textContent).not.toContain('Two checks failed.');
  expect(webhook.getAttribute('aria-expanded')).toBeNull();
  expect(linear.getAttribute('aria-expanded')).toBeNull();
  act(() => github.click());
  expect(container.textContent).toContain('Two checks failed.\nSee the run.');
  // Any other watcher message keeps its own row.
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

/** The delivery actions sent, as plain records. */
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

/**
 * One surface's delivery list: the shared panel's, or a standalone chat's,
 * which sends through the Remote Control command (CAN-8814).
 */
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
          // Through the Remote Control command's own mapping.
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
    // The refusal as a browser receives it from the computer, with its code.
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
    // The computer's own newer draft, in this session.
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
    // Close with nothing typed, refused as stale before any newer row.
    await press('Close');
    await wait(0);
    // The untouched editor adopts the newer draft, and text is typed on it.
    act(() => root.render(render(client, [row(4, 'Typed there')])));
    await wait(0);
    type('Typed there, and mine');
    // A still newer draft, never shown here, arrives.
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
    // The newer draft arrives, and is adopted, before Close is refused.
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
    // The untouched editor adopts the newer draft; typing on it autosaves.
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
    // Save at 4 is refused (the host is at 5) before any newer row arrives.
    await pressSave();
    await wait(0);
    // Snapshots coalesce: the host saves 6, and this browser never sees 5.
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
    // This browser has seen 5 when Save at 4 is refused; the host is at 5 too.
    act(() => root.render(render(client, [row(5, 'Typed there')])));
    await wait(0);
    await pressSave();
    await wait(0);
    // The host saves another draft after refusing.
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
    // A refusal that isn't a revision conflict, such as a settings change.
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
    // A newer draft is already here when the refusal comes back, and a
    // still newer one arrives after it.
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

  // A call the computer never answered, as each path delivers it to the
  // browser: it may have run there, so the editor keeps its session.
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
      // The computer had opened it under this session after all.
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

  /** The shared panel a web Bot chat mounts, with agent-sent steers. */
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

  /** The Remote Control flat list, with back-to-back agent-sent prompts. */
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
        // Hosts mark every message a person did not write as automated.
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
      // The line names the sender, so no bubble says "Sent automatically".
      expect(container.textContent).not.toContain('Sent automatically');
      // Web reports no voice features, so the footer has no Read aloud.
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
