/**
 * Several accounts per connector (CAN-6226). The account a ref reaches is a
 * wire contract the desktop and the cloud share across versions: both resolve
 * refs, the default account and plugin-brought servers through
 * `@canopy/protocol/mcp-servers`, and the cloud rebuilds a chat whose bundle
 * no longer matches the person's default. A server a plugin brings follows
 * the account the selection picks for its connector (CAN-6232). A wrong answer here makes an agent
 * act as the wrong account.
 */
import {
  buildAuthorizationUrl,
  withoutAccountChooser,
} from '@canopy/mcp-oauth-core';
import { planCatalogAccountRows } from '@/lib/capabilities/catalog-account-rows';
import { resolveRemoteControlMcpPanelServer } from '@/components/remote-control/plugins/remote-control-mcp-connection-panel';
import {
  accountMcpServerNaming,
  cloudAccountForMcpServer,
} from '@/lib/capabilities/account-mcp-server-naming';
import {
  automationSendAsConnectors,
  toggledAccountSelection,
  withMcpServerAccount,
} from '@canopy/ui-app/capability';
import {
  accountMcpDefaultConnection,
  isAccountMcpInstanceConfigId,
  newAccountMcpInstanceConfigId,
  resolveAccountMcpRef,
  resolvePluginAccountMcpServer,
} from '@canopy/protocol/mcp-servers';
import {
  resolveSelectedMcpServers,
  type RemoteControlChatTabPluginSelections,
} from '@canopy/protocol/remote-control/shell';
import {
  decideTurn,
  type TurnHazard,
} from '@/lib/capabilities/capability-turn-decision';
import {
  carriesMovedDefault,
  defaultMoveServers,
  effectiveDefaultIds,
} from '../default-instance';

const instance = (configId: string, isDefault?: boolean) => ({
  serverKey: 'slack',
  configId,
  ...(isDefault === undefined ? {} : { isDefault }),
});

describe('the account a ref reaches (CAN-6226)', () => {
  it('mints acct- ids that are recognised', () => {
    const id = newAccountMcpInstanceConfigId();
    expect(id).toMatch(/^acct-[a-z0-9]{12}$/);
    expect(isAccountMcpInstanceConfigId(id)).toBe(true);
    expect(isAccountMcpInstanceConfigId('acct-')).toBe(false);
    expect(isAccountMcpInstanceConfigId('default')).toBe(false);
  });

  it('picks the flagged default, else the default config, else the only account', () => {
    const a = instance('default', false);
    const b = instance('acct-b', true);
    expect(accountMcpDefaultConnection([a, b], 'slack')).toBe(b);
    expect(
      accountMcpDefaultConnection(
        [instance('default'), instance('acct-b')],
        'slack',
      )?.configId,
    ).toBe('default');
    expect(
      accountMcpDefaultConnection([instance('acct-b')], 'slack')?.configId,
    ).toBe('acct-b');
    // An older cloud with several accounts and no flag: no guess.
    expect(
      accountMcpDefaultConnection(
        [instance('acct-a'), instance('acct-b')],
        'slack',
      ),
    ).toBeUndefined();
  });

  it('in a chat: exact, else the default; an added account never falls back', () => {
    const a = instance('default', false);
    const b = instance('acct-b', true);
    const ref = (configId: string) => ({ serverId: 'slack', configId });
    expect(resolveAccountMcpRef([a, b], ref('default'))).toBe(a);
    expect(resolveAccountMcpRef([a, b], ref('local-x'))).toBe(b);
    expect(resolveAccountMcpRef([a, b], ref('acct-gone'))).toBeUndefined();
    expect(resolveAccountMcpRef([b], ref('acct-gone'))).toBeUndefined();
  });

  it('in an unattended run: exact, else the only account, never a pick among several', () => {
    const a = instance('default', false);
    const b = instance('acct-b', true);
    const ref = { serverId: 'slack', configId: 'local-x' };
    expect(resolveAccountMcpRef([a, b], ref, 'unattended')).toBeUndefined();
    expect(resolveAccountMcpRef([b], ref, 'unattended')).toBe(b);
    expect(
      resolveAccountMcpRef(
        [b],
        { serverId: 'slack', configId: 'acct-gone' },
        'unattended',
      ),
    ).toBeUndefined();
  });

  it("a plugin's server: the account the selection picks for it, else the default (CAN-6232)", () => {
    const a = instance('default', false);
    const b = instance('acct-b', true);
    const pick = (configId: string) => [{ serverId: 'slack', configId }];
    // No pick: the default; unattended, only a sole account.
    expect(resolvePluginAccountMcpServer([a, b], 'slack', [])).toBe(b);
    expect(
      resolvePluginAccountMcpServer([a, b], 'slack', [], 'unattended'),
    ).toBeUndefined();
    expect(resolvePluginAccountMcpServer([a], 'slack', [], 'unattended')).toBe(
      a,
    );
    // A pick of one account: that account, attended or not.
    expect(
      resolvePluginAccountMcpServer([a, b], 'slack', pick('default')),
    ).toBe(a);
    expect(
      resolvePluginAccountMcpServer(
        [a, b],
        'slack',
        pick('default'),
        'unattended',
      ),
    ).toBe(a);
    // A picked account that is gone reaches nothing, never another.
    expect(
      resolvePluginAccountMcpServer([a, b], 'slack', pick('acct-gone')),
    ).toBeUndefined();
    // Picks of two accounts, or of another connector, pick nothing.
    expect(
      resolvePluginAccountMcpServer([a, b], 'slack', [
        ...pick('default'),
        ...pick('acct-b'),
      ]),
    ).toBe(b);
    expect(
      resolvePluginAccountMcpServer([a, b], 'slack', [
        { serverId: 'linear', configId: 'default' },
      ]),
    ).toBe(b);
  });

  it('the cloud reports the flagged row, else the default config, else the oldest as default', () => {
    const row = (
      id: string,
      configId: string,
      minutesAgo: number,
      isDefault = false,
    ) => ({
      id,
      kind: 'CURATED' as const,
      serverKey: 'slack',
      configId,
      isDefault,
      createdAt: new Date(Date.UTC(2026, 10, 13) - minutesAgo * 60_000),
    });
    expect(
      effectiveDefaultIds([row('a', 'default', 1), row('b', 'acct-b', 9)]),
    ).toEqual(new Set(['a']));
    expect(
      effectiveDefaultIds([row('a', 'acct-a', 1), row('b', 'acct-b', 9)]),
    ).toEqual(new Set(['b']));
    expect(
      effectiveDefaultIds([
        row('a', 'default', 1),
        row('b', 'acct-b', 9, true),
      ]),
    ).toEqual(new Set(['b']));
    // A desktop-served row is never an account a person picks between.
    expect(
      effectiveDefaultIds([{ ...row('d', 'd1', 20), kind: 'DESKTOP' }]),
    ).toEqual(new Set());
  });
});

describe('a moved default rebuilds the cloud chat (CAN-6226)', () => {
  const conn = (
    id: string,
    configId: string,
    isDefault: boolean,
    status = 'CONNECTED',
  ) => ({
    id,
    kind: 'CURATED' as const,
    serverKey: 'slack',
    configId,
    status,
    enabled: true,
    isDefault,
  });
  // The plugin's catalog entry, as the cloud catalog fills it.
  const catalog = {
    entries: [
      {
        name: 'Slack tools',
        selectionRef: {
          type: 'marketplace-plugin' as const,
          marketplaceId: 'curated',
          pluginName: 'slack-tools',
        },
        mcpServerRefs: [{ serverId: 'slack', configId: 'default' }],
      },
    ],
  };
  const servers = (
    mcpServerRefs: { serverId: string; configId: string }[],
    withPlugin: boolean,
  ) => {
    const selections: RemoteControlChatTabPluginSelections = {
      collectionIds: [],
      skillRefs: [],
      pluginRefs: withPlugin
        ? [{ marketplaceId: 'curated', pluginName: 'slack-tools' }]
        : [],
      mcpServerRefs,
    };
    return defaultMoveServers(selections, async (pluginOnly) =>
      resolveSelectedMcpServers(
        {
          ...selections,
          pluginRefs: [...pluginOnly.pluginRefs],
          mcpServerRefs: [],
        },
        catalog,
      ),
    );
  };
  const moved = [conn('a', 'default', false), conn('b', 'acct-b', true)];

  it('rebuilds when a plugin-reached account is no longer the default', async () => {
    const plugin = await servers([], true);
    expect(carriesMovedDefault(new Set(['a']), plugin, moved)).toBe(true);
    expect(carriesMovedDefault(new Set(['b']), plugin, moved)).toBe(false);
  });

  it('rebuilds a direct ref with no exact account, but not an exact one', async () => {
    expect(
      carriesMovedDefault(
        new Set(['a']),
        await servers([{ serverId: 'slack', configId: 'local-x' }], false),
        moved,
      ),
    ).toBe(true);
    expect(
      carriesMovedDefault(
        new Set(['a']),
        await servers([{ serverId: 'slack', configId: 'default' }], false),
        moved,
      ),
    ).toBe(false);
  });

  it("sends a plugin's server to the account a direct ref picks (CAN-6232)", async () => {
    const both = await servers(
      [{ serverId: 'slack', configId: 'default' }],
      true,
    );
    expect(both.map((server) => server.via.kind)).toEqual(['direct', 'plugin']);
    // The selection picks A, so the plugin reaches A too, never default B.
    expect(carriesMovedDefault(new Set(['a']), both, moved)).toBe(false);
    expect(carriesMovedDefault(new Set(['a', 'b']), both, moved)).toBe(true);
  });

  it('drops a former default once the new default is carried for a direct ref', async () => {
    const both = await servers(
      [{ serverId: 'slack', configId: 'acct-b' }],
      true,
    );
    // The plugin reached A as the default; B is named. The default moves to B.
    expect(carriesMovedDefault(new Set(['a', 'b']), both, moved)).toBe(true);
    // Rebuilt: only B, which both the ref and the plugin now reach.
    expect(carriesMovedDefault(new Set(['b']), both, moved)).toBe(false);
  });

  it('rebuilds away from the old account even when the new default cannot be used', async () => {
    const unusable = [
      conn('a', 'default', false),
      conn('b', 'acct-b', true, 'REAUTH_REQUIRED'),
    ];
    const plugin = await servers([], true);
    expect(carriesMovedDefault(new Set(['a']), plugin, unusable)).toBe(true);
    // Rebuilt without the server: nothing left to move.
    expect(carriesMovedDefault(new Set(), plugin, unusable)).toBe(false);
    // An exactly named account kept beside an unusable default is up to date.
    expect(
      carriesMovedDefault(
        new Set(['a']),
        await servers([{ serverId: 'slack', configId: 'default' }], true),
        unusable,
      ),
    ).toBe(false);
  });

  it('rebuilds a ref that fell back to the default once its own account returns', async () => {
    // The ref's account was removed, so it fell back to the default B.
    const ref = [{ serverId: 'slack', configId: 'local-x' }];
    const fallback = [conn('b', 'acct-b', true)];
    expect(
      carriesMovedDefault(new Set(['b']), await servers(ref, false), fallback),
    ).toBe(false);
    // Its account is connected again under its config id.
    const back = [conn('a', 'local-x', false), conn('b', 'acct-b', true)];
    expect(
      carriesMovedDefault(new Set(['b']), await servers(ref, false), back),
    ).toBe(true);
    expect(
      carriesMovedDefault(new Set(['a']), await servers(ref, false), back),
    ).toBe(false);
  });

  it('refuses the turn when the rebuild after a move fails', () => {
    const moved = new Set<TurnHazard>(['account_moved']);
    expect(decideTurn(moved, { kind: 'threw' }).kind).toBe('refuse');
    expect(decideTurn(moved, { kind: 'not_staged' }).kind).toBe('refuse');
    expect(decideTurn(moved, { kind: 'staged', hazards: new Set() }).kind).toBe(
      'run',
    );
  });

  it('never rebuilds toward a server the bundle leaves out for another reason', async () => {
    // One connected account, its server left out (say, desktop only): the
    // producer records it as unavailable.
    const one = [conn('a', 'default', false)];
    const plugin = await servers([], true);
    expect(
      carriesMovedDefault(new Set(), plugin, one, new Set(['slack'])),
    ).toBe(false);
    // Even beside an exactly named account, a recorded leave-out settles it.
    expect(
      carriesMovedDefault(
        new Set(['a']),
        await servers([{ serverId: 'slack', configId: 'default' }], true),
        moved,
        new Set(['slack']),
      ),
    ).toBe(false);
  });
});

describe('the catalog lists one row per account (CAN-6227)', () => {
  const connection = (id: string, configId: string, label: string) => ({
    id,
    serverKey: 'slack',
    configId,
    kind: 'CURATED' as const,
    displayName: 'Slack',
    label,
  });
  const base = { serverId: 'slack', configId: 'default', entryName: 'Slack' };

  it('names the account the row reaches and lists every other account', () => {
    expect(
      planCatalogAccountRows(
        [base],
        [
          connection('a', 'default', 'acme'),
          connection('b', 'acct-b', 'globex'),
        ],
      ),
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
    // One account is left as it is.
    expect(
      planCatalogAccountRows([base], [connection('a', 'default', 'acme')]),
    ).toEqual({ renames: [], added: [] });
  });

  it('keeps an account reached through a removed config under its own config', () => {
    const plan = planCatalogAccountRows(
      [base],
      [
        { ...connection('b', 'acct-b', 'globex'), isDefault: true },
        connection('c', 'acct-c', 'initech'),
      ],
    );
    expect(plan.renames).toEqual([
      { index: 0, configName: 'globex', entryName: 'Slack (default account)' },
    ]);
    expect(plan.added.map((row) => row.configId)).toEqual(['acct-b', 'acct-c']);
  });
});

describe('cloud tools and approvals name the account (CAN-6228)', () => {
  const row = (configId: string, label?: string) => ({
    kind: 'CURATED',
    serverKey: 'slack',
    configId,
    label,
    displayName: 'Slack',
  });
  const nameOf = (
    one: ReturnType<typeof row>,
    rows: readonly ReturnType<typeof row>[],
  ): string => accountMcpServerNaming('slack', one, rows).baseName;

  it('names every account of a connector held more than once, by account and config', () => {
    const rows = [row('default', 'acme'), row('acct-b', 'me@globex.com')];
    const [acme, globex] = rows.map((one) => nameOf(one, rows));
    // Only [A-Za-z0-9_-] reach a tool name; a config digest ends each name.
    expect(acme).toMatch(/^slack-acme--[0-9a-f]{6}$/);
    expect(globex).toMatch(/^slack-me-globex-com--[0-9a-f]{6}$/);
    expect(acme).not.toBe(globex);
    expect(cloudAccountForMcpServer(globex ?? '', rows)).toEqual({
      connector: 'Slack',
      account: 'me@globex.com',
    });
  });

  it('keeps a single account named as before, and names no account for it', () => {
    expect(
      accountMcpServerNaming('slack', row('default', 'acme'), [
        row('default', 'acme'),
      ]),
    ).toEqual({ baseName: 'slack', account: undefined });
    expect(
      accountMcpServerNaming('slack', row('acct-b'), [row('acct-b')]),
    ).toEqual({ baseName: 'slack-acct-b', account: undefined });
    expect(
      cloudAccountForMcpServer('slack', [row('default', 'acme')]),
    ).toBeUndefined();
  });

  it('names each account its own however the names read or change', () => {
    // Two non-Latin names leave the same readable text; the digest differs.
    const rows = [row('acct-a', '東京'), row('acct-b', '大阪')];
    const names = rows.map((one) => nameOf(one, rows));
    expect(names[0]).not.toBe(names[1]);
    expect(names.map((name) => cloudAccountForMcpServer(name, rows))).toEqual([
      { connector: 'Slack', account: '東京' },
      { connector: 'Slack', account: '大阪' },
    ]);
    // A name built before two accounts swapped names still finds its own
    // account, under its current name.
    const before = [row('default', 'work'), row('acct-b', 'personal')];
    const workName = nameOf(before[0] ?? row('default'), before);
    const swapped = [row('default', 'old-work'), row('acct-b', 'work')];
    expect(cloudAccountForMcpServer(workName, swapped)).toEqual({
      connector: 'Slack',
      account: 'old-work',
    });
    // An account name with `__` never splits the server from the tool.
    const underscored = [row('acct-c', 'team__ops'), row('acct-d', 'x')];
    const teamName = nameOf(underscored[0] ?? row('acct-c'), underscored);
    expect(teamName).not.toContain('__');
    expect(
      /^mcp__(.+?)__(.+)$/.exec(`mcp__${teamName}__send_message`)?.[1],
    ).toBe(teamName);
    expect(cloudAccountForMcpServer(teamName, underscored)?.account).toBe(
      'team__ops',
    );
    // A name the bundle suffixed for a clash, or with no digest, names none.
    expect(cloudAccountForMcpServer(`${workName}-2`, swapped)).toBeUndefined();
    expect(cloudAccountForMcpServer('slack-work', swapped)).toBeUndefined();
  });
});

describe('a person picks one account per project or chat (CAN-6229)', () => {
  const acme = { serverId: 'slack', configId: 'default' };
  const globex = { serverId: 'slack', configId: 'acct-b' };
  const linear = { serverId: 'linear', configId: 'default' };

  it("adding an account to a project replaces the connector's other accounts there", () => {
    const current = { mcpServerRefs: [acme, linear] };
    expect(
      withMcpServerAccount(current, globex, ['default']).mcpServerRefs,
    ).toEqual([linear, globex]);
    // A connector held once is added beside what is there.
    expect(withMcpServerAccount(current, globex, []).mcpServerRefs).toEqual([
      acme,
      linear,
      globex,
    ]);
    // A stored default ref with no account under that config reaches the
    // default account (acct-a here), so picking acct-b drops it too.
    const aliased = { mcpServerRefs: [acme, linear] };
    expect(
      withMcpServerAccount(aliased, globex, ['acct-a']).mcpServerRefs,
    ).toEqual([linear, globex]);
    // Already the project's account: nothing changes.
    const settled = { mcpServerRefs: [globex] };
    expect(withMcpServerAccount(settled, globex, ['default'])).toBe(settled);
  });

  it('picking an account in a chat unchecks its other accounts', () => {
    const siblings = ['slack/default', 'slack/acct-b'];
    expect([
      ...toggledAccountSelection(
        new Set(['slack/default', 'linear/default']),
        'slack/acct-b',
        siblings,
      ),
    ]).toEqual(['linear/default', 'slack/acct-b']);
    // A saved default ref with no account row is one of the siblings the
    // pickers pass, so picking acct-b clears it too.
    expect([
      ...toggledAccountSelection(new Set(['slack/default']), 'slack/acct-b', [
        'slack/acct-a',
        'slack/acct-b',
        'slack/default',
      ]),
    ]).toEqual(['slack/acct-b']);
    // Unchecking only unchecks.
    expect([
      ...toggledAccountSelection(
        new Set(['slack/acct-b']),
        'slack/acct-b',
        siblings,
      ),
    ]).toEqual([]);
  });
});

describe("an account's panel knows the connector's other accounts (CAN-6229)", () => {
  it('lists every account of the connector for a local account row', () => {
    const accountRow = (configId: string, label: string) => ({
      id: 'slack',
      name: 'Slack',
      description: '',
      type: 'http' as const,
      configs: [{ id: configId, name: label, enabled: true }],
      updatedAt: '2026-11-14T00:00:00.000Z',
      scope: 'account' as const,
      curatedKey: 'slack',
      accountConnection: {
        id: configId,
        serverKey: 'slack',
        configId,
        kind: 'CURATED' as const,
        displayName: 'Slack',
        status: 'CONNECTED' as const,
        routeId: configId,
        enabledTools: null,
        label,
      },
    });
    const rows = [
      accountRow('default', 'acme'),
      accountRow('acct-b', 'globex'),
    ];
    const server = resolveRemoteControlMcpPanelServer(
      {
        id: 'local-mcp:slack/acct-b',
        ref: { type: 'local-mcp', serverId: 'slack', configId: 'acct-b' },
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

describe('a scheduled run asks which account to send as (CAN-6233)', () => {
  const row = (serverKey: string, configId: string, label: string) => ({
    kind: 'CURATED' as const,
    serverKey,
    configId,
    displayName: serverKey === 'slack' ? 'Slack' : 'Linear',
    label,
    isDefault: configId === 'default',
  });
  const connections = [
    row('slack', 'default', 'acme'),
    row('slack', 'acct-globex', 'globex'),
    row('linear', 'default', 'design'),
  ];

  it('asks for each connector held more than once, directly or through a plugin', () => {
    const unchosen = automationSendAsConnectors({
      ownRefs: [{ serverId: 'slack', configId: 'local-x' }],
      connections,
    });
    expect(unchosen).toEqual([
      {
        serverKey: 'slack',
        connector: 'Slack',
        accounts: [
          { configId: 'default', name: 'acme', isDefault: true },
          { configId: 'acct-globex', name: 'globex', isDefault: false },
        ],
        value: null,
      },
    ]);
    expect(
      automationSendAsConnectors({
        ownRefs: [],
        pluginCuratedKeys: ['slack', 'linear'],
        connections,
      }).map((connector) => [connector.serverKey, connector.value]),
    ).toEqual([['slack', null]]);
  });

  it("reads the choice from the automation's refs, then inherited ones", () => {
    const value = (
      ownRefs: { serverId: string; configId: string }[],
      inheritedRefs: { serverId: string; configId: string }[] = [],
    ) =>
      automationSendAsConnectors({ ownRefs, inheritedRefs, connections })[0]
        ?.value;
    expect(value([{ serverId: 'slack', configId: 'acct-globex' }])).toBe(
      'acct-globex',
    );
    // An own pick of the original account, once it is removed, settles
    // nothing either, even beside an inherited pick (CAN-7186).
    expect(
      automationSendAsConnectors({
        ownRefs: [{ serverId: 'slack', configId: 'default' }],
        inheritedRefs: [{ serverId: 'slack', configId: 'acct-globex' }],
        connections: [
          row('slack', 'acct-globex', 'globex'),
          row('slack', 'acct-third', 'third'),
        ],
      })[0]?.value,
    ).toBeNull();
    // Own refs naming two accounts settle nothing (CAN-7186), even beside an
    // inherited pick.
    expect(
      value(
        [
          { serverId: 'slack', configId: 'default' },
          { serverId: 'slack', configId: 'acct-globex' },
        ],
        [{ serverId: 'slack', configId: 'default' }],
      ),
    ).toBeNull();
    expect(value([], [{ serverId: 'slack', configId: 'default' }])).toBe(
      'default',
    );
    // A chosen account that is gone asks again.
    expect(value([{ serverId: 'slack', configId: 'acct-gone' }])).toBeNull();
    // So does a gone added account beside the choice, which a run refuses;
    // a ref naming none of the accounts beside it loads nothing and is fine.
    expect(
      value([
        { serverId: 'slack', configId: 'acct-old' },
        { serverId: 'slack', configId: 'acct-globex' },
      ]),
    ).toBeNull();
    expect(
      value([
        { serverId: 'slack', configId: 'local-x' },
        { serverId: 'slack', configId: 'acct-globex' },
      ]),
    ).toBe('acct-globex');
  });

  it('asks for a connector only a collection brings', () => {
    const collection = (configId: string) =>
      automationSendAsConnectors({
        ownRefs: [],
        collectionRefs: [{ serverId: 'slack', configId }],
        connections,
      }).map((connector) => [connector.serverKey, connector.value]);
    expect(collection('local-x')).toEqual([['slack', null]]);
    expect(collection('acct-globex')).toEqual([['slack', 'acct-globex']]);
    // Two collection refs naming different accounts leave it to the person:
    // both would load, so nothing is chosen until they pick.
    expect(
      automationSendAsConnectors({
        ownRefs: [],
        collectionRefs: [
          { serverId: 'slack', configId: 'default' },
          { serverId: 'slack', configId: 'acct-globex' },
        ],
        connections,
      }).map((connector) => connector.value),
    ).toEqual([null]);
    expect(
      automationSendAsConnectors({
        ownRefs: [{ serverId: 'slack', configId: 'acct-globex' }],
        collectionRefs: [{ serverId: 'slack', configId: 'default' }],
        connections,
      }).map((connector) => connector.value),
    ).toEqual(['acct-globex']);
  });
});

describe('another account asks the provider which account signs in (CAN-6226)', () => {
  const authorize = (
    authorizationEndpoint: string,
    selectAccount?: boolean,
  ): Promise<URL> =>
    buildAuthorizationUrl({
      authorizationEndpoint,
      clientId: 'client',
      redirectUri: 'https://app.example.com/api/mcp-connections/callback',
      resource: 'https://mcp.example.com/mcp',
      state: 'state',
      codeVerifier: 'v'.repeat(43),
      ...(selectAccount === undefined ? {} : { selectAccount }),
    }).then((url) => new URL(url));

  it('lets the person choose for an added account, never for the first', async () => {
    const added = await authorize('https://auth.example.com/authorize', true);
    expect(added.searchParams.get('prompt')).toBe('select_account');
    const first = await authorize('https://auth.example.com/authorize');
    expect(first.searchParams.has('prompt')).toBe(false);
  });

  it("keeps Google's fresh consent beside the choice", async () => {
    const google = await authorize(
      'https://accounts.google.com/o/oauth2/v2/auth',
      true,
    );
    expect(google.searchParams.get('prompt')).toBe('select_account consent');
    expect(google.searchParams.get('access_type')).toBe('offline');
  });

  it('asks again without the chooser for a provider that rejects it (CAN-7198)', async () => {
    const google = await authorize(
      'https://accounts.google.com/o/oauth2/v2/auth',
      true,
    );
    const retried = new URL(
      withoutAccountChooser(google.toString(), 'next-state') ?? '',
    );
    expect(retried.searchParams.get('prompt')).toBe('consent');
    expect(retried.searchParams.get('state')).toBe('next-state');
    for (const kept of ['client_id', 'code_challenge', 'access_type'])
      expect(retried.searchParams.get(kept)).toBe(
        google.searchParams.get(kept),
      );
    const added = await authorize('https://auth.example.com/authorize', true);
    expect(
      new URL(
        withoutAccountChooser(added.toString(), 's') ?? '',
      ).searchParams.has('prompt'),
    ).toBe(false);
    // Only a request that asked for the chooser is asked again, so a retry
    // happens at most once.
    const first = await authorize('https://auth.example.com/authorize');
    expect(withoutAccountChooser(first.toString(), 's')).toBeNull();
    expect(
      withoutAccountChooser(retried.toString(), 'another-state'),
    ).toBeNull();
  });
});
