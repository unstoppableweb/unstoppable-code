/** @jest-environment jsdom */
/**
 * The shared chat panel that web Remote Control renders for a paired
 * computer's chat (`RemoteControlSharedChatPanel`): a queued row's Steer, Run now or Cancel that the host refuses shows
 * the refusal's text as the queue's notice, as a refused edit does
 * (CAN-8532). Before, the panel dropped the rejection unhandled.
 */
import { act, useEffect, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useRouter } from 'next/navigation';
import type { CanopyClient } from '@canopy/app-core';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import { useChatStoreApi } from '@canopy/app-state';
import type {
  RemoteControlProviderUsageAccount,
  RemoteControlProviderUsageProjection,
  RemoteControlQueuedMessage,
} from '@canopy/protocol/remote-control/shell';
import {
  buildSidebarAccountUsage,
  ChatPanel,
  SidebarAccountRow,
  sidebarUsageSourcesFromProjection,
} from '@canopy/ui-app';
import { ProviderQuotaPanel } from '@canopy/ui-app/provider-quotas';
import {
  useDirectProviderUsage,
  type DirectProviderUsageControls,
} from '@/components/chat/use-direct-provider-usage';
import { useSidebarAccountUsage } from '@/components/chat/use-sidebar-account-usage';

const CHAT_ID = 'chat-1';
/** Each queue command's refusal names it, so each notice is told apart. */
const refusal = (command: string): string =>
  `The queued message changed (${command}). Refresh and try again.`;

const queued = (id: string, text: string): RemoteControlQueuedMessage => ({
  id,
  text,
  origin: 'portal',
  enqueuedAtMs: 1,
  canSteer: true,
});

let container: HTMLDivElement;
let root: Root;
const commands: Array<[string, unknown]> = [];

function fakeClient(): CanopyClient {
  const client = {
    command: (name: string, args: unknown): Promise<unknown> => {
      commands.push([name, args]);
      return name.startsWith('chat.queue.')
        ? Promise.reject(new Error(refusal(name)))
        : Promise.resolve(undefined);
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

/** A running turn with two queued rows, as the host reports them. */
function Seed(): null {
  const store = useChatStoreApi();
  store.getState().hydrate(CHAT_ID, [], {
    route: {
      scope: 'worktree',
      workspaceLocalId: 'project',
      worktreeLocalId: 'worktree',
    },
    turnActive: true,
    queuedMessages: [
      queued('row-1', 'First queued'),
      queued('row-2', 'Second queued'),
    ],
    steeringCapabilities: {
      provider: 'claude',
      generation: 'g-1',
      steer: true,
      withdraw: true,
      interrupt: true,
    },
  });
  return null;
}

function Panel(): JSX.Element {
  return (
    <CanopyClientProvider client={fakeClient()}>
      <Seed />
      <ChatPanel chatId={CHAT_ID} queueActionsEnabled />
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

const settle = (): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

it("shows the host's refusal of a queued row's cancel, steer or Run now as the queue's notice (CAN-8532)", async () => {
  act(() => root.render(<Panel />));
  await settle();
  const buttons = (testId: string): HTMLElement[] =>
    Array.from(
      container.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`),
    );
  for (const [testId, command] of [
    ['queued-message-cancel', 'chat.queue.cancel'],
    ['queued-message-steer', 'chat.queue.steer'],
    ['queued-message-interrupt', 'chat.queue.force'],
  ] as const) {
    expect(buttons(testId).length).toBeGreaterThan(0);
    act(() => buttons(testId)[0]?.click());
    await settle();
    expect(commands).toContainEqual([
      command,
      {
        projectId: 'project',
        worktreeId: 'worktree',
        chatId: CHAT_ID,
        entryId: 'row-1',
      },
    ]);
    expect(container.textContent).toContain(refusal(command));
  }
});

// The same web Remote Control panel's Usage tab (CAN-9909): a manual Refresh
// that fails after a host cutover is not ignored just because a load that
// began before the cutover applied the retired account meanwhile. It drops
// in-flight loads and reads `providerUsage.get` again, and that read's
// failure clears the retired projection, since usage gets no host push.
it('re-verifies usage when a Refresh fails after a pre-cutover load applied, and clears it when that read fails (CAN-9909)', async () => {
  const usage = (
    updatedAt: string,
    label: string,
  ): RemoteControlProviderUsageProjection => ({
    updatedAt,
    providers: [
      {
        provider: 'codex',
        windows: [],
        accounts: [{ label }],
      } as unknown as RemoteControlProviderUsageProjection['providers'][number],
    ],
  });
  const reads: Array<{
    resolve: (projection: RemoteControlProviderUsageProjection) => void;
    reject: (error: unknown) => void;
  }> = [];
  const child = {
    query: (name: string): Promise<unknown> => {
      expect(name).toBe('providerUsage.get');
      const read =
        Promise.withResolvers<RemoteControlProviderUsageProjection>();
      reads.push(read);
      return read.promise;
    },
  } as unknown as CanopyClient;
  type Usage = DirectProviderUsageControls & {
    readonly projection: RemoteControlProviderUsageProjection | undefined;
  };
  const latest: { current: Usage | null } = { current: null };
  function Probe({ sinkRef }: { readonly sinkRef: typeof latest }): null {
    const value = useDirectProviderUsage({ child, open: true, epoch: 1 });
    useEffect(() => {
      sinkRef.current = value;
    });
    return null;
  }
  const controls = (): Usage => {
    if (!latest.current) throw new Error('hook not rendered');
    return latest.current;
  };
  act(() => root.render(<Probe sinkRef={latest} />));
  await settle();
  expect(reads).toHaveLength(1);
  reads[0]?.resolve(usage('2026-12-18T10:00:00.000Z', 'retired@example.com'));
  await settle();
  expect(controls().projection?.updatedAt).toBe('2026-12-18T10:00:00.000Z');

  // Refresh starts; a load that began before the cutover is in flight.
  const refreshStartedAt = controls().beginRefresh();
  act(() => controls().load());
  await settle();
  expect(reads).toHaveLength(2);
  reads[1]?.resolve(usage('2026-12-18T10:01:00.000Z', 'retired@example.com'));
  await settle();
  expect(controls().projection?.updatedAt).toBe('2026-12-18T10:01:00.000Z');

  // A sibling refresh fails after the cutover: usage is read again.
  act(() =>
    controls().handleRefreshFailure(
      new Error('The account changed.'),
      refreshStartedAt,
    ),
  );
  await settle();
  expect(reads).toHaveLength(3);
  reads[2]?.reject(new Error('Usage is not available for this account.'));
  await settle();
  expect(controls().projection).toBeUndefined();
});

// The Usage tab once a failed read cleared its usage (CAN-9909): Refresh stays,
// so the open panel reads again after the host recovers instead of staying
// unavailable until it is closed and reopened.
it('keeps Refresh on the Usage tab after failed reads cleared the usage, and Refresh reads again (CAN-9909)', async () => {
  const load = jest.fn();
  const capabilities = { providerQuotas: true };
  const base = {
    capabilities,
    capabilitiesFor: (): typeof capabilities => capabilities,
    query: (): Promise<unknown> => Promise.resolve(undefined),
    command: (): Promise<unknown> => Promise.resolve(undefined),
    subscribe: (): (() => void) => () => undefined,
  };
  const client = new Proxy(base, {
    get: (target, key) =>
      key in target
        ? target[key as keyof typeof target]
        : (): Promise<undefined> => Promise.resolve(undefined),
  }) as unknown as CanopyClient;
  act(() =>
    root.render(
      <CanopyClientProvider client={client}>
        <ProviderQuotaPanel
          workspaceLocalId="project"
          isVisible
          projection={undefined}
          onVisible={load}
        />
      </CanopyClientProvider>,
    ),
  );
  await settle();
  expect(load).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain(
    'Usage is not available from this desktop yet.',
  );
  const refresh = container.querySelector<HTMLElement>(
    '[data-testid="usage-refresh"]',
  );
  expect(refresh).not.toBeNull();
  act(() => refresh?.click());
  await settle();
  expect(load).toHaveBeenCalledTimes(2);
});

// The web sidebar's account row (CAN-10864): the paired computer's usage, the
// projection the Usage tab shows, becomes the row's usage line through the
// builder desktop shares.
const sidebarUsage: RemoteControlProviderUsageProjection = {
  updatedAt: '2026-12-22T09:00:00.000Z',
  providers: [
    {
      provider: 'claude',
      authState: 'authenticated',
      accountEmail: 'person@example.com',
      planLabel: 'Claude Max 20x',
      lastUpdatedAt: '2026-12-22T08:59:00.000Z',
      windows: [
        { id: 'five_hour-primary', label: '5-hour limit', usedPercent: 30 },
        {
          id: 'seven_day-secondary',
          label: 'Weekly limit',
          usedPercent: 70,
          resetsAt: '2026-12-24T00:00:00.000Z',
        },
        // Overage funding, not a plan limit: never the row's share.
        { id: 'extra_usage-primary', label: 'Extra usage', usedPercent: 95 },
      ],
    },
    {
      provider: 'codex',
      authState: 'authenticated',
      accountEmail: 'person@example.com',
      error: { kind: 'auth', message: 'Log in again.' },
      windows: [],
    },
    {
      provider: 'copilot',
      authState: 'authenticated',
      accountLabel: 'octocat',
      error: { kind: 'service', message: 'GitHub did not answer.' },
      windows: [],
    },
  ],
};

// An account proxy pool account (CAN-10871), as the projection carries it.
const poolAccount = (
  id: string,
  status: RemoteControlProviderUsageAccount['status'],
  usedPercent?: number,
  extra: Partial<RemoteControlProviderUsageAccount> = {},
): RemoteControlProviderUsageAccount => ({
  id,
  label: `${id}@example.com`,
  planLabel: 'Claude Max 20x',
  status,
  windows:
    usedPercent === undefined
      ? []
      : [{ id: 'five_hour-primary', label: '5-hour limit', usedPercent }],
  ...extra,
});
const poolEntry = (
  accounts: RemoteControlProviderUsageAccount[],
): RemoteControlProviderUsageProjection['providers'][number] => ({
  provider: 'claude',
  authState: 'authenticated',
  windows: [],
  accounts,
});

it("derives the web sidebar's usage line from the paired computer's usage as desktop does (CAN-10864)", () => {
  const derive = (
    providers: RemoteControlProviderUsageProjection['providers'],
  ): ReturnType<typeof buildSidebarAccountUsage> =>
    buildSidebarAccountUsage(
      sidebarUsageSourcesFromProjection({
        updatedAt: '2026-12-22T09:00:00.000Z',
        providers,
      }),
    );
  const { accounts, updatedAt } = derive(sidebarUsage.providers);
  expect(updatedAt).toBe('2026-12-22T08:59:00.000Z');
  expect(accounts).toEqual([
    {
      key: 'claude',
      provider: 'claude',
      name: 'Claude',
      plan: 'Max 20x',
      accountLabel: 'person@example.com',
      status: 'connected',
      limits: [
        { key: 'five_hour-primary', title: '5-hour limit', usedPercent: 30 },
        {
          key: 'seven_day-secondary',
          title: 'Weekly limit',
          usedPercent: 70,
          resetsAt: '2026-12-24T00:00:00.000Z',
        },
      ],
      issue: null,
    },
    {
      key: 'codex',
      provider: 'codex',
      name: 'Codex',
      plan: null,
      accountLabel: 'person@example.com',
      status: 'needs-reconnect',
      limits: [],
      issue: null,
    },
    {
      key: 'copilot',
      provider: 'copilot',
      name: 'GitHub Copilot',
      plan: null,
      accountLabel: 'octocat',
      status: 'connected',
      limits: [],
      issue: 'unavailable',
    },
  ]);

  // The account proxy shows its logo only; a provider with no sign-in, or an
  // error with no account behind it, is not listed.
  expect(
    derive([
      {
        provider: 'claude',
        authState: 'authenticated',
        windows: [],
        accounts: [],
      },
      { provider: 'codex', authState: 'unauthenticated', windows: [] },
      { provider: 'copilot', authState: 'error', windows: [] },
    ]).accounts,
  ).toEqual([
    {
      key: 'claude',
      provider: 'claude',
      name: 'Claude',
      plan: 'Proxy',
      status: 'connected',
      limits: [],
      note: 'Runs through the account proxy',
    },
  ]);
  expect(derive([])).toEqual({ accounts: [], updatedAt: null });

  // A proxy pool is one account whose share is the average of each
  // account's highest limit, an account that can't take work counting 100
  // (CAN-10871).
  const pool = (
    accounts: RemoteControlProviderUsageAccount[],
  ): { percent: number | null | undefined; ready: number | undefined } => {
    const derivedPool = derive([poolEntry(accounts)]).accounts[0]?.pool;
    return { percent: derivedPool?.usedPercent, ready: derivedPool?.ready };
  };
  const cooling = (id: string): RemoteControlProviderUsageAccount =>
    poolAccount(id, 'cooling', 100);
  expect(
    pool([
      cooling('a'),
      cooling('b'),
      poolAccount('c', 'active', 0),
      poolAccount('d', 'active', 8),
    ]),
  ).toEqual({ percent: 52, ready: 2 });
  expect(
    pool([
      cooling('a'),
      poolAccount('b', 'active', 50),
      poolAccount('c', 'active', 2),
      // Claude's Extra usage is not a plan limit.
      poolAccount('d', 'active', 0, {
        windows: [
          { id: 'five_hour-primary', label: '5-hour limit', usedPercent: 0 },
          { id: 'extra_usage-primary', label: 'Extra usage', usedPercent: 99 },
        ],
      }),
    ]),
  ).toEqual({ percent: 38, ready: 3 });
  expect(
    pool([cooling('a'), cooling('b'), cooling('c'), cooling('d')]),
  ).toEqual({ percent: 100, ready: 0 });
  expect(
    pool([
      cooling('a'),
      cooling('b'),
      cooling('c'),
      poolAccount('d', 'active', 30),
    ]),
  ).toEqual({ percent: 83, ready: 1 });
  // Whatever its usage, an account that can't take work counts 100.
  for (const blocked of [
    poolAccount('x', 'cooling', 10),
    poolAccount('x', 'error', 10),
    poolAccount('x', 'disabled', 10),
    poolAccount('x', 'pending', 10),
    poolAccount('x', 'error', 10, { signInRequired: true }),
    poolAccount('x', 'active', 10, { signInRequired: true }),
    poolAccount('x', 'refreshing'),
  ]) {
    expect(pool([poolAccount('a', 'active', 0), blocked])).toEqual({
      percent: 50,
      ready: 1,
    });
  }
  // A refreshing account with known usage can take work.
  expect(
    pool([poolAccount('a', 'active', 0), poolAccount('b', 'refreshing', 20)]),
  ).toEqual({ percent: 10, ready: 2 });
  // An active account with no usage yet is unknown, not 0%: left out of the
  // average, still able to take work. No value at all: logo only.
  expect(
    pool([poolAccount('a', 'active'), poolAccount('b', 'active', 40)]),
  ).toEqual({ percent: 40, ready: 2 });
  expect(
    pool([poolAccount('a', 'active'), poolAccount('b', 'active')]),
  ).toEqual({ percent: null, ready: 2 });
  // The card's lines, and "Updated" from the shares averaged only.
  const derived = derive([
    poolEntry([
      poolAccount('a', 'active', 20, {
        lastUpdatedAt: '2026-12-22T08:50:00.000Z',
      }),
      poolAccount('b', 'cooling', 100, {
        availableAt: '2026-12-22T11:00:00.000Z',
        lastUpdatedAt: '2026-12-22T08:00:00.000Z',
      }),
      poolAccount('c', 'active', undefined, {
        label: ' ',
        planLabel: undefined,
        lastUpdatedAt: '2026-12-22T07:00:00.000Z',
      }),
    ]),
  ]);
  expect(derived.updatedAt).toBe('2026-12-22T08:50:00.000Z');
  expect(derived.accounts).toEqual([
    {
      key: 'claude',
      provider: 'claude',
      name: 'Claude',
      plan: 'Proxy',
      status: 'connected',
      limits: [],
      pool: {
        usedPercent: 60,
        ready: 2,
        routing: null,
        accounts: [
          {
            key: 'a',
            label: 'a@example.com',
            plan: 'Max 20x',
            usedPercent: 20,
            blocked: null,
            availableAt: null,
          },
          {
            key: 'b',
            label: 'b@example.com',
            plan: 'Max 20x',
            usedPercent: 100,
            blocked: 'cooling',
            availableAt: '2026-12-22T11:00:00.000Z',
          },
          {
            key: 'c',
            label: null,
            plan: null,
            usedPercent: null,
            blocked: null,
            availableAt: null,
          },
        ],
      },
    },
  ]);
});

it("shows the paired computer's usage on the web account row, with Manage and Refresh and no Log in, and no row without it (CAN-10864)", async () => {
  const commands: Array<[string, unknown]> = [];
  const capabilities = { providerQuotas: true };
  const client = {
    capabilities,
    command: (name: string, args: unknown): Promise<unknown> => {
      commands.push([name, args]);
      return Promise.resolve(sidebarUsage);
    },
  } as unknown as CanopyClient;
  const controls = {
    hostOutdated: false,
    load: jest.fn(),
    apply: jest.fn(),
    beginRefresh: (): number => 1,
    handleRefreshFailure: jest.fn(),
  };
  // The reads a host asks for (desktop wires them to the account proxy).
  const reads = { onOpen: jest.fn(), onPoolUsageMissing: jest.fn() };
  function Row({
    projection,
    commandsDisabled = false,
  }: {
    readonly projection: RemoteControlProviderUsageProjection | undefined;
    readonly commandsDisabled?: boolean;
  }): JSX.Element {
    const usage = useSidebarAccountUsage({
      projection,
      client,
      controls,
      commandsDisabled,
    });
    return (
      <SidebarAccountRow
        identity={{ name: 'Person', signedIn: true }}
        usage={usage === null ? null : { ...usage, ...reads }}
        menu={() => null}
      />
    );
  }
  const query = (testId: string): HTMLElement | null =>
    document.body.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  const openCard = async (): Promise<void> => {
    const surface = query('sidebar-account-list-item');
    act(() => {
      surface?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
  };

  act(() => root.render(<Row projection={sidebarUsage} />));
  await settle();
  // The line: the highest plan limit, and the red mark for the sign-in.
  expect(query('sidebar-account-usage-chip-claude')?.textContent).toBe('70%');
  expect(
    query('sidebar-account-usage-chip-codex')?.getAttribute('data-usage-state'),
  ).toBe('needs-reconnect');
  expect(
    query('sidebar-account-usage-chip-copilot')?.getAttribute(
      'data-usage-state',
    ),
  ).toBe('unavailable');

  await openCard();
  expect(query('sidebar-account-usage-card')).not.toBeNull();
  expect(reads.onOpen).toHaveBeenCalledTimes(1);
  // Web can't sign the computer's accounts in: no Log in.
  expect(query('sidebar-account-usage-reconnect-codex')).toBeNull();
  expect(
    query('sidebar-account-usage-alert-line-codex')?.textContent,
  ).toContain('Log in');
  act(() => query('sidebar-account-usage-refresh')?.click());
  await settle();
  expect(commands).toEqual([
    ['providerUsage.refresh', { provider: 'claude' }],
    ['providerUsage.refresh', { provider: 'codex' }],
    ['providerUsage.refresh', { provider: 'copilot' }],
  ]);
  expect(controls.apply).toHaveBeenCalledTimes(3);
  expect(controls.handleRefreshFailure).not.toHaveBeenCalled();
  act(() => query('sidebar-account-usage-manage')?.click());
  expect(useRouter().push).toHaveBeenCalledWith('/account');

  // A computer that takes no commands offers no Refresh.
  act(() => root.render(<Row projection={sidebarUsage} commandsDisabled />));
  await openCard();
  expect(query('sidebar-account-usage-card')).not.toBeNull();
  expect(query('sidebar-account-usage-refresh')).toBeNull();
  expect(query('sidebar-account-usage-retry-copilot')).toBeNull();

  // An account proxy pool (CAN-10871): one plain chip with the pool's used
  // share, and the card's pool block with one line per account.
  const queryAll = (testId: string): string[] =>
    Array.from(
      document.body.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`),
      (element) => element.textContent ?? '',
    );
  const backAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  const poolUsage = (
    accounts: RemoteControlProviderUsageAccount[],
  ): RemoteControlProviderUsageProjection => ({
    updatedAt: sidebarUsage.updatedAt,
    providers: [poolEntry(accounts)],
  });
  act(() =>
    root.render(
      <Row
        projection={poolUsage([
          poolAccount('a', 'cooling', 100, { availableAt: backAt }),
          poolAccount('b', 'error', 10, { signInRequired: true }),
          poolAccount('c', 'active', 30),
          poolAccount('d', 'active', 50),
        ])}
      />,
    ),
  );
  await openCard();
  expect(query('sidebar-account-usage-chip-claude')?.textContent).toBe('70%');
  expect(
    query('sidebar-account-usage-chip-claude')?.getAttribute(
      'data-usage-state',
    ),
  ).toBe('warning');
  // The tag names the proxy; the status line below carries the count.
  expect(query('sidebar-account-usage-account-claude')?.textContent).toContain(
    'ClaudeProxy',
  );
  expect(query('sidebar-account-usage-pool-claude')?.textContent).toContain(
    'Pool used',
  );
  // A time on another day (near midnight) adds its weekday before it.
  const status = query('sidebar-account-usage-pool-status-claude')?.textContent;
  expect(status).toMatch(/^2 of 4 can take work · next free /);
  expect(status).toContain(
    new Date(backAt).toLocaleTimeString(undefined, {
      hour: 'numeric',
      minute: '2-digit',
    }),
  );
  expect(queryAll('sidebar-account-usage-pool-account-claude')).toHaveLength(4);
  const values = queryAll('sidebar-account-usage-pool-account-value-claude');
  expect(values[0]).toMatch(/^Back /);
  expect(values.slice(1)).toEqual(['Log in', '30%', '50%']);
  // Every account that can take work has a share: no read is asked for.
  expect(reads.onPoolUsageMissing).not.toHaveBeenCalled();
  // The value is never clipped ("Back Tue 1:40 PM"); its title repeats it.
  for (const value of document.body.querySelectorAll<HTMLElement>(
    '[data-testid="sidebar-account-usage-pool-account-value-claude"]',
  )) {
    expect(value.classList.contains('truncate')).toBe(false);
    expect(value.classList.contains('whitespace-nowrap')).toBe(true);
    expect(value.getAttribute('title')).toBe(value.textContent);
  }

  // No account can take work: the chip is red, the status line says so.
  act(() =>
    root.render(
      <Row
        projection={poolUsage([
          poolAccount('a', 'cooling', 100),
          poolAccount('b', 'disabled'),
          // Its time has passed: no "Back", and not the next free.
          poolAccount('c', 'cooling', 100, {
            availableAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
          }),
        ])}
      />,
    ),
  );
  await openCard();
  expect(query('sidebar-account-usage-chip-claude')?.textContent).toBe('100%');
  expect(
    query('sidebar-account-usage-chip-claude')?.getAttribute(
      'data-usage-state',
    ),
  ).toBe('danger');
  expect(query('sidebar-account-usage-pool-status-claude')?.textContent).toBe(
    'No account can take work',
  );
  expect(queryAll('sidebar-account-usage-pool-account-value-claude')).toEqual([
    'Limit reached',
    'Turned off',
    'Limit reached',
  ]);
  // Account emails stay out of the bars' accessible names (session replay).
  expect(
    Array.from(
      document.body.querySelectorAll<HTMLElement>(
        '[data-testid="sidebar-account-usage-card"] [role="progressbar"]',
      ),
      (bar) => bar.getAttribute('aria-label') ?? '',
    ).some((name) => name.includes('@')),
  ).toBe(false);

  // Accounts that can take work with no share yet (just signed in) ask for
  // a read once, again only when that set changes, and the card asks on
  // each opening.
  const signedIn = [poolAccount('e', 'active'), poolAccount('f', 'active', 20)];
  act(() => root.render(<Row projection={poolUsage(signedIn)} />));
  expect(reads.onPoolUsageMissing).toHaveBeenCalledTimes(1);
  act(() => root.render(<Row projection={poolUsage([...signedIn])} />));
  expect(reads.onPoolUsageMissing).toHaveBeenCalledTimes(1);
  act(() =>
    root.render(
      <Row projection={poolUsage([...signedIn, poolAccount('g', 'active')])} />,
    ),
  );
  expect(reads.onPoolUsageMissing).toHaveBeenCalledTimes(2);
  act(() =>
    root.render(
      <Row
        projection={poolUsage([
          poolAccount('e', 'active', 5),
          poolAccount('f', 'active', 20),
          poolAccount('g', 'active', 0),
        ])}
      />,
    ),
  );
  expect(reads.onPoolUsageMissing).toHaveBeenCalledTimes(2);
  const opened = reads.onOpen.mock.calls.length;
  act(() => {
    query('sidebar-account-list-item')?.dispatchEvent(
      new MouseEvent('mouseout', {
        bubbles: true,
        relatedTarget: document.body,
      }),
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  expect(query('sidebar-account-usage-card')).toBeNull();
  await openCard();
  expect(reads.onOpen).toHaveBeenCalledTimes(opened + 1);

  // No computer's usage, or no account to list: no line.
  for (const projection of [
    undefined,
    { updatedAt: sidebarUsage.updatedAt, providers: [] },
  ]) {
    act(() => root.render(<Row projection={projection} />));
    await settle();
    expect(query('sidebar-account-usage-row')).toBeNull();
  }
});
