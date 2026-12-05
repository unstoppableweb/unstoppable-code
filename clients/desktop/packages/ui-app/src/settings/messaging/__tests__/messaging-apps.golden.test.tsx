/** @jest-environment jsdom */
/**
 * Settings → Connections → Messaging apps (CAN-9004), the one section desktop
 * and web share for the apps people message their computer from, as the
 * design review approved it (CAN-9002 Decisions, 2026-12-03).
 *
 * Pins what a person can do from it: rows sit in two lists, Connected then
 * Not connected, and a list with no rows isn't drawn; a channel that isn't
 * offered, or is unavailable with nothing linked, has no row at all; a
 * linked row says one line of state with at most one fix, and its More menu
 * holds Pause or Resume, Change computer and Disconnect, which run the
 * person's own link; Connect and Change computer open dialogs, never an
 * inline form; on the computer a link runs on, Turn on is the only
 * listening control and turns on that channel alone; and web with no
 * computer says how to get one. A break hides a way to stop Slack, shows a
 * channel that isn't offered, or turns listening on for the wrong channel.
 */
import { act, type JSX, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountSlackLinks } from '@canopy/protocol/settings/account-slack-link';
import type { MessagingChannelId } from '@canopy/protocol/messaging-channels';
import { SettingsHostProvider, type SettingsUiHost } from '../../host';
import { SlackLinkHostProvider } from '../../slack/slack-settings-host';
import {
  MessagingAppsSlotsProvider,
  type MessagingThisComputerState,
} from '../messaging-apps-host';
import { MessagingAppsSettings } from '../MessagingAppsSettings';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const THIS_DEVICE = 'device-this';
const LINK_ACTIVE = '11111111-1111-4111-8111-111111111111';
const LINK_PAUSED = '22222222-2222-4222-8222-222222222222';

function computer(
  remoteId: string,
  name: string,
  online = true,
  deviceId: string | null = null,
): AccountSlackLinks['computers'][number] {
  return { remoteId, name, online, deviceId };
}

const THIS_COMPUTER = computer('remote-this', 'MacBook Pro', true, THIS_DEVICE);
const STUDIO = computer('remote-studio', 'Studio Mac');

function slackLink(
  linkId: string,
  workspaceName: string,
  status: 'active' | 'paused',
  linkedComputer = THIS_COMPUTER,
): AccountSlackLinks['links'][number] {
  return {
    linkId,
    workspaceName,
    workspaceId: `T-${workspaceName}`,
    computer: linkedComputer,
    status,
    attentionReason: null,
    linkedAt: '2026-12-01T00:00:00.000Z',
  };
}

interface Harness {
  readonly writes: { readonly operation: string; readonly input: unknown }[];
  readonly host: SettingsUiHost;
}

function harness(
  data: AccountSlackLinks,
  moveAnswer: unknown = { ok: true },
): Harness {
  const writes: { operation: string; input: unknown }[] = [];
  let current = data;
  const client = {
    read: (operation: string): Promise<AccountSlackLinks> =>
      operation === 'account.slack.link.read'
        ? Promise.resolve(current)
        : Promise.reject(new Error(`unexpected read ${operation}`)),
    write: (operation: string, input: unknown): Promise<unknown> => {
      writes.push({ operation, input });
      if (operation === 'account.slack.link.move')
        return Promise.resolve(moveAnswer);
      if (operation === 'account.slack.link.pause') {
        const { linkId, paused } = input as { linkId: string; paused: boolean };
        current = {
          ...current,
          links: current.links.map((link) =>
            link.linkId === linkId
              ? { ...link, status: paused ? 'paused' : 'active' }
              : link,
          ),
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
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

async function render(
  element: JSX.Element,
  wrap: (children: ReactNode) => JSX.Element,
): Promise<void> {
  await act(async () => {
    root.render(wrap(element));
    await Promise.resolve();
  });
  // The links read resolves after mount.
  await act(async () => {
    await Promise.resolve();
  });
}

function desktopWrap(
  host: SettingsUiHost,
  thisComputer: MessagingThisComputerState,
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

function webWrap(host: SettingsUiHost): (children: ReactNode) => JSX.Element {
  return (children) => (
    <SettingsHostProvider host={host}>
      <SlackLinkHostProvider
        ports={{
          kind: 'inline',
          startLink: () => Promise.resolve({ ok: false, reason: 'failed' }),
          followAuthorizeUrl: () => undefined,
          takeConnectIntent: () => null,
        }}
      >
        {children}
      </SlackLinkHostProvider>
    </SettingsHostProvider>
  );
}

function byTestId(testId: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${testId}"]`);
}

function headings(): string[] {
  return Array.from(
    document.querySelectorAll(
      '[data-testid^="messaging-apps-"] h2, [data-testid^="messaging-apps-"] h3',
    ),
  ).map((heading) => heading.textContent ?? '');
}

function listening(
  value: boolean | null,
  setListening = jest.fn((): Promise<void> => Promise.resolve()),
): MessagingThisComputerState & { setListening: jest.Mock } {
  return {
    deviceId: THIS_DEVICE,
    listening: (channel: MessagingChannelId) =>
      channel === 'slack' ? value : null,
    setListening,
  };
}

const SLACK: readonly MessagingChannelId[] = ['slack'];

describe('lists', () => {
  it('with nothing connected, shows one list named for the section', async () => {
    const { host } = harness({
      available: true,
      unavailableReason: null,
      links: [],
      computers: [THIS_COMPUTER],
    });
    await render(
      <MessagingAppsSettings userId="user-1" channels={SLACK} />,
      desktopWrap(host, listening(false)),
    );
    expect(byTestId('messaging-apps-connected')).toBeNull();
    expect(byTestId('messaging-apps-not-connected')).not.toBeNull();
    expect(headings()).toEqual(['Messaging apps']);
    expect(byTestId('slack-link-ready-row')?.textContent).toContain(
      'Mention @unstoppable to start work on this computer',
    );
    expect(byTestId('slack-link-connect')).not.toBeNull();
  });

  it('puts linked workspaces under Connected and Connect under Not connected', async () => {
    const { host } = harness({
      available: true,
      unavailableReason: null,
      links: [
        slackLink(LINK_ACTIVE, 'Acme', 'active'),
        slackLink(LINK_PAUSED, 'Beta', 'paused', STUDIO),
      ],
      computers: [THIS_COMPUTER, STUDIO],
    });
    await render(
      <MessagingAppsSettings userId="user-1" channels={SLACK} />,
      desktopWrap(host, listening(true)),
    );
    expect(headings()).toEqual([
      'Messaging apps · Connected',
      'Messaging apps · Not connected',
    ]);
    const connected = byTestId('messaging-apps-connected');
    const rows = connected?.querySelectorAll('[data-testid="slack-link-row"]');
    expect(rows?.length).toBe(2);
    expect(rows?.[0]?.textContent).toContain('Acme · Slack');
    expect(rows?.[0]?.textContent).toContain('Starts work on this computer');
    expect(rows?.[1]?.textContent).toContain('Beta · Slack');
    expect(rows?.[1]?.textContent).toContain(
      "Paused. Messages don't start work.",
    );
    expect(byTestId('messaging-apps-not-connected')?.textContent).toContain(
      'Another Slack workspace',
    );
  });

  it('draws nothing for a channel that is not offered', async () => {
    const { host } = harness({
      available: true,
      unavailableReason: null,
      links: [],
      computers: [THIS_COMPUTER],
    });
    await render(
      <MessagingAppsSettings userId="user-1" channels={[]} />,
      desktopWrap(host, listening(false)),
    );
    expect(byTestId('messaging-apps')).toBeNull();
    expect(byTestId('slack-link-ready-row')).toBeNull();
  });

  it('hides Slack when it is unavailable and nothing is linked', async () => {
    const { host } = harness({
      available: false,
      unavailableReason: 'entitlement_denied',
      links: [],
      computers: [],
    });
    await render(
      <MessagingAppsSettings userId="user-1" channels={SLACK} />,
      desktopWrap(host, listening(false)),
    );
    expect(byTestId('messaging-apps')).toBeNull();
    expect(document.body.textContent).not.toContain('Slack');
  });

  it('on web with no computer, says how to get one instead of Connect', async () => {
    const { host } = harness({
      available: true,
      unavailableReason: null,
      links: [],
      computers: [],
    });
    await render(
      <MessagingAppsSettings userId="user-1" channels={SLACK} />,
      webWrap(host),
    );
    expect(byTestId('messaging-apps-no-computer')?.textContent).toContain(
      'No computer set up for agents yet',
    );
    expect(byTestId('slack-link-connect')).toBeNull();
  });
});

describe('row actions', () => {
  function menuLabels(): string[] {
    return Array.from(
      document.querySelectorAll(
        '[data-testid="slack-link-menu"] [role="menuitem"]',
      ),
    ).map((item) => item.textContent?.trim() ?? '');
  }

  it('offers Pause, Change computer and Disconnect, and Pause pauses that link', async () => {
    const { host, writes } = harness({
      available: true,
      unavailableReason: null,
      links: [slackLink(LINK_ACTIVE, 'Acme', 'active')],
      computers: [THIS_COMPUTER, STUDIO],
    });
    await render(
      <MessagingAppsSettings userId="user-1" channels={SLACK} />,
      desktopWrap(host, listening(true)),
    );
    await act(async () => {
      byTestId('slack-link-more')?.click();
      await Promise.resolve();
    });
    expect(menuLabels()).toEqual(['Pause', 'Change computer', 'Disconnect']);
    await act(async () => {
      byTestId('slack-link-pause')?.click();
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(writes).toEqual([
      {
        operation: 'account.slack.link.pause',
        input: { linkId: LINK_ACTIVE, paused: true },
      },
    ]);
  });

  it('makes Resume a paused row’s one fix and runs it', async () => {
    const { host, writes } = harness({
      available: true,
      unavailableReason: null,
      links: [slackLink(LINK_PAUSED, 'Beta', 'paused')],
      computers: [THIS_COMPUTER],
    });
    await render(
      <MessagingAppsSettings userId="user-1" channels={SLACK} />,
      desktopWrap(host, listening(true)),
    );
    await act(async () => {
      byTestId('slack-link-more')?.click();
      await Promise.resolve();
    });
    expect(menuLabels()).toEqual(['Disconnect']);
    await act(async () => {
      byTestId('slack-link-resume')?.click();
      await Promise.resolve();
    });
    expect(writes).toEqual([
      {
        operation: 'account.slack.link.pause',
        input: { linkId: LINK_PAUSED, paused: false },
      },
    ]);
  });

  it('opens Change computer and Connect as dialogs', async () => {
    const { host } = harness({
      available: true,
      unavailableReason: null,
      links: [slackLink(LINK_ACTIVE, 'Acme', 'active')],
      computers: [THIS_COMPUTER, STUDIO],
    });
    await render(
      <MessagingAppsSettings userId="user-1" channels={SLACK} />,
      desktopWrap(host, listening(true)),
    );
    await act(async () => {
      byTestId('slack-link-more')?.click();
      await Promise.resolve();
    });
    await act(async () => {
      byTestId('slack-link-change')?.click();
      await Promise.resolve();
    });
    const change = byTestId('slack-link-change-dialog');
    expect(change).not.toBeNull();
    // Never an inline form under the row.
    expect(
      byTestId('slack-link-row')?.querySelector(
        '[data-testid="slack-link-change-computer"]',
      ),
    ).toBeNull();
    await act(async () => {
      byTestId('slack-link-change-cancel')?.click();
      await Promise.resolve();
    });
    await act(async () => {
      byTestId('slack-link-connect')?.click();
      await Promise.resolve();
    });
    expect(byTestId('slack-link-connect-dialog')).not.toBeNull();
  });

  it('says in the dialog why Change computer was refused', async () => {
    const { host, writes } = harness(
      {
        available: true,
        unavailableReason: null,
        links: [slackLink(LINK_ACTIVE, 'Acme', 'active')],
        computers: [THIS_COMPUTER, STUDIO],
      },
      { ok: false, reason: 'computer_not_paired' },
    );
    await render(
      <MessagingAppsSettings userId="user-1" channels={SLACK} />,
      desktopWrap(host, listening(true)),
    );
    await act(async () => {
      byTestId('slack-link-more')?.click();
      await Promise.resolve();
    });
    await act(async () => {
      byTestId('slack-link-change')?.click();
      await Promise.resolve();
    });
    await act(async () => {
      byTestId('slack-link-change-save')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(writes.map((write) => write.operation)).toContain(
      'account.slack.link.move',
    );
    const dialog = byTestId('slack-link-change-dialog');
    expect(dialog?.textContent).toContain(
      'That computer is no longer paired for agents.',
    );
    // Said once, where the person is looking: not behind the dialog too.
    expect(byTestId('slack-link-move-refused')).toBeNull();
    await act(async () => {
      byTestId('slack-link-change-cancel')?.click();
      await Promise.resolve();
    });
    expect(byTestId('slack-link-change-dialog')).toBeNull();
    expect(byTestId('slack-link-move-refused')).toBeNull();
  });
});

describe('listening on this computer', () => {
  it('offers Turn on as the only control, and it turns on Slack alone', async () => {
    const setListening = jest.fn((): Promise<void> => Promise.resolve());
    const { host } = harness({
      available: true,
      unavailableReason: null,
      links: [slackLink(LINK_ACTIVE, 'Acme', 'active')],
      computers: [THIS_COMPUTER],
    });
    await render(
      <MessagingAppsSettings userId="user-1" channels={SLACK} />,
      desktopWrap(host, listening(false, setListening)),
    );
    expect(byTestId('slack-link-row')?.textContent).toContain(
      "This computer isn't listening for Slack messages",
    );
    // No switch anywhere: the row button is the control.
    expect(document.querySelector('[role="switch"]')).toBeNull();
    await act(async () => {
      byTestId('slack-link-turn-on')?.click();
      await Promise.resolve();
    });
    expect(setListening).toHaveBeenCalledTimes(1);
    expect(setListening).toHaveBeenCalledWith('slack', true);
  });

  it('offers no Turn on where the computer is listening or unknown', async () => {
    const { host } = harness({
      available: true,
      unavailableReason: null,
      links: [slackLink(LINK_ACTIVE, 'Acme', 'active')],
      computers: [THIS_COMPUTER],
    });
    await render(
      <MessagingAppsSettings userId="user-1" channels={SLACK} />,
      desktopWrap(host, listening(null)),
    );
    expect(byTestId('slack-link-turn-on')).toBeNull();
  });
});
