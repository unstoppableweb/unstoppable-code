/** @jest-environment jsdom */
/**
 * The shared chat panel web Remote Control renders for a paired computer's
 * worktree chat: a delivery row the desktop opened for editing takes neither
 * the browser's focus nor a draft until Edit is pressed in the browser
 * (CAN-8779). `RemoteControlSharedChatPanel` passes `requireLocalEdit` to it.
 * A host that checks the editor's session (protocol 31, CAN-8814) gets this
 * browser's token on that panel and on a standalone chat's list, and drafts
 * save only within it; an older host keeps the editor as it was.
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
} from '@canopy/protocol/remote-control/shell';
import { RemoteContentImagePolicy } from '@/components/remote-content-image-policy';
import { ChatPanel } from '@canopy/ui-app';
import { WebWorkflowAgentTranscript } from '../chat/workflow-agent-transcript';
import { RemoteControlDeliveryList } from '../remote-control-delivery-list';
import { dispatchReceiptlessRemoteCommand } from '@/lib/canopy-client/remote-shell-commands';
import { RemoteTransportDisconnectedError } from '@canopy/protocol/remote-control';
import { DirectControlError } from '@/lib/remote-control-direct/client';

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
    const tool = [
      ...container.querySelectorAll('[data-testid="chat-message-parts"]'),
    ].find((element) => element.textContent?.includes('readRun'));
    if (!text || !tool) throw new Error('The reply did not render');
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
