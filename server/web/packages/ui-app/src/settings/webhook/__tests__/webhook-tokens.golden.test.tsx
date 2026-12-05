/** @jest-environment jsdom */
/**
 * Settings → Connections → Messaging apps → Webhook (CAN-9006), shared by
 * desktop and web, as the design review approved it (mockups A1, A2, C1–C3,
 * D4 and E3).
 *
 * Pins what a person can do with their webhook tokens: the row is hidden
 * where the webhook isn't offered (its flag is off); with no token it is Not
 * connected and offers Create token, with tokens it is Connected and says how
 * many and when one was last used; Create is a dialog that names the token
 * and picks one computer, starting on this computer on a desktop; the new
 * token's value shows once, with an example that never repeats it, and is
 * gone once the dialog closes; Manage tokens lists each token with its
 * computer and last use; and Revoke asks first and revokes only the token
 * it names. A break hides the way to stop a token, revokes without asking,
 * or leaves a token's value on screen after it was shown once.
 */
import { act, type JSX, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountWebhookTokens } from '@canopy/protocol/settings/account-webhook-tokens';
import type { MessagingChannelId } from '@canopy/protocol/messaging-channels';
import { SettingsHostProvider, type SettingsUiHost } from '../../host';
import { SlackLinkHostProvider } from '../../slack/slack-settings-host';
import {
  MessagingAppsSlotsProvider,
  type MessagingThisComputerState,
} from '../../messaging/messaging-apps-host';
import { MessagingAppsSettings } from '../../messaging/MessagingAppsSettings';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const THIS_DEVICE = 'device-this';
const SECRET = `cwh_${'A'.repeat(43)}`;
const TOKEN_A = '11111111-1111-4111-8111-111111111111';
const TOKEN_B = '22222222-2222-4222-8222-222222222222';
const NOW = Date.parse('2026-12-04T12:00:00.000Z');

const THIS_COMPUTER = {
  remoteId: 'remote-this',
  name: 'MacBook Pro',
  online: true,
  deviceId: THIS_DEVICE,
};
const STUDIO = {
  remoteId: 'remote-studio',
  name: 'Studio Mac',
  online: true,
  deviceId: 'device-studio',
};

function token(
  tokenId: string,
  name: string,
  lastUsedAt: string | null,
  computer = THIS_COMPUTER,
): AccountWebhookTokens['tokens'][number] {
  return {
    tokenId,
    name,
    computer,
    lastUsedAt,
    createdAt: '2026-12-01T00:00:00.000Z',
  };
}

interface Harness {
  readonly writes: { readonly operation: string; readonly input: unknown }[];
  readonly host: SettingsUiHost;
}

function harness(data: AccountWebhookTokens): Harness {
  const writes: { operation: string; input: unknown }[] = [];
  let current = data;
  const client = {
    read: (operation: string): Promise<unknown> =>
      operation === 'account.webhook.tokens.read'
        ? Promise.resolve(current)
        : Promise.reject(new Error(`unexpected read ${operation}`)),
    write: (operation: string, input: unknown): Promise<unknown> => {
      writes.push({ operation, input });
      if (operation === 'account.webhook.tokens.create') {
        const { name, remoteId } = input as { name: string; remoteId: string };
        const created = token(
          '33333333-3333-4333-8333-333333333333',
          name,
          null,
          remoteId === STUDIO.remoteId ? STUDIO : THIS_COMPUTER,
        );
        current = { ...current, tokens: [created, ...current.tokens] };
        return Promise.resolve({ ok: true, token: created, secret: SECRET });
      }
      if (operation === 'account.webhook.tokens.revoke') {
        const { tokenId } = input as { tokenId: string };
        current = {
          ...current,
          tokens: current.tokens.filter((each) => each.tokenId !== tokenId),
        };
      }
      return Promise.resolve({ ok: true });
    },
  };
  const navigation = { openExternal: jest.fn() };
  const router = { push: jest.fn(), replace: jest.fn() };
  const params = new URLSearchParams();
  const host = {
    client,
    privacy: { blockClassName: '', maskClassName: '' },
    webOrigin: () => 'https://web.test',
    logger: () => ({
      info: (): void => undefined,
      warn: (): void => undefined,
      error: (): void => undefined,
    }),
    useRouter: () => router,
    usePathname: () => '/account/integrations',
    useSearchParams: () => params,
    useNavigation: () => navigation,
    useBrand: () => ({ displayName: 'Canopy' }),
  } as unknown as SettingsUiHost;
  return { writes, host };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, doNotFake: ['queueMicrotask'] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  jest.useRealTimers();
});

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1)
    await act(async () => {
      await Promise.resolve();
    });
}

async function render(
  element: JSX.Element,
  wrap: (children: ReactNode) => JSX.Element,
): Promise<void> {
  await act(async () => {
    root.render(wrap(element));
    await Promise.resolve();
  });
  await flush();
}

function desktopWrap(
  host: SettingsUiHost,
  thisComputer: MessagingThisComputerState = {
    deviceId: THIS_DEVICE,
    listening: () => null,
  },
): (children: ReactNode) => JSX.Element {
  return (children) => (
    <SettingsHostProvider host={host}>
      <SlackLinkHostProvider
        ports={{
          kind: 'thisComputer',
          connectThisComputer: () => Promise.resolve({ ok: true }),
        }}
      >
        <MessagingAppsSlotsProvider
          slots={{ useThisComputer: () => thisComputer }}
        >
          {children}
        </MessagingAppsSlotsProvider>
      </SlackLinkHostProvider>
    </SettingsHostProvider>
  );
}

function byTestId(testId: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${testId}"]`);
}

async function click(testId: string): Promise<void> {
  const element = byTestId(testId);
  if (element === null) throw new Error(`no ${testId}`);
  await act(async () => {
    element.click();
    await Promise.resolve();
  });
  await flush();
}

async function type(testId: string, value: string): Promise<void> {
  const input = byTestId(testId);
  if (!(input instanceof HTMLInputElement)) throw new Error(`no ${testId}`);
  await act(async () => {
    // React tracks the value through the prototype's setter.
    Reflect.set(HTMLInputElement.prototype, 'value', value, input);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
  });
}

const WEBHOOK: readonly MessagingChannelId[] = ['webhook'];

describe('the Webhook row', () => {
  it('is hidden where the webhook is not offered', async () => {
    const { host, writes } = harness({ tokens: [], computers: [] });
    await render(
      <MessagingAppsSettings userId="user-1" channels={[]} />,
      desktopWrap(host),
    );
    expect(byTestId('webhook-row')).toBeNull();
    expect(byTestId('messaging-apps')).toBeNull();
    expect(writes).toEqual([]);
  });

  it('with no token is Not connected and offers Create token', async () => {
    const { host } = harness({ tokens: [], computers: [THIS_COMPUTER] });
    await render(
      <MessagingAppsSettings userId="user-1" channels={WEBHOOK} />,
      desktopWrap(host),
    );
    const notConnected = byTestId('messaging-apps-not-connected');
    expect(
      notConnected?.querySelector('[data-testid="webhook-row"]'),
    ).not.toBeNull();
    expect(byTestId('webhook-state')?.textContent).toBe(
      'Send messages from Shortcuts, n8n, Zapier or scripts',
    );
    expect(byTestId('webhook-create')?.textContent).toBe('Create token');
  });

  it('with tokens is Connected, with the count and the latest use', async () => {
    const { host } = harness({
      tokens: [
        token(TOKEN_A, 'iPhone Shortcuts', '2026-12-04T09:00:00.000Z'),
        token(TOKEN_B, 'n8n', null, STUDIO),
      ],
      computers: [THIS_COMPUTER, STUDIO],
    });
    await render(
      <MessagingAppsSettings userId="user-1" channels={WEBHOOK} />,
      desktopWrap(host),
    );
    const connected = byTestId('messaging-apps-connected');
    expect(
      connected?.querySelector('[data-testid="webhook-row"]'),
    ).not.toBeNull();
    expect(byTestId('webhook-state')?.textContent).toBe(
      '2 tokens · last used 3 hours ago',
    );
    expect(byTestId('webhook-manage')?.textContent).toBe('Manage tokens');
  });
});

describe('create and shown once', () => {
  it('creates for the picked computer, shows the value once, then drops it', async () => {
    const { host, writes } = harness({
      tokens: [],
      computers: [STUDIO, THIS_COMPUTER],
    });
    await render(
      <MessagingAppsSettings userId="user-1" channels={WEBHOOK} />,
      desktopWrap(host),
    );
    await click('webhook-create');
    expect(byTestId('webhook-create-dialog')).not.toBeNull();
    // A desktop starts on this computer.
    expect(byTestId('webhook-create-computer')?.textContent).toContain(
      'This computer (MacBook Pro)',
    );
    await type('webhook-create-name', '  iPhone Shortcuts ');
    await click('webhook-create-submit');
    expect(writes).toEqual([
      {
        operation: 'account.webhook.tokens.create',
        input: { name: 'iPhone Shortcuts', remoteId: THIS_COMPUTER.remoteId },
      },
    ]);
    expect(byTestId('webhook-created-token')?.textContent).toBe(SECRET);
    const example = byTestId('webhook-created-example')?.textContent ?? '';
    expect(example).toContain(
      'curl -X POST https://web.test/api/v1/messaging/webhook/messages',
    );
    expect(example).toContain('Bearer cwh_…');
    expect(example).not.toContain(SECRET);
    await click('webhook-created-done');
    expect(byTestId('webhook-created-dialog')).toBeNull();
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(byTestId('webhook-state')?.textContent).toBe('1 token · never used');
  });
});

describe('manage and revoke', () => {
  it('lists each token and revokes only after asking, only the one named', async () => {
    const { host, writes } = harness({
      tokens: [
        token(TOKEN_A, 'iPhone Shortcuts', '2026-12-04T09:00:00.000Z'),
        token(TOKEN_B, 'n8n', null, STUDIO),
      ],
      computers: [THIS_COMPUTER, STUDIO],
    });
    await render(
      <MessagingAppsSettings userId="user-1" channels={WEBHOOK} />,
      desktopWrap(host),
    );
    await click('webhook-manage');
    const dialog = byTestId('webhook-manage-dialog');
    expect(dialog?.textContent).toContain('iPhone Shortcuts');
    expect(dialog?.textContent).toContain(
      'MacBook Pro · last used 3 hours ago',
    );
    expect(dialog?.textContent).toContain('Studio Mac · never used');

    await click(`webhook-token-${TOKEN_B}-more`);
    await click(`webhook-token-${TOKEN_B}-revoke`);
    expect(byTestId('webhook-revoke-dialog')?.textContent).toContain(
      'Revoke "n8n"?',
    );
    expect(writes).toEqual([]);

    // Cancel goes back to the list and revokes nothing.
    const cancel = byTestId('confirm-dialog-cancel');
    await act(async () => {
      cancel?.click();
      await Promise.resolve();
    });
    await flush();
    expect(writes).toEqual([]);
    expect(byTestId('webhook-manage-dialog')).not.toBeNull();

    await click(`webhook-token-${TOKEN_B}-more`);
    await click(`webhook-token-${TOKEN_B}-revoke`);
    await click('webhook-revoke-confirm');
    expect(writes).toEqual([
      {
        operation: 'account.webhook.tokens.revoke',
        input: { tokenId: TOKEN_B },
      },
    ]);
    expect(byTestId('webhook-state')?.textContent).toBe(
      '1 token · last used 3 hours ago',
    );
  });
});

describe('listening on this computer', () => {
  /** This desktop, listening for the webhook or not; the rest unknown. */
  function here(webhook: boolean): MessagingThisComputerState & {
    setListening: jest.Mock;
  } {
    const state = { webhook };
    return {
      deviceId: THIS_DEVICE,
      listening: (channel: MessagingChannelId) =>
        channel === 'webhook' ? state.webhook : null,
      setListening: jest.fn(
        (channel: MessagingChannelId, value: boolean): Promise<void> => {
          if (channel === 'webhook') state.webhook = value;
          return Promise.resolve();
        },
      ),
    };
  }

  it('offers Turn on for the webhook alone while a token here is not heard', async () => {
    const { host } = harness({
      tokens: [token(TOKEN_A, 'iPhone Shortcuts', null)],
      computers: [THIS_COMPUTER],
    });
    const computer = here(false);
    await render(
      <MessagingAppsSettings userId="user-1" channels={WEBHOOK} />,
      desktopWrap(host, computer),
    );
    expect(byTestId('webhook-state')?.textContent).toBe(
      "This computer isn't listening for Webhook messages",
    );
    await click('webhook-turn-on');
    expect(computer.setListening.mock.calls).toEqual([['webhook', true]]);
  });

  it('turns listening on for a token created here, and off with its last token here', async () => {
    const { host } = harness({
      tokens: [],
      computers: [THIS_COMPUTER, STUDIO],
    });
    const computer = here(false);
    await render(
      <MessagingAppsSettings userId="user-1" channels={WEBHOOK} />,
      desktopWrap(host, computer),
    );
    await click('webhook-create');
    await type('webhook-create-name', 'Shortcuts');
    await click('webhook-create-submit');
    expect(computer.setListening.mock.calls).toEqual([['webhook', true]]);
    await click('webhook-created-done');
    await click('webhook-manage');
    const created = '33333333-3333-4333-8333-333333333333';
    await click(`webhook-token-${created}-more`);
    await click(`webhook-token-${created}-revoke`);
    await click('webhook-revoke-confirm');
    expect(computer.setListening.mock.calls).toEqual([
      ['webhook', true],
      ['webhook', false],
    ]);
  });
});
