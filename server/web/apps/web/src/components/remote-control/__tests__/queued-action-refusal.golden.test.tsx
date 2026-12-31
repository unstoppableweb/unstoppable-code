/** @jest-environment jsdom */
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
import {
  QUEUED_MESSAGE_WAITING_REASON_COPY,
  QueuedMessageReason,
  queuedMessageWaitingReasonCopy,
} from '@canopy/ui-shared/components';
import { ProviderQuotaPanel } from '@canopy/ui-app/provider-quotas';
import {
  useDirectProviderUsage,
  type DirectProviderUsageControls,
} from '@/components/chat/use-direct-provider-usage';
import { useSidebarAccountUsage } from '@/components/chat/use-sidebar-account-usage';
import {
  applyRemoteControlEntity,
  emptyRemoteControlShellState,
} from '../remote-control-types';

const CHAT_ID = 'chat-1';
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

function fakeClient(refuse = refusal): CanopyClient {
  const client = {
    command: (name: string, args: unknown): Promise<unknown> => {
      commands.push([name, args]);
      return name.startsWith('chat.queue.')
        ? Promise.reject(new Error(refuse(name)))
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

const QUEUE = [
  queued('row-1', 'First queued'),
  queued('row-2', 'Second queued'),
];

function Seed({ rows }: { readonly rows: RemoteControlQueuedMessage[] }): null {
  const store = useChatStoreApi();
  store.getState().hydrate(CHAT_ID, [], {
    route: {
      scope: 'worktree',
      workspaceLocalId: 'project',
      worktreeLocalId: 'worktree',
    },
    turnActive: true,
    queuedMessages: rows,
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

function Panel({
  rows = QUEUE,
  refuse,
  creditNoticeHandled = false,
}: {
  readonly rows?: RemoteControlQueuedMessage[];
  readonly refuse?: typeof refusal;
  readonly creditNoticeHandled?: boolean;
}): JSX.Element {
  return (
    <CanopyClientProvider client={fakeClient(refuse)}>
      <Seed rows={rows} />
      <ChatPanel
        chatId={CHAT_ID}
        queueActionsEnabled
        queuedCreditNoticeHandled={creditNoticeHandled}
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

const settle = (): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

it('says why a message is held over what pays for it, and where to fix that', () => {
  const why =
    'Couldn’t send this message, because what pays for this chat changed or isn’t confirmed.';
  act(() => root.render(<QueuedMessageReason waitingReason="billing_check" />));
  expect(container.textContent).toBe(
    `${why} Check the provider shown below the message box, then edit and save the message.`,
  );
  act(() =>
    root.render(
      <QueuedMessageReason
        waitingReason="billing_check"
        heldOn={{ hostLabel: 'Office' }}
      />,
    ),
  );
  expect(container.textContent).toBe(
    `${why} Edit and save it on the computer it’s queued on.`,
  );
});

it('explains a held message after a disconnect in both the queue row and its tooltip', () => {
  const local =
    'Sent from a paired computer on a connection that has ended. Send it from here, or delete it.';
  expect(QUEUED_MESSAGE_WAITING_REASON_COPY.remote_held).toBe(local);
  act(() => root.render(<QueuedMessageReason waitingReason="remote_held" />));
  expect(container.textContent).toBe(local);

  const heldOn = { hostLabel: 'Office' };
  const remote =
    'Sent from Phone on a connection that has ended. Send it from Office, or delete it.';
  act(() =>
    root.render(
      <QueuedMessageReason
        waitingReason="remote_held"
        senderLabel="Phone"
        heldOn={heldOn}
        layout="inline"
      />,
    ),
  );
  expect(
    container.querySelector('[data-waiting-reason="remote_held"]')?.textContent,
  ).toBe(remote);
  expect(queuedMessageWaitingReasonCopy('remote_held', 'Phone', heldOn)).toBe(
    remote,
  );
});

it('gives a usage limit as the reason a message waits on a paired computer, and none for a reason it does not know (CAN-9909)', () => {
  const state = applyRemoteControlEntity(
    emptyRemoteControlShellState('active'),
    {
      entityType: 'chat_summary',
      localId: CHAT_ID,
      payload: {
        queuedMessages: [
          { ...queued('row-1', 'Limited'), waitingReason: 'usage_limit' },
          { ...queued('row-2', 'Newer'), waitingReason: 'a_newer_reason' },
        ],
      },
    },
  );
  const [limited, newer] = state.chatSummaries[0]?.queuedMessages ?? [];
  expect(newer?.text).toBe('Newer');
  expect(newer?.waitingReason).toBeUndefined();
  const waitingReason = limited?.waitingReason;
  if (!waitingReason) throw new Error('Expected a reason');
  act(() => root.render(<QueuedMessageReason waitingReason={waitingReason} />));
  expect(
    container.querySelector('[data-waiting-reason="usage_limit"]')?.textContent,
  ).toContain('usage limit');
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

it('offers Try again on a message held for credits, and says why it stays when there are none (CAN-9909)', async () => {
  const reason = 'There are no credits yet. The message is still queued.';
  const held: RemoteControlQueuedMessage = {
    ...queued('row-1', 'Held for credits'),
    turnPhase: 'idle',
    retryable: true,
    retryBlockedReason: 'insufficient_credits',
  };
  const pressed = (): typeof commands =>
    commands.filter(([name]) => name.startsWith('chat.queue.'));
  const button = (): HTMLElement | null =>
    container.querySelector<HTMLElement>(
      '[data-testid="queued-message-retry"]',
    );
  const show = async (row: RemoteControlQueuedMessage): Promise<void> => {
    act(() =>
      root.render(
        <Panel
          key={String(row.heldUntilRetry)}
          rows={[row]}
          refuse={() => reason}
          creditNoticeHandled
        />,
      ),
    );
    await settle();
  };
  await show(held);
  act(() => button()?.click());
  await settle();
  expect(pressed()).toEqual([]);

  await show({ ...held, heldUntilRetry: true });
  act(() => button()?.click());
  await settle();
  expect(pressed()).toEqual([
    [
      'chat.queue.force',
      {
        projectId: 'project',
        worktreeId: 'worktree',
        chatId: CHAT_ID,
        entryId: 'row-1',
      },
    ],
  ]);
  expect(container.textContent).toContain(reason);
  expect(container.textContent).toContain('Held for credits');
});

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

  const refreshStartedAt = controls().beginRefresh();
  act(() => controls().load());
  await settle();
  expect(reads).toHaveLength(2);
  reads[1]?.resolve(usage('2026-12-18T10:01:00.000Z', 'retired@example.com'));
  await settle();
  expect(controls().projection?.updatedAt).toBe('2026-12-18T10:01:00.000Z');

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
      updatedAt: '2026-12-22T08:59:00.000Z',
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
  ).toEqual({ percent: 82, ready: 1 });
  expect(
    pool([poolAccount('a', 'active', 0), poolAccount('x', 'cooling', 10)]),
  ).toEqual({ percent: 50, ready: 1 });
  expect(
    pool([
      poolAccount('a', 'active', 60),
      poolAccount('b', 'active', 83),
      poolAccount('c', 'error', 10, { signInRequired: true }),
    ]),
  ).toEqual({ percent: 71, ready: 2 });
  for (const leftOut of [
    poolAccount('x', 'error', 10),
    poolAccount('x', 'disabled', 10),
    poolAccount('x', 'pending', 10),
    poolAccount('x', 'error', 10, { signInRequired: true }),
    poolAccount('x', 'active', 10, { signInRequired: true }),
    poolAccount('x', 'refreshing'),
  ]) {
    expect(pool([poolAccount('a', 'active', 20), leftOut])).toEqual({
      percent: 20,
      ready: 1,
    });
    expect(pool([leftOut])).toEqual({ percent: null, ready: 0 });
  }
  expect(
    pool([poolAccount('a', 'active', 0), poolAccount('b', 'refreshing', 20)]),
  ).toEqual({ percent: 10, ready: 2 });
  expect(
    pool([poolAccount('a', 'active'), poolAccount('b', 'active', 40)]),
  ).toEqual({ percent: 40, ready: 2 });
  expect(
    pool([poolAccount('a', 'active'), poolAccount('b', 'active')]),
  ).toEqual({ percent: null, ready: 2 });
  const derived = derive([
    poolEntry([
      poolAccount('a', 'active', 20, {
        lastUpdatedAt: '2026-12-22T08:50:00.000Z',
        windows: [
          { id: 'five_hour-primary', label: '5-hour limit', usedPercent: 5 },
          {
            id: 'seven_day-secondary',
            label: 'Weekly limit',
            usedPercent: 20,
            resetsAt: '2026-12-24T00:00:00.000Z',
          },
          { id: 'extra_usage-primary', label: 'Extra usage', usedPercent: 99 },
        ],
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
      updatedAt: '2026-12-22T08:50:00.000Z',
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
            limit: {
              title: 'Weekly limit',
              resetsAt: '2026-12-24T00:00:00.000Z',
            },
            blocked: null,
            availableAt: null,
          },
          {
            key: 'b',
            label: 'b@example.com',
            plan: 'Max 20x',
            usedPercent: 100,
            limit: { title: '5-hour limit', resetsAt: null },
            blocked: 'cooling',
            availableAt: '2026-12-22T11:00:00.000Z',
          },
          {
            key: 'c',
            label: null,
            plan: null,
            usedPercent: null,
            limit: null,
            blocked: null,
            availableAt: null,
          },
        ],
      },
    },
  ]);
});

it("keeps the paired computer's usage visible through an outage and shows refreshed limits when service returns (CAN-10864)", async () => {
  let snapshot = sidebarUsage;
  let outage = false;
  const read = async (): Promise<RemoteControlProviderUsageProjection> => {
    if (outage) {
      throw Object.assign(new Error('Quota read timed out'), {
        operationFailure: {
          status: 'unavailable',
          retry: { kind: 'same_request' },
        },
      });
    }
    return snapshot;
  };
  const capabilities = { providerQuotas: true };
  const client = Object.assign(fakeClient(), {
    capabilities,
    query: read,
    command: read,
  });

  function Row({
    epoch,
    commandsDisabled = false,
    open = true,
  }: {
    readonly epoch: number;
    readonly commandsDisabled?: boolean;
    readonly open?: boolean;
  }): JSX.Element {
    const controls = useDirectProviderUsage({ child: client, open, epoch });
    const usage = useSidebarAccountUsage({
      projection: controls.projection,
      client,
      controls,
      commandsDisabled,
    });
    return (
      <SidebarAccountRow
        identity={{ name: 'Person', signedIn: true }}
        usage={usage}
        menu={() => null}
      />
    );
  }
  const query = (testId: string): HTMLElement | null =>
    document.body.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  const providerButton = (provider: string): HTMLElement | null =>
    query(`sidebar-account-usage-chip-${provider}`);
  const pressProvider = async (provider: string): Promise<void> => {
    act(() => providerButton(provider)?.click());
    await settle();
  };
  const claudeLabel = (): string | null | undefined =>
    providerButton('claude')?.getAttribute('aria-label');
  const weeklyLimit = (): string | null | undefined =>
    query('sidebar-account-usage-limit-claude-seven_day-secondary')
      ?.textContent;

  act(() => root.render(<Row epoch={1} />));
  await settle();
  expect(claudeLabel()).toContain('30% remaining');
  outage = true;
  await pressProvider('claude');
  expect(weeklyLimit()).toContain('30% left');
  expect(providerButton('claude')?.getAttribute('aria-expanded')).toBe('true');
  expect(providerButton('codex')).not.toBeNull();
  expect(providerButton('copilot')).not.toBeNull();
  expect(query('sidebar-account-usage-account-codex')).toBeNull();

  outage = false;
  await pressProvider('codex');
  expect(query('sidebar-account-usage-account-claude')).toBeNull();
  expect(query('sidebar-account-usage-reconnect-codex')).toBeNull();
  expect(
    query('sidebar-account-usage-alert-line-codex')?.textContent,
  ).toContain('Log in');

  snapshot = {
    ...sidebarUsage,
    updatedAt: '2026-12-22T09:05:00.000Z',
    providers: sidebarUsage.providers.map((entry) =>
      entry.provider === 'claude'
        ? {
            ...entry,
            windows: entry.windows.map((limit) =>
              limit.id === 'seven_day-secondary'
                ? { ...limit, usedPercent: 80 }
                : limit,
            ),
          }
        : entry,
    ),
  };
  await pressProvider('claude');
  expect(weeklyLimit()).toContain('20% left');
  expect(claudeLabel()).toContain('20% remaining');
  act(() => query('sidebar-account-usage-manage')?.click());
  expect(useRouter().push).toHaveBeenCalledWith('/account');

  act(() => root.render(<Row epoch={1} commandsDisabled />));
  await settle();
  snapshot = { ...sidebarUsage, updatedAt: '2026-12-22T09:10:00.000Z' };
  await pressProvider('claude');
  expect(weeklyLimit()).toContain('20% left');
  await pressProvider('copilot');
  expect(query('sidebar-account-usage-account-copilot')).not.toBeNull();
  expect(query('sidebar-account-usage-retry-copilot')).toBeNull();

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
  const resetsAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
  const laterResetsAt = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);
  snapshot = poolUsage([
    poolAccount('a', 'cooling', undefined, {
      availableAt: backAt,
      windows: [
        {
          id: 'five_hour-primary',
          label: '5-hour limit',
          usedPercent: 100,
          resetsAt: backAt,
        },
        {
          id: 'seven_day-secondary',
          label: 'Weekly limit',
          usedPercent: 100,
          resetsAt: laterResetsAt.toISOString(),
        },
      ],
    }),
    poolAccount('b', 'error', 10, { signInRequired: true }),
    poolAccount('c', 'active', 30),
    poolAccount('d', 'active', undefined, {
      windows: [
        { id: 'five_hour-primary', label: '5-hour limit', usedPercent: 10 },
        {
          id: 'seven_day-secondary',
          label: 'Weekly limit',
          usedPercent: 50,
          resetsAt: resetsAt.toISOString(),
        },
      ],
    }),
  ]);
  act(() => root.render(<Row epoch={2} />));
  await settle();
  await pressProvider('claude');
  expect(claudeLabel()).toContain('40%');
  expect(query('sidebar-account-usage-pool-claude')?.textContent).toContain(
    '40%',
  );
  const status = query('sidebar-account-usage-pool-status-claude')?.textContent;
  expect(status).toContain('2 accounts ready');
  expect(status).toContain('1 needs login');
  const laterResetDate = laterResetsAt.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
  expect(status).toContain(`next free ${laterResetDate}`);
  expect(queryAll('sidebar-account-usage-pool-account-claude')).toHaveLength(4);
  const values = queryAll('sidebar-account-usage-pool-account-value-claude');
  expect(values[0]).toMatch(/^Back /);
  expect(values[0]).toContain(laterResetDate);
  expect(values.slice(1)).toEqual(['Log in', '70% left', '50% left']);
  const limits = queryAll('sidebar-account-usage-pool-account-limit-claude');
  expect(limits).toHaveLength(3);
  expect(limits[0]).toContain('Weekly limit');
  expect(limits[0]).toContain(laterResetDate);
  expect(limits[1]).toBe('5-hour limit');
  expect(limits[2]).toContain('Weekly limit');
  expect(limits[2]).toContain(
    resetsAt.toLocaleString(undefined, {
      weekday: 'short',
      hour: 'numeric',
      minute: '2-digit',
    }),
  );
  const meters = Array.from(
    document.body.querySelectorAll(
      '[data-testid="sidebar-account-usage-card"] [role="progressbar"]',
    ),
  );
  expect(meters.map((meter) => meter.getAttribute('aria-valuenow'))).toEqual([
    '40',
    '70',
    '50',
  ]);
  for (const meter of meters) {
    expect(meter.getAttribute('aria-label')).toMatch(/^[^@]+$/);
  }

  await pressProvider('claude');
  expect(query('sidebar-account-usage-card')).toBeNull();
  snapshot = poolUsage([
    poolAccount('a', 'cooling', 100),
    poolAccount('b', 'disabled'),
    poolAccount('c', 'cooling', 100, {
      availableAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    }),
  ]);
  await pressProvider('claude');
  expect(claudeLabel()).toMatch(/\b0%/);
  expect(query('sidebar-account-usage-alert-claude')).toBeNull();
  expect(query('sidebar-account-usage-pool-status-claude')?.textContent).toBe(
    'No account can take work',
  );
  expect(queryAll('sidebar-account-usage-pool-account-value-claude')).toEqual([
    'Limit reached',
    'Turned off',
    'Limit reached',
  ]);

  await pressProvider('claude');
  const opusLimit = {
    id: 'weekly_scoped:Opus-primary',
    label: '7-day Opus',
    usedPercent: 100,
    resetsAt: laterResetsAt.toISOString(),
  };
  snapshot = poolUsage([
    poolAccount('a', 'cooling', undefined, {
      availableAt: backAt,
      windows: [
        {
          id: 'five_hour-primary',
          label: '5-hour limit',
          usedPercent: 100,
          resetsAt: backAt,
        },
        opusLimit,
      ],
    }),
    poolAccount('b', 'active'),
    poolAccount('c', 'cooling', undefined, {
      availableAt: backAt,
      windows: [opusLimit],
    }),
  ]);
  await pressProvider('claude');
  expect(claudeLabel()).not.toContain('%');
  expect(query('sidebar-account-usage-pool-claude')?.textContent).not.toContain(
    '%',
  );
  const mixedStatus = query(
    'sidebar-account-usage-pool-status-claude',
  )?.textContent;
  const backTime = new Date(backAt).toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
  expect(mixedStatus).toContain('1 account ready');
  expect(mixedStatus).toMatch(/next free /);
  expect(mixedStatus).toContain(backTime);
  const mixedValues = queryAll(
    'sidebar-account-usage-pool-account-value-claude',
  );
  expect(mixedValues[0]).toContain(backTime);
  expect(mixedValues[2]).toContain(backTime);
  const mixedLimits = queryAll(
    'sidebar-account-usage-pool-account-limit-claude',
  );
  expect(mixedLimits[0]).toContain('5-hour limit');
  expect(mixedLimits[1]).toContain('7-day Opus');

  await pressProvider('claude');
  snapshot = poolUsage([
    poolAccount('a', 'active', 40),
    poolAccount('b', 'disabled', 20),
    poolAccount('c', 'error', 30),
    poolAccount('d', 'pending'),
    poolAccount('e', 'refreshing'),
  ]);
  await pressProvider('claude');
  expect(claudeLabel()).toContain('60%');
  expect(query('sidebar-account-usage-pool-status-claude')?.textContent).toBe(
    "1 account ready · 1 turned off · 1 can't be used · 1 finishing login · 1 refreshing",
  );

  await pressProvider('claude');
  snapshot = poolUsage([
    poolAccount('a', 'pending'),
    poolAccount('b', 'refreshing'),
  ]);
  await pressProvider('claude');
  expect(claudeLabel()).toContain('No account can take work');
  expect(query('sidebar-account-usage-alert-claude')).toBeNull();

  await pressProvider('claude');
  snapshot = poolUsage([
    poolAccount('a', 'error', 10, { signInRequired: true }),
    poolAccount('b', 'disabled', 20),
    poolAccount('c', 'error', 30),
    poolAccount('d', 'pending'),
    poolAccount('e', 'refreshing'),
  ]);
  await pressProvider('claude');
  expect(claudeLabel()).toContain('No account can take work');
  expect(query('sidebar-account-usage-alert-claude')).not.toBeNull();
  expect(claudeLabel()).not.toContain('%');
  const card = query('sidebar-account-usage-card');
  expect(card?.textContent).toContain('No account can take work');
  expect(card?.textContent).not.toContain('%');
  expect(card?.querySelector('[role="progressbar"]')).toBeNull();
  expect(queryAll('sidebar-account-usage-pool-account-value-claude')).toEqual([
    'Log in',
    'Turned off',
    "Can't be used",
    'Finishing login',
    'Refreshing',
  ]);

  act(() => root.render(<Row epoch={2} open={false} />));
  await settle();
  expect(query('sidebar-account-usage-row')).toBeNull();
  expect(query('sidebar-account-usage-card')).toBeNull();
  snapshot = { updatedAt: sidebarUsage.updatedAt, providers: [] };
  act(() => root.render(<Row epoch={3} />));
  await settle();
  expect(query('sidebar-account-usage-row')).toBeNull();
});
