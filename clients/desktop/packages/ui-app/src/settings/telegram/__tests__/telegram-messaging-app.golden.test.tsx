/** @jest-environment jsdom */
/**
 * Settings → Connections → Messaging apps → Telegram (CAN-9005), the row
 * desktop and web share, as the CAN-9002 mockups approved it.
 *
 * Pins what a person can do: Telegram has no row while its flag is off (the
 * page doesn't offer it) or it is unavailable with nothing linked; Connect is
 * a two-step dialog that makes the picked computer's one-time deep link,
 * opens Telegram, waits in "Finish in Telegram" and closes when the link
 * lands; connecting this desktop turns listening on for Telegram alone; a
 * linked account shows one line of state with at most one fix (Resume when
 * paused, Turn on when this desktop isn't listening, Change computer when
 * its computer is offline); and Change computer and Disconnect run the
 * person's own link through dialogs. A break offers Telegram behind a flag
 * that is off, links the wrong computer, or hides a way to stop it.
 */
import { act, type JSX, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountTelegramLinks } from '@canopy/protocol/settings/account-telegram-link';
import type { MessagingChannelId } from '@canopy/protocol/messaging-channels';
import { SettingsHostProvider, type SettingsUiHost } from '../../host';
import {
  MessagingAppsSlotsProvider,
  type MessagingThisComputerState,
} from '../../messaging/messaging-apps-host';
import { MessagingAppsSettings } from '../../messaging/MessagingAppsSettings';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const THIS_DEVICE = 'device-this';
const LINK = '33333333-3333-4333-8333-333333333333';
const DEEP_LINK = `https://t.me/UnstoppableBot?start=${'a'.repeat(43)}`;
const TELEGRAM: readonly MessagingChannelId[] = ['telegram'];

type Computer = AccountTelegramLinks['computers'][number];

function computer(
  remoteId: string,
  name: string,
  online = true,
  deviceId: string | null = null,
): Computer {
  return { remoteId, name, online, deviceId };
}

const THIS_COMPUTER = computer('remote-this', 'MacBook Pro', true, THIS_DEVICE);
const STUDIO = computer('remote-studio', 'Studio Mac');
const STUDIO_OFFLINE = computer('remote-studio', 'Studio Mac', false);

function link(
  status: 'active' | 'paused',
  linkedComputer: Computer = THIS_COMPUTER,
): AccountTelegramLinks['links'][number] {
  return {
    linkId: LINK,
    accountName: '@aquirk',
    computer: linkedComputer,
    status,
    attentionReason: null,
    linkedAt: '2026-12-03T00:00:00.000Z',
  };
}

function links(
  rows: AccountTelegramLinks['links'],
  computers: readonly Computer[],
  available = true,
): AccountTelegramLinks {
  return {
    available,
    unavailableReason: available ? null : 'entitlement_denied',
    botUsername: 'UnstoppableBot',
    links: rows,
    computers: [...computers],
  };
}

interface Harness {
  readonly reads: string[];
  readonly writes: { readonly operation: string; readonly input: unknown }[];
  readonly openExternal: jest.Mock;
  readonly host: SettingsUiHost;
  /** What the next reads answer. */
  set(next: AccountTelegramLinks): void;
}

function harness(data: AccountTelegramLinks): Harness {
  const reads: string[] = [];
  const writes: { operation: string; input: unknown }[] = [];
  let current = data;
  const client = {
    read: (operation: string): Promise<unknown> => {
      reads.push(operation);
      return operation === 'account.telegram.link.read'
        ? Promise.resolve(current)
        : Promise.reject(new Error(`unexpected read ${operation}`));
    },
    write: (operation: string, input: unknown): Promise<unknown> => {
      writes.push({ operation, input });
      if (operation === 'account.telegram.link.start')
        return Promise.resolve({
          ok: true,
          url: DEEP_LINK,
          expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        });
      return Promise.resolve({ ok: true });
    },
  };
  const openExternal = jest.fn();
  const navigation = { openExternal };
  const host = {
    client,
    privacy: { blockClassName: '', maskClassName: '' },
    webOrigin: () => 'https://web.test',
    logger: () => ({
      info: (): void => undefined,
      warn: (): void => undefined,
      error: (): void => undefined,
    }),
    useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
    usePathname: () => '/account/integrations',
    useSearchParams: () => new URLSearchParams(),
    useNavigation: () => navigation,
    useBrand: () => ({ displayName: 'Unstoppable' }),
  } as unknown as SettingsUiHost;
  return {
    reads,
    writes,
    openExternal,
    host,
    set: (next) => {
      current = next;
    },
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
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

async function settle(): Promise<void> {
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
  await settle();
}

async function click(testId: string): Promise<void> {
  const element = document.querySelector<HTMLElement>(
    `[data-testid="${testId}"]`,
  );
  if (element === null) throw new Error(`no ${testId}`);
  await act(async () => {
    element.click();
    await Promise.resolve();
  });
  await settle();
}

function byTestId(testId: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${testId}"]`);
}

function thisComputer(
  telegramListening: boolean | null,
): MessagingThisComputerState & { setListening: jest.Mock } {
  return {
    deviceId: THIS_DEVICE,
    listening: (channel) => (channel === 'telegram' ? telegramListening : null),
    setListening: jest.fn((): Promise<void> => Promise.resolve()),
  };
}

function desktopWrap(
  host: SettingsUiHost,
  computerState: MessagingThisComputerState,
): (children: ReactNode) => JSX.Element {
  return (children) => (
    <SettingsHostProvider host={host}>
      <MessagingAppsSlotsProvider
        slots={{ useThisComputer: () => computerState }}
      >
        {children}
      </MessagingAppsSlotsProvider>
    </SettingsHostProvider>
  );
}

function webWrap(host: SettingsUiHost): (children: ReactNode) => JSX.Element {
  return (children) => (
    <SettingsHostProvider host={host}>{children}</SettingsHostProvider>
  );
}

describe('offered', () => {
  it('has no row and reads nothing while its flag is off', async () => {
    const h = harness(links([], [THIS_COMPUTER]));
    await render(
      <MessagingAppsSettings userId="user-1" channels={[]} />,
      desktopWrap(h.host, thisComputer(false)),
    );
    expect(byTestId('telegram-link-ready-row')).toBeNull();
    expect(h.reads).toEqual([]);
  });

  it('has no row when unavailable with nothing linked', async () => {
    const h = harness(links([], [], false));
    await render(
      <MessagingAppsSettings userId="user-1" channels={TELEGRAM} />,
      webWrap(h.host),
    );
    expect(document.body.textContent).not.toContain('Telegram');
  });
});

describe('connect', () => {
  it('makes the picked computer’s deep link, opens Telegram and waits until the link lands', async () => {
    jest.useFakeTimers();
    const h = harness(links([], [THIS_COMPUTER, STUDIO]));
    await render(
      <MessagingAppsSettings userId="user-1" channels={TELEGRAM} />,
      webWrap(h.host),
    );
    expect(byTestId('telegram-link-ready-row')?.textContent).toContain(
      'Message the Unstoppable bot to start work on your computer',
    );
    await click('telegram-link-connect');
    const dialog = byTestId('telegram-link-connect-dialog');
    expect(dialog?.textContent).toContain('Connect Telegram');
    expect(dialog?.textContent).toContain('Only your own messages reach it.');
    await click('telegram-link-connect-confirm');
    expect(h.writes).toEqual([
      {
        operation: 'account.telegram.link.start',
        input: { remoteId: 'remote-this' },
      },
    ]);
    expect(h.openExternal).toHaveBeenCalledWith(DEEP_LINK);
    const finish = byTestId('telegram-link-finish-dialog');
    expect(finish?.textContent).toContain('Finish in Telegram');
    expect(finish?.textContent).toContain(
      'In the chat with @UnstoppableBot, tap Start.',
    );
    // The token itself is never drawn.
    expect(finish?.textContent).not.toContain('a'.repeat(43));

    h.set(links([link('active')], [THIS_COMPUTER, STUDIO]));
    await act(async () => {
      jest.advanceTimersByTime(3_000);
      await Promise.resolve();
    });
    await settle();
    expect(byTestId('telegram-link-finish-dialog')).toBeNull();
    expect(byTestId('telegram-link-row')?.textContent).toContain(
      '@aquirk · Telegram',
    );
    expect(byTestId('telegram-link-row')?.textContent).toContain(
      'Starts work on MacBook Pro',
    );
  });

  it('turns listening on for Telegram alone when it connects this desktop', async () => {
    const h = harness(links([], [THIS_COMPUTER]));
    const computerState = thisComputer(false);
    await render(
      <MessagingAppsSettings userId="user-1" channels={TELEGRAM} />,
      desktopWrap(h.host, computerState),
    );
    expect(byTestId('telegram-link-ready-row')?.textContent).toContain(
      'start work on this computer',
    );
    await click('telegram-link-connect');
    await click('telegram-link-connect-confirm');
    expect(computerState.setListening.mock.calls).toEqual([['telegram', true]]);
  });
});

describe('a linked account', () => {
  it('makes Resume a paused row’s one fix', async () => {
    const h = harness(links([link('paused')], [THIS_COMPUTER]));
    await render(
      <MessagingAppsSettings userId="user-1" channels={TELEGRAM} />,
      desktopWrap(h.host, thisComputer(true)),
    );
    expect(byTestId('telegram-link-row')?.textContent).toContain(
      "Paused. Messages don't start work.",
    );
    await click('telegram-link-resume');
    expect(h.writes).toEqual([
      {
        operation: 'account.telegram.link.pause',
        input: { linkId: LINK, paused: false },
      },
    ]);
  });

  it('offers Turn on where this desktop is the linked one and isn’t listening', async () => {
    const h = harness(links([link('active')], [THIS_COMPUTER]));
    const computerState = thisComputer(false);
    await render(
      <MessagingAppsSettings userId="user-1" channels={TELEGRAM} />,
      desktopWrap(h.host, computerState),
    );
    expect(byTestId('telegram-link-row')?.textContent).toContain(
      "This computer isn't listening for Telegram messages",
    );
    await click('telegram-link-turn-on');
    expect(computerState.setListening.mock.calls).toEqual([['telegram', true]]);
  });

  it('makes Change computer the fix for an offline computer and moves the link', async () => {
    const h = harness(
      links([link('active', STUDIO_OFFLINE)], [THIS_COMPUTER, STUDIO_OFFLINE]),
    );
    await render(
      <MessagingAppsSettings userId="user-1" channels={TELEGRAM} />,
      webWrap(h.host),
    );
    expect(byTestId('telegram-link-row')?.textContent).toContain(
      "Studio Mac is offline, so messages wait until it's back",
    );
    await click('telegram-link-change-fix');
    expect(byTestId('telegram-link-change-dialog')?.textContent).toContain(
      'Messages from @aquirk on Telegram will start work on the computer you choose.',
    );
    await click('telegram-link-change-save');
    expect(h.writes).toEqual([
      {
        operation: 'account.telegram.link.move',
        input: { linkId: LINK, remoteId: 'remote-this' },
      },
    ]);
  });

  it('pauses and disconnects from the More menu', async () => {
    const h = harness(links([link('active', STUDIO)], [THIS_COMPUTER, STUDIO]));
    await render(
      <MessagingAppsSettings userId="user-1" channels={TELEGRAM} />,
      webWrap(h.host),
    );
    await click('telegram-link-more');
    const items = Array.from(
      document.querySelectorAll(
        '[data-testid="telegram-link-menu"] [role="menuitem"]',
      ),
    ).map((item) => item.textContent?.trim());
    expect(items).toEqual(['Pause', 'Change computer', 'Disconnect']);
    await click('telegram-link-disconnect');
    const confirm = byTestId('telegram-link-disconnect-dialog');
    expect(confirm?.textContent).toContain('Disconnect Telegram?');
    expect(confirm?.textContent).toContain(
      'Messages from @aquirk stop reaching Studio Mac.',
    );
    await click('confirm-dialog-confirm');
    expect(h.writes).toEqual([
      { operation: 'account.telegram.link.remove', input: { linkId: LINK } },
    ]);
  });
});
