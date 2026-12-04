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
import { useChatStoreApi } from '@canopy/app-state';
import type { ChatInputDeliveryView } from '@canopy/protocol/remote-control/shell';
import { ChatPanel } from '@canopy/ui-app';
import { RemoteControlDeliveryList } from '../remote-control-delivery-list';
import { dispatchReceiptlessRemoteCommand } from '@/lib/canopy-client/remote-shell-commands';

const CHAT_ID = 'chat-1';

let container: HTMLDivElement;
let root: Root;
const commands: Array<[string, unknown]> = [];

/**
 * A client whose project's capabilities say whether its host checks a
 * delivery editor's session (CAN-8815), as `capabilitiesFor` reports them.
 */
function fakeClient(editTokens = false): CanopyClient {
  const client = {
    capabilitiesFor: (): Partial<CanopyCapabilities> =>
      editTokens ? { chatDeliveryEditTokens: true } : {},
    command: (name: string, args: unknown): Promise<unknown> => {
      commands.push([name, args]);
      return Promise.resolve(undefined);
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

function Seed({ rows }: { rows: readonly ChatInputDeliveryView[] }): null {
  const store = useChatStoreApi();
  store.getState().hydrate(CHAT_ID, [], {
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
