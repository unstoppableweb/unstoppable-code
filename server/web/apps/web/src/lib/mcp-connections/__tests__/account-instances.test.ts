import {
  buildAuthorizationUrl,
  withoutAccountChooser,
} from '@canopy/mcp-oauth-core';
import {
  isAccountMcpInstanceConfigId,
  newAccountMcpInstanceConfigId,
  resolveAccountMcpRef,
  resolvePluginAccountMcpServer,
} from '@canopy/protocol/mcp-servers';
import { resolveSelectedMcpServers } from '@canopy/protocol/remote-control/shell';
import {
  automationSendAsConnectors,
  toggledAccountSelection,
  withMcpServerAccount,
} from '@canopy/ui-app/capability';
import { resolveRemoteControlMcpPanelServer } from '@/components/remote-control/plugins/remote-control-mcp-connection-panel';
import {
  accountMcpServerNaming,
  cloudAccountForMcpServer,
} from '@/lib/capabilities/account-mcp-server-naming';
import {
  decideTurn,
  type TurnHazard,
} from '@/lib/capabilities/capability-turn-decision';
import { planCatalogAccountRows } from '@/lib/capabilities/catalog-account-rows';
import {
  carriesMovedDefault,
  defaultMoveServers,
  effectiveDefaultIds,
} from '../default-instance';

const account = (configId: string, over: object = {}) => ({
  id: configId,
  kind: 'CURATED' as const,
  serverKey: 'slack',
  configId,
  displayName: 'Slack',
  label: configId,
  status: 'CONNECTED' as const,
  enabled: true,
  isDefault: false,
  ...over,
});
const ref = (configId: string, serverId = 'slack') => ({ serverId, configId });
const FIRST = account('default');
const ADDED = account('acct-b', { isDefault: true });

describe('the account a chat or run uses', () => {
  const acctA = account('acct-a');
  const acctB = account('acct-b');
  it.each([
    ['the exact one', [FIRST, ADDED], 'default', 'default', 'default'],
    ['the chosen default', [FIRST, ADDED], 'local-x', 'acct-b', undefined],
    ['the first config', [FIRST, acctB], 'local-x', 'default', undefined],
    ['the only one', [acctB], 'local-x', 'acct-b', 'acct-b'],
    ['no guess among several', [acctA, acctB], 'local-x', undefined, undefined],
    ['none for a removed one', [ADDED], 'acct-gone', undefined, undefined],
  ])(
    'is %s, and a run nobody watches never picks',
    (_which, rows, configId, chat, run) => {
      expect(resolveAccountMcpRef(rows, ref(configId))?.configId).toBe(chat);
      expect(
        resolveAccountMcpRef(rows, ref(configId), 'unattended')?.configId,
      ).toBe(run);
    },
  );

  it.each([
    ['nothing', [FIRST, ADDED], [], 'acct-b', undefined],
    ['nothing, with one account', [FIRST], [], 'default', 'default'],
    ['one account', [FIRST, ADDED], [ref('default')], 'default', 'default'],
    ['a removed one', [FIRST, ADDED], [ref('acct-gone')], undefined, undefined],
    [
      'two accounts',
      [FIRST, ADDED],
      [ref('default'), ref('acct-b')],
      'acct-b',
      undefined,
    ],
    [
      'another connector',
      [FIRST, ADDED],
      [ref('default', 'linear')],
      'acct-b',
      undefined,
    ],
  ])(
    "for a plugin's connector follows a selection of %s",
    (_what, rows, picked, chat, run) => {
      expect(
        resolvePluginAccountMcpServer(rows, 'slack', picked)?.configId,
      ).toBe(chat);
      expect(
        resolvePluginAccountMcpServer(rows, 'slack', picked, 'unattended')
          ?.configId,
      ).toBe(run);
    },
  );

  it('is recognised as an added one by its id', () => {
    const id = newAccountMcpInstanceConfigId();
    expect(id).toMatch(/^acct-[a-z0-9]{12}$/);
    expect(
      [id, 'acct-', 'default'].map((each) =>
        isAccountMcpInstanceConfigId(each),
      ),
    ).toEqual([true, false, false]);
  });

  it('is by default the chosen one, else the first config, else the oldest, and never a desktop one', () => {
    const aged = (configId: string, minutes: number, over?: object) => ({
      ...account(configId, over),
      createdAt: new Date(Date.UTC(2026, 10, 13) - minutes * 60_000),
    });
    const defaults = (...rows: ReturnType<typeof aged>[]) => [
      ...effectiveDefaultIds(rows),
    ];
    const old = aged('acct-b', 9);
    expect(defaults(aged('default', 1), { ...old, isDefault: true })).toEqual([
      'acct-b',
    ]);
    expect(defaults(aged('default', 1), old)).toEqual(['default']);
    expect(defaults(aged('acct-a', 1), old)).toEqual(['acct-b']);
    expect(defaults(aged('d1', 20, { kind: 'DESKTOP' }))).toEqual([]);
  });
});

describe("a chat after its connector's default account moves", () => {
  const plugin = { marketplaceId: 'curated', pluginName: 'slack-tools' };
  const catalog = {
    entries: [
      {
        name: 'Slack tools',
        selectionRef: { type: 'marketplace-plugin' as const, ...plugin },
        mcpServerRefs: [ref('default')],
      },
    ],
  };
  const MOVED = [FIRST, ADDED];
  const UNUSABLE = [FIRST, { ...ADDED, status: 'REAUTH_REQUIRED' }];
  const RETURNED = [account('local-x'), ADDED];
  it.each([
    ['through a plugin', ['default'], [], true, MOVED, true],
    ['already moved', ['acct-b'], [], true, MOVED, false],
    ['by no exact account', ['default'], ['local-x'], false, MOVED, true],
    ['by the exact account', ['default'], ['default'], false, MOVED, false],
    [
      'by a pick a plugin follows',
      ['default'],
      ['default'],
      true,
      MOVED,
      false,
    ],
    [
      'with an account nobody picked',
      ['default', 'acct-b'],
      ['default'],
      true,
      MOVED,
      true,
    ],
    ['with the new default only', ['acct-b'], ['acct-b'], true, MOVED, false],
    ['to an account it cannot use', ['default'], [], true, UNUSABLE, true],
    ['with nothing usable', [], [], true, UNUSABLE, false],
    ['before its own is back', ['acct-b'], ['local-x'], false, [ADDED], false],
    ['once its own is back', ['acct-b'], ['local-x'], false, RETURNED, true],
    ['on its own again', ['local-x'], ['local-x'], false, RETURNED, false],
  ])(
    'reaching it %s is rebuilt only when it would use another account',
    async (_how, carried, direct, withPlugin, rows, rebuilt) => {
      const selections = {
        collectionIds: [],
        skillRefs: [],
        pluginRefs: withPlugin ? [plugin] : [],
        mcpServerRefs: direct.map((configId) => ref(configId)),
      };
      const servers = await defaultMoveServers(selections, async (only) =>
        resolveSelectedMcpServers(
          {
            ...selections,
            pluginRefs: [...only.pluginRefs],
            mcpServerRefs: [],
          },
          catalog,
        ),
      );
      expect(carriesMovedDefault(new Set(carried), servers, rows)).toBe(
        rebuilt,
      );
      if (carried.length === 0)
        expect(
          carriesMovedDefault(new Set(), servers, [FIRST], new Set(['slack'])),
        ).toBe(false);
    },
  );

  it('does not run on the old account when the rebuild fails', () => {
    const moved = new Set<TurnHazard>(['account_moved']);
    expect(decideTurn(moved, { kind: 'threw' }).kind).toBe('refuse');
    expect(decideTurn(moved, { kind: 'not_staged' }).kind).toBe('refuse');
    const rebuilt = { kind: 'staged' as const, hazards: new Set<TurnHazard>() };
    expect(decideTurn(moved, rebuilt).kind).toBe('run');
  });
});

describe('the catalog', () => {
  const plan = (...rows: ReturnType<typeof account>[]) =>
    planCatalogAccountRows([{ ...ref('default'), entryName: 'Slack' }], rows);

  it('has a named row for each account once there are several', () => {
    expect(plan(FIRST)).toEqual({ renames: [], added: [] });
    expect(
      plan({ ...FIRST, label: 'acme' }, account('acct-b', { label: 'globex' })),
    ).toEqual({
      renames: [{ index: 0, configName: 'acme', entryName: 'Slack (acme)' }],
      added: [
        {
          index: 0,
          configId: 'acct-b',
          configName: 'globex',
          entryName: 'Slack (globex)',
        },
      ],
    });
  });

  it("keeps the default account's own row when the first config is gone", () => {
    const { renames, added } = plan(ADDED, account('acct-c'));
    expect(renames).toEqual([
      { index: 0, configName: 'acct-b', entryName: 'Slack (default account)' },
    ]);
    expect(added.map((row) => row.configId)).toEqual(['acct-b', 'acct-c']);
  });

  it("gives an account's panel all of the connector's accounts", () => {
    const rows = [FIRST, ADDED].map((connection) => ({
      id: 'slack',
      name: 'Slack',
      description: '',
      type: 'http' as const,
      configs: [{ id: connection.configId, name: 'Slack', enabled: true }],
      updatedAt: '2026-11-14T00:00:00.000Z',
      scope: 'account' as const,
      curatedKey: 'slack',
      accountConnection: {
        ...connection,
        routeId: connection.id,
        enabledTools: null,
      },
    }));
    const server = resolveRemoteControlMcpPanelServer(
      {
        id: 'local-mcp:slack/acct-b',
        ref: { type: 'local-mcp', ...ref('acct-b') },
      },
      rows,
      [],
    );
    expect(server?.accountConnections?.map((row) => row.configId)).toEqual([
      'default',
      'acct-b',
    ]);
  });
});

describe('the account a cloud tool or approval names', () => {
  const nameOf = (
    one: ReturnType<typeof account>,
    rows: ReturnType<typeof account>[],
  ) => accountMcpServerNaming('slack', one, rows).baseName;
  const named = (first: string, second: string) => [
    account('default', { label: first }),
    account('acct-b', { label: second }),
  ];

  it.each([
    ['acme', 'me@globex.com', /^slack-acme--[0-9a-f]{6}$/],
    ['東京', '大阪', /^slack--[0-9a-f]{6}$/],
    ['team__ops', 'x', /^slack-team-ops--[0-9a-f]{6}$/],
  ])('is the right one of %s and %s', (first, second, name) => {
    const rows = named(first, second);
    const names = rows.map((one) => nameOf(one, rows));
    expect(names[0]).toMatch(name);
    expect(names.map((each) => cloudAccountForMcpServer(each, rows))).toEqual([
      { connector: 'Slack', account: first },
      { connector: 'Slack', account: second },
    ]);
  });

  it('is left out for a single account', () => {
    for (const [configId, baseName] of [
      ['default', 'slack'],
      ['acct-b', 'slack-acct-b'],
    ]) {
      const only = account(configId);
      expect(accountMcpServerNaming('slack', only, [only])).toEqual({
        baseName,
        account: undefined,
      });
    }
    expect(cloudAccountForMcpServer('slack', [FIRST])).toBeUndefined();
  });

  it('follows the account, not its label, when labels swap', () => {
    const before = named('work', 'personal');
    const work = nameOf(before[0], before);
    const after = named('old-work', 'work');
    expect(cloudAccountForMcpServer(work, after)?.account).toBe('old-work');
    for (const unknown of [`${work}-2`, 'slack-work'])
      expect(cloudAccountForMcpServer(unknown, after)).toBeUndefined();
  });
});

describe('picking an account', () => {
  const linear = ref('default', 'linear');
  it("for a project replaces only the connector's other accounts", () => {
    const current = { mcpServerRefs: [ref('default'), linear] };
    const added = (others: string[]) =>
      withMcpServerAccount(current, ref('acct-b'), others).mcpServerRefs;
    expect(added(['default'])).toEqual([linear, ref('acct-b')]);
    expect(added(['acct-a'])).toEqual([linear, ref('acct-b')]);
    expect(added([])).toEqual([ref('default'), linear, ref('acct-b')]);
    const settled = { mcpServerRefs: [ref('acct-b')] };
    expect(withMcpServerAccount(settled, ref('acct-b'), ['default'])).toBe(
      settled,
    );
  });

  it('in a chat unchecks its other accounts, and a second pick clears it', () => {
    const accounts = ['slack/default', 'slack/acct-b'];
    const pick = (...checked: string[]) => [
      ...toggledAccountSelection(new Set(checked), 'slack/acct-b', accounts),
    ];
    expect(pick('slack/default', 'linear/default')).toEqual([
      'linear/default',
      'slack/acct-b',
    ]);
    expect(pick('slack/acct-b')).toEqual([]);
  });
});

describe('the account a scheduled run sends as', () => {
  const connections = [
    account('default', { label: 'acme', isDefault: true }),
    account('acct-b', { label: 'globex' }),
    account('default', { serverKey: 'linear', displayName: 'Linear' }),
  ];
  const asks = (over: object, rows = connections) =>
    automationSendAsConnectors({ ownRefs: [], connections: rows, ...over });

  it('is asked for each connector with several accounts, with their names', () => {
    expect(asks({ ownRefs: [ref('local-x')] })).toEqual([
      {
        serverKey: 'slack',
        connector: 'Slack',
        accounts: [
          { configId: 'default', name: 'acme', isDefault: true },
          { configId: 'acct-b', name: 'globex', isDefault: false },
        ],
        value: null,
      },
    ]);
    expect(
      asks({ pluginCuratedKeys: ['slack', 'linear'] }).map(
        (each) => each.serverKey,
      ),
    ).toEqual(['slack']);
  });

  it.each([
    ['its own', ['acct-b'], ['default'], 'acct-b'],
    [
      'its own beside an unknown local one',
      ['local-x', 'acct-b'],
      [],
      'acct-b',
    ],
    ['the inherited one', [], ['default'], 'default'],
    ['nobody for two of its own', ['default', 'acct-b'], ['default'], null],
    ['nobody for two inherited', [], ['default', 'acct-b'], null],
    ['nobody for a removed one', ['acct-gone', 'acct-b'], [], null],
    ['nobody for an unknown inherited one', [], ['local-x'], null],
  ])('is %s', (_who, own, inherited, value) => {
    for (const from of ['inheritedRefs', 'collectionRefs'])
      expect(
        asks({
          ownRefs: own.map((configId) => ref(configId)),
          [from]: inherited.map((configId) => ref(configId)),
        }).map((each) => each.value),
      ).toEqual(own.length + inherited.length > 0 ? [value] : []);
  });

  it('is nobody when the first config it named is gone', () => {
    const [{ value }] = asks(
      { ownRefs: [ref('default')], inheritedRefs: [ref('acct-b')] },
      [account('acct-b'), account('acct-c')],
    );
    expect(value).toBeNull();
  });
});

it('lets the person choose which account to add, and tries again without the chooser where it is refused', async () => {
  const authorize = async (endpoint: string, selectAccount?: boolean) =>
    new URL(
      await buildAuthorizationUrl({
        authorizationEndpoint: endpoint,
        clientId: 'client',
        redirectUri: 'https://app.example.com/api/mcp-connections/callback',
        resource: 'https://mcp.example.com/mcp',
        state: 'state',
        codeVerifier: 'v'.repeat(43),
        selectAccount,
      }),
    );
  const prompt = (url: URL) => url.searchParams.get('prompt');
  const retry = (url: URL) => withoutAccountChooser(url.toString(), 'next');
  const other = 'https://auth.example.com/authorize';
  const first = await authorize(other);
  expect(prompt(first)).toBeNull();
  expect(retry(first)).toBeNull();
  const added = await authorize(other, true);
  expect(prompt(added)).toBe('select_account');
  expect(prompt(new URL(retry(added) ?? ''))).toBeNull();

  const google = await authorize(
    'https://accounts.google.com/o/oauth2/v2/auth',
    true,
  );
  expect(prompt(google)).toBe('select_account consent');
  expect(google.searchParams.get('access_type')).toBe('offline');
  const retried = new URL(retry(google) ?? '');
  google.searchParams.set('prompt', 'consent');
  google.searchParams.set('state', 'next');
  expect(Object.fromEntries(retried.searchParams)).toEqual(
    Object.fromEntries(google.searchParams),
  );
  expect(retry(retried)).toBeNull();
});
