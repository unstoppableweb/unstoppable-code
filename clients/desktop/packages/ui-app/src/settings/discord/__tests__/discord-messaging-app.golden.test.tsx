/** @jest-environment jsdom */
/**
 * Settings → Connections → Messaging apps → Discord (CAN-9007), shared by
 * desktop and web, as the approved mockups draw it (A2, B1, D1–D4, E1, E3).
 *
 * Pins what a person can do with Discord here: with Discord's flag off (or
 * no bot in this deployment) there is no Discord row at all; Connect opens a
 * dialog with a computer picker, the Add to Discord link and Log in with
 * Discord, which starts the link for the picked computer only and opens
 * Discord in the browser; a linked account's row says one line of state with
 * at most one fix (Resume when paused, Change computer when its computer is
 * offline, Turn on for Discord alone on the computer it runs on), and its
 * More menu holds Pause, Change computer and Disconnect, which act on that
 * link only; and Disconnect asks first. A break shows Discord where it isn't
 * offered, links the wrong computer, or turns listening on for another
 * channel.
 */
import { act, type JSX, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountDiscordLinks } from '@canopy/protocol/settings/account-discord-link';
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
const INSTALL_URL =
  'https://discord.com/oauth2/authorize?client_id=1&scope=bot+applications.commands&permissions=309237712960';
const AUTHORIZE_URL =
  'https://discord.com/oauth2/authorize?client_id=1&response_type=code&scope=identify';

function computer(
  remoteId: string,
  name: string,
  online = true,
  deviceId: string | null = null,
): AccountDiscordLinks['computers'][number] {
  return { remoteId, name, online, deviceId };
}

const THIS_COMPUTER = computer('remote-this', 'MacBook Pro', true, THIS_DEVICE);
const STUDIO = computer('remote-studio', 'Studio Mac');
const STUDIO_OFFLINE = computer('remote-studio', 'Studio Mac', false);

function discordLink(
  status: 'active' | 'paused',
  linkedComputer = THIS_COMPUTER,
): AccountDiscordLinks['links'][number] {
  return {
    linkId: LINK,
    username: 'aquirk',
    computer: linkedComputer,
    status,
    attentionReason: null,
    linkedAt: '2026-12-01T00:00:00.000Z',
  };
}

function data(
  links: AccountDiscordLinks['links'],
  computers: AccountDiscordLinks['computers'],
): AccountDiscordLinks {
  return {
    available: true,
    unavailableReason: null,
    installUrl: INSTALL_URL,
    links,
    computers,
  };
}

interface Harness {
  readonly reads: string[];
  readonly writes: { readonly operation: string; readonly input: unknown }[];
  readonly openExternal: jest.Mock;
  readonly host: SettingsUiHost;
}

function harness(initial: AccountDiscordLinks): Harness {
  const reads: string[] = [];
  const writes: { operation: string; input: unknown }[] = [];
  const current = initial;
  const client = {
    read: (operation: string): Promise<unknown> => {
      reads.push(operation);
      return operation === 'account.discord.link.read'
        ? Promise.resolve(current)
        : Promise.reject(new Error(`unexpected read ${operation}`));
    },
    write: (operation: string, input: unknown): Promise<unknown> => {
      writes.push({ operation, input });
      if (operation === 'account.discord.link.start')
        return Promise.resolve({ ok: true, authorizeUrl: AUTHORIZE_URL });
      return Promise.resolve({ ok: true });
    },
  };
  const openExternal = jest.fn();
  const navigation = { openExternal };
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
  return { reads, writes, openExternal, host };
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
});

async function flush(): Promise<void> {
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

async function click(testId: string): Promise<void> {
  await act(async () => {
    byTestId(testId)?.click();
    await Promise.resolve();
  });
  await flush();
}

function desktopWrap(
  host: SettingsUiHost,
  thisComputer: MessagingThisComputerState,
): (children: ReactNode) => JSX.Element {
  return (children) => (
    <SettingsHostProvider host={host}>
      <MessagingAppsSlotsProvider
        slots={{ useThisComputer: () => thisComputer }}
      >
        {children}
      </MessagingAppsSlotsProvider>
    </SettingsHostProvider>
  );
}

function byTestId(testId: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${testId}"]`);
}

function thisComputer(
  discordListening: boolean | null,
  setListening = jest.fn((): Promise<void> => Promise.resolve()),
): MessagingThisComputerState & { setListening: jest.Mock } {
  return {
    deviceId: THIS_DEVICE,
    listening: (channel: MessagingChannelId) =>
      channel === 'discord' ? discordListening : null,
    setListening,
  };
}

const DISCORD: readonly MessagingChannelId[] = ['discord'];

describe('Discord row', () => {
  it('is hidden, and nothing is read, while Discord is not offered', async () => {
    const { host, reads } = harness(data([], [THIS_COMPUTER]));
    await render(
      <MessagingAppsSettings userId="user-1" channels={[]} />,
      desktopWrap(host, thisComputer(false)),
    );
    expect(byTestId('discord-link-ready-row')).toBeNull();
    expect(document.body.textContent).not.toContain('Discord');
    expect(reads).toEqual([]);
  });

  it('is hidden when Discord is unavailable and nothing is linked', async () => {
    const { host } = harness({
      ...data([], []),
      available: false,
      unavailableReason: 'not_configured',
      installUrl: null,
    });
    await render(
      <MessagingAppsSettings userId="user-1" channels={DISCORD} />,
      desktopWrap(host, thisComputer(false)),
    );
    expect(document.body.textContent).not.toContain('Discord');
  });

  it('offers Connect, which signs in with Discord for the picked computer', async () => {
    const setListening = jest.fn((): Promise<void> => Promise.resolve());
    const { host, writes, openExternal } = harness(
      data([], [STUDIO, THIS_COMPUTER]),
    );
    await render(
      <MessagingAppsSettings userId="user-1" channels={DISCORD} />,
      desktopWrap(host, thisComputer(false, setListening)),
    );
    expect(byTestId('discord-link-ready-row')?.textContent).toContain(
      'Mention the bot or use /ask in a server or DM',
    );
    await click('discord-link-connect');
    const dialog = byTestId('discord-link-connect-dialog');
    expect(dialog?.textContent).toContain('Connect Discord');
    expect(dialog?.textContent).toContain(
      'To use it in a server, the bot has to be in that server.',
    );
    await click('discord-link-add-to-discord');
    expect(openExternal).toHaveBeenLastCalledWith(INSTALL_URL);
    expect(byTestId('discord-link-connect-confirm')?.textContent).toBe(
      'Log in with Discord',
    );
    await click('discord-link-connect-confirm');
    // This computer comes first in the picker and is the one started.
    expect(writes).toEqual([
      {
        operation: 'account.discord.link.start',
        input: { remoteId: 'remote-this' },
      },
    ]);
    expect(openExternal).toHaveBeenLastCalledWith(AUTHORIZE_URL);
    // Connecting this computer turns listening on for Discord alone.
    expect(setListening).toHaveBeenCalledWith('discord', true);
    expect(byTestId('discord-link-continue-in-browser')?.textContent).toContain(
      'Finish logging in with Discord in your browser.',
    );
  });
});

describe('linked Discord account', () => {
  function menuLabels(): string[] {
    return Array.from(
      document.querySelectorAll(
        '[data-testid="discord-link-menu"] [role="menuitem"]',
      ),
    ).map((item) => item.textContent?.trim() ?? '');
  }

  it('shows where messages start work, with Pause, Change computer and Disconnect', async () => {
    const { host, writes } = harness(
      data([discordLink('active', STUDIO)], [THIS_COMPUTER, STUDIO]),
    );
    await render(
      <MessagingAppsSettings userId="user-1" channels={DISCORD} />,
      desktopWrap(host, thisComputer(true)),
    );
    const row = byTestId('discord-link-row');
    expect(row?.textContent).toContain('aquirk · Discord');
    expect(row?.textContent).toContain('Starts work on Studio Mac');
    expect(byTestId('discord-link-ready-row')).toBeNull();
    await click('discord-link-more');
    expect(menuLabels()).toEqual(['Pause', 'Change computer', 'Disconnect']);
    await click('discord-link-pause');
    expect(writes).toEqual([
      {
        operation: 'account.discord.link.pause',
        input: { linkId: LINK, paused: true },
      },
    ]);
  });

  it('makes Resume a paused row’s one fix', async () => {
    const { host, writes } = harness(
      data([discordLink('paused')], [THIS_COMPUTER]),
    );
    await render(
      <MessagingAppsSettings userId="user-1" channels={DISCORD} />,
      desktopWrap(host, thisComputer(true)),
    );
    expect(byTestId('discord-link-row')?.textContent).toContain(
      "Paused. Messages don't start work.",
    );
    await click('discord-link-resume');
    expect(writes).toEqual([
      {
        operation: 'account.discord.link.pause',
        input: { linkId: LINK, paused: false },
      },
    ]);
  });

  it('makes Change computer the offline row’s fix, as a dialog that moves this link', async () => {
    const { host, writes } = harness(
      data(
        [discordLink('active', STUDIO_OFFLINE)],
        [THIS_COMPUTER, STUDIO_OFFLINE],
      ),
    );
    await render(
      <MessagingAppsSettings userId="user-1" channels={DISCORD} />,
      desktopWrap(host, thisComputer(true)),
    );
    expect(byTestId('discord-link-row')?.textContent).toContain(
      'Studio Mac is offline',
    );
    await click('discord-link-change-fix');
    const dialog = byTestId('discord-link-change-dialog');
    expect(dialog?.textContent).toContain(
      'Messages from aquirk on Discord will start work on the computer you choose.',
    );
    await click('discord-link-change-save');
    expect(writes).toEqual([
      {
        operation: 'account.discord.link.move',
        input: { linkId: LINK, remoteId: 'remote-this' },
      },
    ]);
  });

  it('on its own computer, offers Turn on for Discord alone', async () => {
    const setListening = jest.fn((): Promise<void> => Promise.resolve());
    const { host } = harness(data([discordLink('active')], [THIS_COMPUTER]));
    await render(
      <MessagingAppsSettings userId="user-1" channels={DISCORD} />,
      desktopWrap(host, thisComputer(false, setListening)),
    );
    expect(byTestId('discord-link-row')?.textContent).toContain(
      "This computer isn't listening for Discord messages",
    );
    await click('discord-link-turn-on');
    expect(setListening.mock.calls).toEqual([['discord', true]]);
  });

  it('asks before Disconnect, then removes this link', async () => {
    const { host, writes } = harness(
      data([discordLink('active', STUDIO)], [THIS_COMPUTER, STUDIO]),
    );
    await render(
      <MessagingAppsSettings userId="user-1" channels={DISCORD} />,
      desktopWrap(host, thisComputer(true)),
    );
    await click('discord-link-more');
    await click('discord-link-disconnect');
    const dialog = byTestId('discord-link-disconnect-dialog');
    expect(dialog?.textContent).toContain('Disconnect Discord?');
    expect(dialog?.textContent).toContain(
      'Messages from aquirk stop reaching Studio Mac',
    );
    expect(writes).toEqual([]);
    const confirm = Array.from(dialog?.querySelectorAll('button') ?? []).find(
      (button) => button.textContent === 'Disconnect',
    );
    await act(async () => {
      confirm?.click();
      await Promise.resolve();
    });
    await flush();
    expect(writes).toEqual([
      { operation: 'account.discord.link.remove', input: { linkId: LINK } },
    ]);
  });
});
