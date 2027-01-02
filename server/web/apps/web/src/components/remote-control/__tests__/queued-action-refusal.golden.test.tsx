/** @jest-environment jsdom */
import { standIn } from '@/test/stand-in';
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
  QueuedMessageReason,
  queuedMessageWaitingReasonCopy,
} from '@canopy/ui-shared/components';
import { ProviderQuotaPanel } from '@canopy/ui-app/provider-quotas';
import { useDirectProviderUsage } from '@/components/chat/use-direct-provider-usage';
import { useSidebarAccountUsage } from '@/components/chat/use-sidebar-account-usage';
import {
  applyRemoteControlEntity,
  emptyRemoteControlShellState,
} from '../remote-control-types';

type Account = RemoteControlProviderUsageAccount;
type Provider = RemoteControlProviderUsageProjection['providers'][number];

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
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
const show = async (element: JSX.Element): Promise<void> => {
  act(() => root.render(element));
  await settle();
};
const all = (testId: string): HTMLElement[] =>
  Array.from(
    document.body.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`),
  );
const find = (testId: string): HTMLElement | undefined => all(testId)[0];
const press = async (testId: string): Promise<void> => {
  const button = find(testId);
  if (button === undefined) throw new Error(`No ${testId}`);
  act(() => button.click());
  await settle();
};

function fakeClient(overrides: object = {}): CanopyClient {
  const capabilities = { providerQuotas: true };
  const client: object = {
    capabilities,
    capabilitiesFor: () => capabilities,
    subscribe: () => () => undefined,
    ...overrides,
  };
  return standIn(
    new Proxy(client, {
      get: (target, key) => Reflect.get(target, key) ?? (async () => undefined),
    }),
  );
}

it('says who sent a message held after a disconnect and which computer can still send it', async () => {
  await show(<QueuedMessageReason waitingReason="remote_held" />);
  expect(container.textContent).toBe(
    'Sent from a paired computer on a connection that has ended. Send it from here, or delete it.',
  );
  const heldOn = { hostLabel: 'Office' };
  const remote =
    'Sent from Phone on a connection that has ended. Send it from Office, or delete it.';
  await show(
    <QueuedMessageReason
      waitingReason="remote_held"
      senderLabel="Phone"
      heldOn={heldOn}
      layout="inline"
    />,
  );
  expect(container.textContent).toBe(remote);
  expect(queuedMessageWaitingReasonCopy('remote_held', 'Phone', heldOn)).toBe(
    remote,
  );
});

const queued = (
  id: string,
  extra: Partial<RemoteControlQueuedMessage> = {},
): RemoteControlQueuedMessage => ({
  id,
  text: `Queued ${id}`,
  origin: 'portal',
  enqueuedAtMs: 1,
  canSteer: true,
  ...extra,
});

it('says why a message is held over what pays for it, and where to fix that', async () => {
  const why =
    'Couldn’t send this message, because what pays for this chat changed or isn’t confirmed.';
  await show(<QueuedMessageReason waitingReason="billing_check" />);
  expect(container.textContent).toBe(
    `${why} Check the provider shown below the message box, then edit and save the message.`,
  );
  await show(
    <QueuedMessageReason
      waitingReason="billing_check"
      heldOn={{ hostLabel: 'Office' }}
    />,
  );
  expect(container.textContent).toBe(
    `${why} Edit and save it on the computer it’s queued on.`,
  );
});

it('says a paired computer’s message waits for a usage limit, and keeps one held for a reason it does not know', async () => {
  const state = applyRemoteControlEntity(
    emptyRemoteControlShellState('active'),
    {
      entityType: 'chat_summary',
      localId: 'chat-1',
      payload: {
        queuedMessages: [
          { ...queued('row-1'), waitingReason: 'usage_limit' },
          { ...queued('row-2'), waitingReason: 'a_newer_reason' },
        ],
      },
    },
  );
  const [limited, newer] = state.chatSummaries[0]?.queuedMessages ?? [];
  expect(newer?.text).toBe('Queued row-2');
  expect(newer?.waitingReason).toBeUndefined();
  if (!limited?.waitingReason) throw new Error('Expected a reason');
  await show(<QueuedMessageReason waitingReason={limited.waitingReason} />);
  expect(container.textContent).toContain('usage limit');
});

describe("a queued message's action the computer refuses", () => {
  const refusal = (command: string): string =>
    `The queued message changed (${command}). Refresh and try again.`;

  function Seed({
    rows,
  }: {
    readonly rows: RemoteControlQueuedMessage[];
  }): null {
    const store = useChatStoreApi();
    store.getState().hydrate('chat-1', [], {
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
  const sentFor = (command: string): unknown[] => [
    [
      command,
      {
        projectId: 'project',
        worktreeId: 'worktree',
        chatId: 'chat-1',
        entryId: 'row-1',
      },
    ],
  ];
  const showQueue = async (
    rows: RemoteControlQueuedMessage[],
  ): Promise<unknown[]> => {
    const sent: unknown[] = [];
    const client = fakeClient({
      command: async (name: string, args: unknown) => {
        if (!name.startsWith('chat.queue.')) return;
        sent.push([name, args]);
        throw new Error(refusal(name));
      },
    });
    await show(
      <CanopyClientProvider key={JSON.stringify(rows)} client={client}>
        <Seed rows={rows} />
        <ChatPanel
          chatId="chat-1"
          queueActionsEnabled
          queuedCreditNoticeHandled
        />
      </CanopyClientProvider>,
    );
    return sent;
  };

  it.each([
    ['cancel', 'queued-message-cancel', 'chat.queue.cancel'],
    ['steer', 'queued-message-steer', 'chat.queue.steer'],
    ['Run now', 'queued-message-interrupt', 'chat.queue.force'],
  ])('%s says why in the queue', async (_action, button, command) => {
    const sent = await showQueue([queued('row-1'), queued('row-2')]);
    await press(button);
    expect(sent).toEqual(sentFor(command));
    expect(container.textContent).toContain(refusal(command));
  });

  it('Try again is offered only once a message is held for credits, and says why it stays queued', async () => {
    const waiting: RemoteControlQueuedMessage = queued('row-1', {
      turnPhase: 'idle',
      retryable: true,
      retryBlockedReason: 'insufficient_credits',
    });
    const early = await showQueue([waiting]);
    act(() => find('queued-message-retry')?.click());
    await settle();
    expect(early).toEqual([]);

    const sent = await showQueue([{ ...waiting, heldUntilRetry: true }]);
    await press('queued-message-retry');
    expect(sent).toEqual(sentFor('chat.queue.force'));
    expect(container.textContent).toContain(refusal('chat.queue.force'));
    expect(container.textContent).toContain('Queued row-1');
  });
});

const AT = '2026-12-22T09:00:00.000Z';
const projectionOf = (
  providers: Provider[],
  updatedAt = AT,
): RemoteControlProviderUsageProjection => ({ updatedAt, providers });
const claude = (weeklyUsed: number): Provider => ({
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
      usedPercent: weeklyUsed,
      resetsAt: '2026-12-24T00:00:00.000Z',
    },
    { id: 'extra_usage-primary', label: 'Extra usage', usedPercent: 95 },
  ],
});
const troubled: Provider[] = [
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
];
const account = (
  id: string,
  status: Account['status'],
  usedPercent?: number,
  extra: Partial<Account> = {},
): Account => ({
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
const poolOf = (accounts: Account[]): Provider => ({
  provider: 'claude',
  authState: 'authenticated',
  windows: [],
  accounts,
});

describe('provider usage after a failed refresh', () => {
  it('is read again when a newer read arrived meanwhile, and cleared when that fails', async () => {
    const reads: PromiseWithResolvers<RemoteControlProviderUsageProjection>[] =
      [];
    const queries: string[] = [];
    const child = fakeClient({
      query: (name: string): Promise<RemoteControlProviderUsageProjection> => {
        queries.push(name);
        const read =
          Promise.withResolvers<RemoteControlProviderUsageProjection>();
        reads.push(read);
        return read.promise;
      },
    });
    type Usage = ReturnType<typeof useDirectProviderUsage>;
    const latest: { current?: Usage } = {};
    function Probe({ sinkRef }: { readonly sinkRef: typeof latest }): null {
      const value = useDirectProviderUsage({ child, open: true, epoch: 1 });
      useEffect(() => {
        sinkRef.current = value;
      });
      return null;
    }
    const usage = (): Usage => {
      if (!latest.current) throw new Error('hook not rendered');
      return latest.current;
    };
    const answer = async (updatedAt: string): Promise<void> => {
      reads.at(-1)?.resolve(projectionOf([claude(70)], updatedAt));
      await settle();
      expect(usage().projection?.updatedAt).toBe(updatedAt);
    };
    await show(<Probe sinkRef={latest} />);
    await answer('2026-12-18T10:00:00.000Z');
    const refreshStartedAt = usage().beginRefresh();
    act(() => usage().load());
    await answer('2026-12-18T10:01:00.000Z');

    act(() =>
      usage().handleRefreshFailure(
        new Error('The account changed.'),
        refreshStartedAt,
      ),
    );
    await settle();
    expect(queries).toEqual([
      'providerUsage.get',
      'providerUsage.get',
      'providerUsage.get',
    ]);
    expect(reads).toHaveLength(3);
    reads[2]?.reject(new Error('Usage is not available for this account.'));
    await settle();
    expect(usage().projection).toBeUndefined();
  });

  it('can still be refreshed from the Usage tab', async () => {
    const load = jest.fn();
    await show(
      <CanopyClientProvider client={fakeClient()}>
        <ProviderQuotaPanel
          workspaceLocalId="project"
          isVisible
          projection={undefined}
          onVisible={load}
        />
      </CanopyClientProvider>,
    );
    expect(load).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain(
      'Usage is not available from this desktop yet.',
    );
    await press('usage-refresh');
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe("the paired computer's usage, as the web sidebar sums it up", () => {
  const derive = (...providers: Provider[]) =>
    buildSidebarAccountUsage(
      sidebarUsageSourcesFromProjection(projectionOf(providers)),
    );
  const proxied = {
    key: 'claude',
    provider: 'claude',
    name: 'Claude',
    plan: 'Proxy',
    status: 'connected',
    limits: [],
  };

  it('gives each signed-in provider its limits or its problem', () => {
    const connected = { status: 'connected', limits: [], issue: null };
    expect(derive(claude(70), ...troubled)).toEqual({
      updatedAt: '2026-12-22T08:59:00.000Z',
      accounts: [
        {
          ...connected,
          key: 'claude',
          provider: 'claude',
          name: 'Claude',
          plan: 'Max 20x',
          updatedAt: '2026-12-22T08:59:00.000Z',
          accountLabel: 'person@example.com',
          limits: [
            {
              key: 'five_hour-primary',
              title: '5-hour limit',
              usedPercent: 30,
            },
            {
              key: 'seven_day-secondary',
              title: 'Weekly limit',
              usedPercent: 70,
              resetsAt: '2026-12-24T00:00:00.000Z',
            },
          ],
        },
        {
          ...connected,
          key: 'codex',
          provider: 'codex',
          name: 'Codex',
          plan: null,
          accountLabel: 'person@example.com',
          status: 'needs-reconnect',
        },
        {
          ...connected,
          key: 'copilot',
          provider: 'copilot',
          name: 'GitHub Copilot',
          plan: null,
          accountLabel: 'octocat',
          issue: 'unavailable',
        },
      ],
    });
    expect(derive()).toEqual({ accounts: [], updatedAt: null });
    expect(
      derive(
        poolOf([]),
        { provider: 'codex', authState: 'unauthenticated', windows: [] },
        { provider: 'copilot', authState: 'error', windows: [] },
      ).accounts,
    ).toEqual([{ ...proxied, note: 'Runs through the account proxy' }]);
  });

  it('describes each account of a pool, as fresh as its oldest usable reading', () => {
    const entry = {
      plan: 'Max 20x',
      blocked: null,
      availableAt: null,
      limit: null,
    };
    const resetsAt = '2026-12-24T00:00:00.000Z';
    const updatedAt = '2026-12-22T08:50:00.000Z';
    const availableAt = '2026-12-22T11:00:00.000Z';
    expect(
      derive(
        poolOf([
          account('a', 'active', 20, {
            lastUpdatedAt: updatedAt,
            windows: [
              {
                id: 'five_hour-primary',
                label: '5-hour limit',
                usedPercent: 5,
              },
              {
                id: 'seven_day-secondary',
                label: 'Weekly limit',
                usedPercent: 20,
                resetsAt,
              },
              {
                id: 'extra_usage-primary',
                label: 'Extra usage',
                usedPercent: 99,
              },
            ],
          }),
          account('b', 'cooling', 100, {
            availableAt,
            lastUpdatedAt: '2026-12-22T08:00:00.000Z',
          }),
          account('c', 'active', undefined, {
            label: ' ',
            planLabel: undefined,
            lastUpdatedAt: '2026-12-22T07:00:00.000Z',
          }),
        ]),
      ),
    ).toEqual({
      updatedAt,
      accounts: [
        {
          ...proxied,
          updatedAt,
          pool: {
            usedPercent: 60,
            ready: 2,
            routing: null,
            accounts: [
              {
                ...entry,
                key: 'a',
                label: 'a@example.com',
                usedPercent: 20,
                limit: { title: 'Weekly limit', resetsAt },
              },
              {
                ...entry,
                key: 'b',
                label: 'b@example.com',
                usedPercent: 100,
                limit: { title: '5-hour limit', resetsAt: null },
                blocked: 'cooling',
                availableAt,
              },
              {
                ...entry,
                key: 'c',
                label: null,
                plan: null,
                usedPercent: null,
              },
            ],
          },
        },
      ],
    });
  });

  const pool = (...accounts: Account[]) => {
    const summed = derive(poolOf(accounts)).accounts[0]?.pool;
    return [summed?.usedPercent, summed?.ready];
  };
  const free = account('free', 'active', 20);
  const cooling = account('cooling', 'cooling', 100);

  it('averages the accounts of a pool that report limits, never their extra usage', () => {
    const [unread, used] = [account('a', 'active'), account('b', 'active', 30)];
    const extraUsage = account('c', 'active', 0, {
      windows: [
        { id: 'five_hour-primary', label: '5-hour limit', usedPercent: 0 },
        { id: 'extra_usage-primary', label: 'Extra usage', usedPercent: 99 },
      ],
    });
    expect(pool(cooling, cooling, cooling, used)).toEqual([82, 1]);
    expect(pool(cooling, used, extraUsage, extraUsage)).toEqual([32, 3]);
    expect(pool(free, account('d', 'refreshing', 40))).toEqual([30, 2]);
    expect(pool(free, account('x', 'cooling', 10))).toEqual([60, 1]);
    expect(pool(unread, used)).toEqual([30, 2]);
    expect(pool(unread, unread)).toEqual([null, 2]);
  });

  it.each<[string, Account]>([
    ['failing', account('x', 'error', 10)],
    ['turned off', account('x', 'disabled', 10)],
    ['pending', account('x', 'pending', 10)],
    ['signed out', account('x', 'active', 10, { signInRequired: true })],
    ['not read yet', account('x', 'refreshing')],
  ])('leaves out an account that is %s', (_case, leftOut) => {
    expect(pool(free, leftOut)).toEqual([20, 1]);
    expect(pool(leftOut)).toEqual([null, 0]);
  });
});

describe("the paired computer's usage in the web sidebar", () => {
  const computer = { usage: projectionOf([]), outage: false };
  const read = async (): Promise<RemoteControlProviderUsageProjection> => {
    if (!computer.outage) return computer.usage;
    throw Object.assign(new Error('Quota read timed out'), {
      operationFailure: {
        status: 'unavailable',
        retry: { kind: 'same_request' },
      },
    });
  };
  const client = fakeClient({ query: read, command: read });
  function Row({
    commandsDisabled = false,
    open = true,
  }: {
    readonly commandsDisabled?: boolean;
    readonly open?: boolean;
  }): JSX.Element {
    const controls = useDirectProviderUsage({ child: client, open, epoch: 1 });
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
  const part = (name: string) => find(`sidebar-account-usage-${name}`);
  const open = (provider: string): Promise<void> =>
    press(`sidebar-account-usage-chip-${provider}`);
  const claudeLabel = () => part('chip-claude')?.getAttribute('aria-label');
  const weekly = () => part('limit-claude-seven_day-secondary')?.textContent;
  const texts = (name: string) =>
    all(`sidebar-account-usage-${name}`).map(({ textContent }) => textContent);

  beforeEach(() => {
    computer.usage = projectionOf([claude(70), ...troubled]);
    computer.outage = false;
  });

  it('stays through an outage and catches up when service returns', async () => {
    await show(<Row />);
    expect(claudeLabel()).toContain('30% remaining');
    computer.outage = true;
    await open('claude');
    expect(weekly()).toContain('30% left');
    expect(part('chip-claude')?.getAttribute('aria-expanded')).toBe('true');
    expect(part('chip-codex')).toBeDefined();
    expect(part('chip-copilot')).toBeDefined();
    expect(part('account-codex')).toBeUndefined();

    computer.outage = false;
    await open('codex');
    expect(part('account-claude')).toBeUndefined();
    expect(part('reconnect-codex')).toBeUndefined();
    expect(part('alert-line-codex')?.textContent).toContain('Log in');

    computer.usage = projectionOf(
      [claude(80), ...troubled],
      '2026-12-22T09:05:00.000Z',
    );
    await open('claude');
    expect(weekly()).toContain('20% left');
    expect(claudeLabel()).toContain('20% remaining');
    await press('sidebar-account-usage-manage');
    expect(useRouter().push).toHaveBeenCalledWith('/account');
  });

  it('is only shown, not refreshed, while commands are off', async () => {
    await show(<Row commandsDisabled />);
    computer.usage = projectionOf(
      [claude(80), ...troubled],
      '2026-12-22T09:10:00.000Z',
    );
    await open('claude');
    expect(weekly()).toContain('30% left');
    await open('copilot');
    expect(part('account-copilot')).toBeDefined();
    expect(part('retry-copilot')).toBeUndefined();
  });

  describe('of a pool', () => {
    const resets = (days: number): string =>
      new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
    const time = (at: string): string =>
      new Date(at).toLocaleTimeString(undefined, {
        hour: 'numeric',
        minute: '2-digit',
      });
    const day = (at: string): string =>
      new Date(at).toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
      });
    const availableAt = resets(1 / 12);
    const [soon, later] = [resets(3), resets(8)];
    const fiveHour = (usedPercent: number, resetsAt?: string) => ({
      id: 'five_hour-primary',
      label: '5-hour limit',
      usedPercent,
      resetsAt,
    });
    const weekly = (usedPercent: number, resetsAt: string) => ({
      id: 'seven_day-secondary',
      label: 'Weekly limit',
      usedPercent,
      resetsAt,
    });
    const opus = {
      id: 'weekly_scoped:Opus-primary',
      label: '7-day Opus',
      usedPercent: 100,
      resetsAt: later,
    };
    const showPool = async (...accounts: Account[]): Promise<void> => {
      computer.usage = projectionOf([poolOf(accounts)]);
      await show(<Row />);
      await open('claude');
    };
    const status = () => part('pool-status-claude')?.textContent;
    const values = () => texts('pool-account-value-claude');

    it('says who can take work, who is back when, and nobody’s address to a screen reader', async () => {
      await showPool(
        account('a', 'cooling', undefined, {
          availableAt,
          windows: [fiveHour(100, availableAt), weekly(100, later)],
        }),
        account('b', 'error', 10, { signInRequired: true }),
        account('c', 'active', 30),
        account('d', 'active', undefined, {
          windows: [fiveHour(10), weekly(50, soon)],
        }),
      );
      expect(claudeLabel()).toContain('40%');
      expect(part('pool-claude')?.textContent).toContain('40%');
      expect(status()).toBe(
        `2 accounts ready · 1 at its limit · 1 needs login · next free ${day(later)}`,
      );
      expect(values()).toEqual([
        expect.stringMatching(/^Back /),
        'Log in',
        '70% left',
        '50% left',
      ]);
      expect(values()[0]).toContain(day(later));
      const soonLabel = new Date(soon).toLocaleString(undefined, {
        weekday: 'short',
        hour: 'numeric',
        minute: '2-digit',
      });
      expect(texts('pool-account-limit-claude')).toEqual([
        expect.stringMatching(new RegExp(`^Weekly limit.*${day(later)}`)),
        '5-hour limit',
        expect.stringMatching(new RegExp(`^Weekly limit.*${soonLabel}`)),
      ]);
      const meters = Array.from(
        part('card')?.querySelectorAll('[role="progressbar"]') ?? [],
      );
      expect(
        meters.map((meter) => meter.getAttribute('aria-valuenow')),
      ).toEqual(['40', '70', '50']);
      for (const meter of meters)
        expect(meter.getAttribute('aria-label')).toMatch(/^[^@]+$/);
    });

    it('gives no percentage it cannot know, and keeps a model’s own limit from holding an account back', async () => {
      await showPool(
        account('a', 'cooling', undefined, {
          availableAt,
          windows: [fiveHour(100, availableAt), opus],
        }),
        account('b', 'active'),
        account('c', 'cooling', undefined, { availableAt, windows: [opus] }),
      );
      expect(claudeLabel()).not.toContain('%');
      expect(part('pool-claude')?.textContent).not.toContain('%');
      expect(status()).toMatch(
        /^1 account ready · 2 at their limits · next free /,
      );
      for (const text of [status(), values()[0], values()[2]])
        expect(text).toContain(time(availableAt));
      expect(texts('pool-account-limit-claude')).toEqual([
        expect.stringContaining('5-hour limit'),
        expect.stringContaining('7-day Opus'),
      ]);
    });

    const blocked = [
      account('b', 'disabled', 20),
      account('c', 'error', 30),
      account('d', 'pending'),
      account('e', 'refreshing'),
    ];

    it('counts the accounts that cannot take work by reason', async () => {
      await showPool(account('a', 'active', 40), ...blocked);
      expect(claudeLabel()).toContain('60%');
      expect(status()).toBe(
        "1 account ready · 1 turned off · 1 can't be used · 1 finishing login · 1 refreshing",
      );
    });

    it('says when no account can take work, and warns only if someone must act', async () => {
      await showPool(
        account('a', 'cooling', 100),
        account('b', 'disabled'),
        account('c', 'cooling', 100, { availableAt: resets(-1 / 24) }),
      );
      expect(claudeLabel()).toMatch(/\b0%/);
      expect(status()).toBe('No account can take work');
      expect(part('alert-claude')).toBeUndefined();
      expect(values()).toEqual([
        'Limit reached',
        'Turned off',
        'Limit reached',
      ]);

      await open('claude');
      expect(part('card')).toBeUndefined();
      computer.usage = projectionOf([
        poolOf([account('a', 'pending'), account('b', 'refreshing')]),
      ]);
      await open('claude');
      expect(claudeLabel()).toContain('No account can take work');
      expect(part('alert-claude')).toBeUndefined();

      await open('claude');
      computer.usage = projectionOf([
        poolOf([
          account('a', 'error', 10, { signInRequired: true }),
          ...blocked,
        ]),
      ]);
      await open('claude');
      expect(claudeLabel()).toContain('No account can take work');
      expect(claudeLabel()).not.toContain('%');
      expect(part('alert-claude')).toBeDefined();
      const card = part('card');
      expect(card?.textContent).toContain('No account can take work');
      expect(card?.textContent).not.toContain('%');
      expect(card?.querySelector('[role="progressbar"]')).toBeNull();
      expect(values()).toEqual([
        'Log in',
        'Turned off',
        "Can't be used",
        'Finishing login',
        'Refreshing',
      ]);
    });
  });

  it('is gone once the computer is, or has no accounts', async () => {
    await show(<Row />);
    await open('claude');
    expect(part('card')).toBeDefined();
    await show(<Row open={false} />);
    expect(part('row')).toBeUndefined();
    expect(part('card')).toBeUndefined();
    computer.usage = projectionOf([], '2026-12-22T09:15:00.000Z');
    await show(<Row />);
    expect(part('row')).toBeUndefined();
  });
});
