import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DetectedMcpServerInfo } from '@canopy/execution-engine/types/mcp-servers';
import {
  INSTALLED_ITEM_MARKETPLACE_OWNED_REASON,
  type InstalledItemSnapshot,
} from '@canopy/protocol/installed-items';
import type {
  CoreIntegrationIssueTrackerConnectionConnectResult,
  CoreIntegrationIssueTrackerConnectionsListResult,
} from '@canopy/protocol/canopy-core';
import { buildUnifiedPluginEntries } from '@canopy/ui-app/capability/unifiedPluginEntries';
import { followOpenEntry } from '@/lib/plugins/followOpenEntry';
import { useNavigationStore } from '@/stores/navigationStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { useLoginEnded } from '../../plugins/useLoginEnded';
import {
  ATLASSIAN_MCP_SERVER,
  LINEAR_MCP_SERVER,
} from '../issue-tracker/issue-tracker-agent-access';
import { IssueTrackerConnectedReturn } from '../issue-tracker/IssueTrackerConnectedReturn';
import { JiraTab } from '../JiraTab';
import { LinearTab } from '../LinearTab';

const ACME = 'acme.atlassian.net';
const BETA = 'beta.atlassian.net';

function mcpServer(
  curatedKey: string,
  displayName: string,
  state: Pick<
    DetectedMcpServerInfo,
    'curatedKey' | 'enabled' | 'authStatus' | 'canConnect'
  >,
): DetectedMcpServerInfo {
  return {
    key: `standalone:${curatedKey}-server:default`,
    source: 'standalone',
    serverName: displayName,
    displayName,
    type: 'http',
    serverId: `${curatedKey}-server`,
    configId: 'default',
    curatedKey,
    authStatusLabel: '',
    ...state,
  };
}

const PLUGIN_MARKETPLACE = 'openai-curated';

const TRACKERS = [
  {
    mcp: ATLASSIAN_MCP_SERVER,
    label: 'Jira',
    Tab: JiraTab,
    ownName: 'atlassian-rovo-mcp-server',
    lookalikes: ['jira', 'mcp-atlassian'],
    pluginName: 'atlassian-rovo',
  },
  {
    mcp: LINEAR_MCP_SERVER,
    label: 'Linear',
    Tab: LinearTab,
    ownName: 'linear-app',
    lookalikes: ['linear-notes', 'mcp-linear'],
    pluginName: 'linear',
  },
];
type Tracker = (typeof TRACKERS)[number];

const catalogServer = (
  { mcp }: Tracker,
  authStatus: DetectedMcpServerInfo['authStatus'],
  enabled = true,
): DetectedMcpServerInfo =>
  mcpServer(mcp.curatedKey, mcp.label, {
    enabled,
    authStatus,
    canConnect: true,
  });

function codexPlugin(
  { pluginName }: Tracker,
  authStatus: DetectedMcpServerInfo['authStatus'],
): DetectedMcpServerInfo {
  return {
    key: `plugin:${PLUGIN_MARKETPLACE}:${pluginName}`,
    source: 'plugin',
    serverName: pluginName,
    displayName: pluginName,
    type: 'http',
    marketplaceId: PLUGIN_MARKETPLACE,
    pluginName,
    pluginServerName: pluginName,
    pluginProvider: 'codex',
    enabled: true,
    authStatus,
    authStatusLabel: '',
    canConnect: true,
  };
}

function codexPluginItem(
  { pluginName }: Tracker,
  installed: boolean,
): InstalledItemSnapshot['items'][number] {
  return {
    target: { kind: 'plugin', marketplaceId: PLUGIN_MARKETPLACE, pluginName },
    status: 'available',
    notices: [],
    removable: installed,
    ...(installed ? {} : { reason: INSTALLED_ITEM_MARKETPLACE_OWNED_REASON }),
  };
}

interface AccessCase {
  readonly state: string;
  readonly servers: (tracker: Tracker) => DetectedMcpServerInfo[];
  readonly items?: (tracker: Tracker) => InstalledItemSnapshot['items'];
  readonly says: string;
  readonly opens?: (tracker: Tracker) => string;
  readonly row?: (tracker: Tracker) => string;
}

interface CatalogRead {
  readonly servers: readonly { readonly key: string }[];
}

const catalogPage = ({ mcp }: Tracker): string =>
  `mcp-catalog:${mcp.curatedKey}`;
const serverPage = ({ mcp }: Tracker): string =>
  `mcp-local:${mcp.curatedKey}-server`;
const ownPage = ({ ownName }: Tracker): string => `mcp-local:${ownName}-server`;

const ACCESS_CASES: readonly AccessCase[] = [
  {
    state: 'is not added',
    servers: () => [],
    says: 'Not connected. Add it',
  },
  {
    state: 'waits for its sign-in',
    servers: (tracker) => [catalogServer(tracker, 'not_connected')],
    says: 'Not connected. Log in',
    opens: serverPage,
  },
  {
    state: 'is turned off',
    servers: (tracker) => [catalogServer(tracker, 'connected', false)],
    says: 'turned off',
    opens: serverPage,
  },
  {
    state: 'is signed in',
    servers: (tracker) => [catalogServer(tracker, 'connected')],
    says: 'Connected. Agents can',
    opens: serverPage,
  },
  {
    state: 'was added by hand under its own name',
    servers: ({ ownName }) => [
      mcpServer(ownName, ownName, {
        curatedKey: undefined,
        enabled: true,
        authStatus: 'connected',
        canConnect: true,
      }),
    ],
    says: 'Connected. Agents can',
    opens: ownPage,
    row: ownPage,
  },
  {
    state: 'is not added but servers with similar names run',
    servers: ({ lookalikes }) =>
      lookalikes.map((name) =>
        mcpServer(name, name, {
          curatedKey: undefined,
          enabled: true,
          authStatus: 'unsupported',
          canConnect: false,
        }),
      ),
    says: 'Not connected. Add it',
  },
  {
    state: 'is only a Codex plugin on disk that nobody installed',
    servers: (tracker) => [codexPlugin(tracker, 'not_configured')],
    items: (tracker) => [codexPluginItem(tracker, false)],
    says: 'Not connected. Add it',
  },
  {
    state: 'is a signed-in plugin that Claude can’t use',
    servers: (tracker) => [codexPlugin(tracker, 'connected')],
    items: (tracker) => [codexPluginItem(tracker, true)],
    says: 'Connected for Codex only.',
  },
  {
    state: 'is a plugin that Claude can’t use and waits for its sign-in',
    servers: (tracker) => [codexPlugin(tracker, 'not_connected')],
    items: (tracker) => [codexPluginItem(tracker, true)],
    says: 'Not connected. Add it',
  },
];

const forEachTracker = <Case extends object>(
  cases: readonly Case[],
): (Case & { tracker: Tracker; label: string })[] =>
  TRACKERS.flatMap((tracker) =>
    cases.map((each) => ({ ...each, tracker, label: tracker.label })),
  );

const unanswered = (): Promise<never> => new Promise(() => undefined);

type CustomizeInputs = Parameters<typeof buildUnifiedPluginEntries>[0];

const CUSTOMIZE_UPDATED_AT = '2026-12-01T12:00:00.000Z';

function customizeRows(
  mcpServers: CustomizeInputs['mcpServers'],
  catalogKeys: readonly string[],
): ReturnType<typeof buildUnifiedPluginEntries> {
  return buildUnifiedPluginEntries({
    curatedPlugins: [],
    marketplaces: [],
    installedSkills: [],
    mcpStatuses: [],
    providerConnectors: [],
    mcpServers,
    curatedMcpServers: catalogKeys.map((key, sortOrder) => ({
      key,
      name: key,
      shortDescription: '',
      url: `https://${key}.example.test/mcp`,
      transport: 'http',
      categories: [],
      popular: true,
      sortOrder,
      updatedAt: CUSTOMIZE_UPDATED_AT,
    })),
  });
}

function customizeRowOpenedBy(
  entryId: string,
  servers: readonly DetectedMcpServerInfo[],
): { withCatalog?: string; onceCatalogLoads?: string } {
  const installed: CustomizeInputs['mcpServers'] = servers.map(
    ({ key, serverId = key, serverName, curatedKey, enabled }) => ({
      id: serverId,
      name: serverName,
      description: '',
      type: 'http',
      ...(curatedKey === undefined ? {} : { curatedKey }),
      configs: [{ id: 'default', name: 'Default', enabled }],
      updatedAt: CUSTOMIZE_UPDATED_AT,
    }),
  );
  const rows = customizeRows(installed, ['atlassian', 'linear']);
  const beforeCatalog = followOpenEntry(
    customizeRows(installed, []),
    new Map(),
    entryId,
  );
  return {
    withCatalog: followOpenEntry(rows, new Map(), entryId)?.row.id,
    onceCatalogLoads: followOpenEntry(
      rows,
      new Map(),
      entryId,
      beforeCatalog && {
        rowId: beforeCatalog.row.id,
        listingId: beforeCatalog.listingId,
      },
    )?.row.id,
  };
}

export function registerJiraSettingsSuite(): void {
  describe('Settings → Jira (CAN-11062)', () => {
    const list = jest.fn<
      Promise<CoreIntegrationIssueTrackerConnectionsListResult>,
      [string]
    >();
    const connect = jest.fn<
      Promise<CoreIntegrationIssueTrackerConnectionConnectResult>,
      [unknown]
    >();
    const disconnect = jest.fn();
    let detected: readonly DetectedMcpServerInfo[];
    const readCatalog = jest.fn<Promise<CatalogRead>, []>();
    const readStatuses = jest.fn<Promise<InstalledItemSnapshot>, []>();
    let statusesChanged: () => void;
    let installed: InstalledItemSnapshot;
    const bridges = ['api', 'mcpServers', 'installedItems', 'plugins'] as const;
    let before: readonly (PropertyDescriptor | undefined)[];
    let container: HTMLElement;
    let root: Root;
    let workspace: ReturnType<typeof useWorkspaceContextStore.getState>;

    const byId = (testId: string): HTMLElement | null =>
      document.querySelector(`[data-testid="${testId}"]`);
    const click = async (testId: string): Promise<void> => {
      await act(async () => {
        byId(testId)?.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    const confirmWith = async (label: string): Promise<void> => {
      const button = Array.from(
        byId('settings-jira-disconnect-confirm')?.querySelectorAll('button') ??
          [],
      ).find(({ textContent }) => textContent === label);
      await act(async () => {
        button?.click();
        await Promise.resolve();
      });
    };
    const type = (testId: string, value: string): void => {
      const input = byId(testId);
      if (!(input instanceof HTMLInputElement))
        throw new Error(`${testId} is not an input.`);
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )?.set?.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    const render = async (Tab = JiraTab): Promise<void> => {
      await act(async () => {
        root.render(<Tab />);
        await Promise.resolve();
      });
    };

    const waitForRow = async (testId: string): Promise<void> => {
      for (let turn = 0; turn < 50 && byId(testId) === null; turn += 1)
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
    };

    beforeEach(() => {
      list.mockReset().mockResolvedValue({
        state: 'stored',
        connections: [
          {
            site: ACME,
            linkHost: 'jira.acme.test',
            account: 'ada@example.test',
            state: 'connected',
          },
          {
            site: BETA,
            linkHost: null,
            account: 'ada@example.test',
            state: 'reconnect',
          },
        ],
      });
      connect.mockReset();
      disconnect.mockReset().mockResolvedValue({ remaining: 1 });
      detected = [];
      readCatalog.mockReset().mockResolvedValue({
        servers: TRACKERS.map(({ mcp }) => ({ key: mcp.curatedKey })),
      });
      installed = { items: [] };
      readStatuses
        .mockReset()
        .mockImplementation(() => Promise.resolve(installed));
      statusesChanged = (): void => undefined;
      before = bridges.map((name) =>
        Object.getOwnPropertyDescriptor(window, name),
      );
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: {
          issueTrackerConnections: { list, connect, disconnect },
          loadLinearToken: unanswered,
          loadCanopyCloudAccount: () =>
            Promise.resolve({ status: 'none', account: null }),
          getClaudeAuthStatus: unanswered,
          getCodexAuthStatus: unanswered,
          loadNativeAiCreditsAvailability: unanswered,
          loadPreferences: unanswered,
          onPreferencesChanged: () => (): void => undefined,
        },
      });
      Object.defineProperty(window, 'mcpServers', {
        configurable: true,
        value: {
          onAuthChanged: () => (): void => undefined,
          listCurated: readCatalog,
          refreshCurated: readCatalog,
          loadIndex: () =>
            Promise.resolve({
              version: 1,
              servers: detected.flatMap(
                ({ serverId, serverName, curatedKey }) =>
                  serverId === undefined
                    ? []
                    : [
                        {
                          id: serverId,
                          name: serverName,
                          curatedKey,
                          configs: [{ id: 'default' }],
                        },
                      ],
              ),
            }),
          listDetected: ({
            selections,
          }: {
            selections: {
              mcpServerRefs: readonly { serverId: string }[];
              pluginRefs: readonly { pluginName: string }[];
            };
          }) =>
            Promise.resolve({
              servers: detected.filter(({ serverId, pluginName }) =>
                pluginName === undefined
                  ? selections.mcpServerRefs.some(
                      (ref) => ref.serverId === serverId,
                    )
                  : selections.pluginRefs.some(
                      (ref) => ref.pluginName === pluginName,
                    ),
              ),
            }),
        },
      });
      Object.defineProperty(window, 'installedItems', {
        configurable: true,
        value: {
          listStatus: readStatuses,
          onChanged: (listener: () => void) => {
            statusesChanged = listener;
            return (): void => undefined;
          },
        },
      });
      Object.defineProperty(window, 'plugins', {
        configurable: true,
        value: {
          loadMarketplacesCacheOnly: () =>
            Promise.resolve({
              success: true,
              data: {
                marketplaces: [
                  {
                    id: PLUGIN_MARKETPLACE,
                    plugins: TRACKERS.map(({ pluginName }) => ({
                      name: pluginName,
                      providerSupport: { claude: 'none', codex: 'native' },
                      facets: {},
                    })),
                  },
                ],
              },
            }),
        },
      });
      workspace = useWorkspaceContextStore.getState();
      useWorkspaceContextStore.setState({
        hydrated: true,
        accountEpoch: 1,
        mainAccountEpoch: 1,
      });
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    });
    afterEach(() => {
      act(() => root.unmount());
      container.remove();
      useWorkspaceContextStore.setState(workspace, true);
      bridges.forEach((name, index) => {
        const descriptor = before[index];
        if (descriptor) Object.defineProperty(window, name, descriptor);
        else Reflect.deleteProperty(window, name);
      });
    });

    it('offers Reconnect only on the site whose token Jira refuses, and keeps the form open until a new token works', async () => {
      await render();
      expect(byId(`settings-jira-site-${ACME}`)?.textContent).toContain(
        'jira.acme.testConnected as ada@example.test',
      );
      expect(byId(`settings-jira-site-${ACME}-reconnect`)).toBeNull();
      expect(byId(`settings-jira-site-${BETA}`)?.textContent).toContain(
        'Jira no longer accepts the API token for ada@example.test',
      );

      await click(`settings-jira-site-${BETA}-reconnect`);
      expect(byId('jira-connect-dialog-site')).toBeNull();
      type('jira-connect-dialog-secret', ' first-token ');
      connect.mockResolvedValueOnce({
        status: 'refused',
        reason: 'unauthorized',
      });
      await click('jira-connect-dialog-submit');
      expect(connect).toHaveBeenLastCalledWith({
        providerId: 'jira',
        site: BETA,
        account: 'ada@example.test',
        secret: 'first-token',
      });
      expect(byId('jira-connect-dialog')?.textContent).toContain(
        "Jira didn't accept this email and API token.",
      );

      type('jira-connect-dialog-secret', 'second-token');
      connect.mockResolvedValueOnce({
        status: 'connected',
        site: BETA,
      });
      const reads = list.mock.calls.length;
      await click('jira-connect-dialog-submit');
      expect(byId('jira-connect-dialog')).toBeNull();
      expect(list.mock.calls.length).toBeGreaterThan(reads);
    });

    it('asks before it disconnects, and disconnects only that site', async () => {
      await render();
      await click(`settings-jira-site-${BETA}-more`);
      await click(`settings-jira-site-${BETA}-disconnect`);
      expect(disconnect).not.toHaveBeenCalled();
      await confirmWith('Disconnect');
      expect(disconnect.mock.calls).toEqual([
        [{ providerId: 'jira', site: BETA }],
      ]);
    });

    it('says connections could not be read instead of offering to connect, and can remove them only when they are damaged', async () => {
      list.mockResolvedValue({ state: 'unavailable', connections: [] });
      await render();
      expect(byId('settings-jira')?.textContent).toContain(
        "Couldn't read your Jira connections.",
      );
      expect(byId('settings-jira-connect')).toBeNull();
      expect(byId('settings-jira-remove-saved')).toBeNull();

      act(() => root.unmount());
      root = createRoot(container);
      list.mockResolvedValue({ state: 'unreadable', connections: [] });
      await render();
      expect(byId('settings-jira')?.textContent).toContain(
        "Couldn't read your Jira connections.",
      );
      expect(byId('settings-jira')?.textContent).not.toContain('Not connected');
      expect(byId('settings-jira-connect')).toBeNull();

      list.mockRejectedValueOnce(new Error('daemon restarting'));
      await click('settings-jira-remove-saved');
      expect(disconnect).not.toHaveBeenCalled();
      await confirmWith('Remove');
      expect(disconnect.mock.calls).toEqual([
        [{ providerId: 'jira', site: null }],
      ]);
      expect(byId('settings-jira')?.textContent).toContain(
        "Couldn't read your Jira connections.",
      );
      expect(byId('settings-jira-remove-saved')).toBeNull();
    });

    it.each(forEachTracker(ACCESS_CASES))(
      'shows in $label settings whether agents can use its MCP server when it $state, apart from the other tracker’s, and opens its page (CAN-11064)',
      async ({
        tracker,
        label,
        servers,
        items,
        says,
        opens = catalogPage,
        row: customizeRow = catalogPage,
      }) => {
        const { mcp, Tab } = tracker;
        const testId = `settings-${mcp.settingsSection}-agent-access`;
        installed = { items: items?.(tracker) ?? [] };
        detected = [
          ...TRACKERS.filter((other) => other !== tracker).map((other) =>
            catalogServer(other, 'connected'),
          ),
          ...servers(tracker),
        ];
        const navigation = useNavigationStore.getState();
        const openPluginsNavigation = jest.fn();
        useNavigationStore.setState({ openPluginsNavigation });
        try {
          await render(Tab);
          await waitForRow(`${testId}-status`);
          const row = byId(testId);
          expect(row?.textContent).toContain(mcp.label);
          expect(row?.textContent).toContain(says);
          const usable = says.startsWith('Connected. ');
          const starter = byId(`${testId}-starter`);
          expect(starter?.textContent ?? '').toContain(
            usable ? mcp.starterPrompt : '',
          );
          expect(starter !== null).toBe(usable);
          const connects = !usable && says !== 'turned off';
          await click(`${testId}-open`);
          expect(openPluginsNavigation.mock.calls).toEqual([
            [
              expect.objectContaining({
                kind: 'entry-detail',
                entryId: opens(tracker),
                ...(connects ? { intent: 'connect' } : {}),
                from: {
                  kind: 'settings',
                  section: mcp.settingsSection,
                  label: `${label} settings`,
                  scrollTo: testId,
                  ...(connects ? { onceConnected: mcp.curatedKey } : {}),
                },
              }),
            ],
          ]);
          const customize = customizeRow(tracker);
          expect(customizeRowOpenedBy(opens(tracker), detected)).toEqual({
            withCatalog: customize,
            onceCatalogLoads: customize,
          });
        } finally {
          useNavigationStore.setState(navigation, true);
        }
      },
    );

    it.each(
      forEachTracker<{
        catalog: string;
        read: (tracker: Tracker) => Promise<CatalogRead>;
      }>([
        {
          catalog: 'is empty offline',
          read: (): Promise<CatalogRead> => Promise.resolve({ servers: [] }),
        },
        {
          catalog: 'fails to load',
          read: (): Promise<CatalogRead> =>
            Promise.reject(new Error('catalog failed')),
        },
        {
          catalog: 'has no entry for it',
          read: (tracker): Promise<CatalogRead> =>
            Promise.resolve({
              servers: TRACKERS.filter((other) => other !== tracker).map(
                ({ mcp }) => ({ key: mcp.curatedKey }),
              ),
            }),
        },
      ]),
    )(
      'keeps a person in $label settings with a way to try again when the MCP catalog $catalog, and opens setup once it loads (CAN-11064)',
      async ({ tracker, read }) => {
        const { mcp, Tab } = tracker;
        const testId = `settings-${mcp.settingsSection}-agent-access`;
        const failure = `Couldn't load ${mcp.label} setup.`;
        const working = readCatalog.getMockImplementation();
        const navigation = useNavigationStore.getState();
        const openPluginsNavigation = jest.fn();
        const closeSettings = jest.fn();
        useNavigationStore.setState({ openPluginsNavigation, closeSettings });
        try {
          await render(Tab);
          await waitForRow(`${testId}-status`);
          readCatalog.mockImplementation(() => read(tracker));
          for (const label of ['Set up', 'Try again']) {
            expect(byId(`${testId}-open`)?.textContent).toBe(label);
            await click(`${testId}-open`);
            expect(byId(testId)?.textContent).toContain(failure);
          }
          expect(closeSettings).not.toHaveBeenCalled();
          expect(openPluginsNavigation).not.toHaveBeenCalled();

          readCatalog.mockImplementation(working);
          await click(`${testId}-open`);
          expect(closeSettings).toHaveBeenCalledTimes(1);
          expect(openPluginsNavigation).toHaveBeenCalledWith(
            expect.objectContaining({
              entryId: catalogPage(tracker),
              intent: 'connect',
            }),
          );
          expect(byId(testId)?.textContent).not.toContain(failure);
        } finally {
          useNavigationStore.setState(navigation, true);
        }
      },
    );

    it.each(
      forEachTracker<{
        when: string;
        startsOffline: boolean;
        opens: (tracker: Tracker) => object;
      }>([
        {
          when: 'the connection drops after they open it',
          startsOffline: false,
          opens: (tracker): object => ({
            entryId: catalogPage(tracker),
            intent: 'connect',
          }),
        },
        {
          when: 'the app started offline',
          startsOffline: true,
          opens: ({ mcp }): object => ({
            kind: 'discovery',
            searchQuery: mcp.label,
          }),
        },
      ]),
    )(
      'keeps a person in $label settings with a way to try again while nothing can be read because $when (CAN-11064)',
      async ({ tracker, startsOffline, opens }) => {
        const { mcp, Tab } = tracker;
        const testId = `settings-${mcp.settingsSection}-agent-access`;
        const failure = `Couldn't load ${mcp.label} setup.`;
        const working = readCatalog.getMockImplementation();
        const navigation = useNavigationStore.getState();
        const openPluginsNavigation = jest.fn();
        const closeSettings = jest.fn();
        useNavigationStore.setState({ openPluginsNavigation, closeSettings });
        const goOffline = (): void => {
          readCatalog.mockResolvedValue({ servers: [] });
          readStatuses.mockRejectedValue(new Error('offline'));
        };
        try {
          if (startsOffline) goOffline();
          await render(Tab);
          await waitForRow(
            startsOffline ? `${testId}-open` : `${testId}-status`,
          );
          goOffline();
          await click(`${testId}-open`);
          expect(byId(testId)?.textContent).toContain(failure);
          await act(async () => {
            statusesChanged();
            await new Promise((resolve) => setTimeout(resolve, 0));
          });
          expect(byId(testId)?.textContent).toContain(failure);
          expect(byId(`${testId}-open`)?.textContent).toBe('Try again');
          await click(`${testId}-open`);
          expect(byId(testId)?.textContent).toContain(failure);
          expect(closeSettings).not.toHaveBeenCalled();
          expect(openPluginsNavigation).not.toHaveBeenCalled();

          readCatalog.mockImplementation(working);
          await click(`${testId}-open`);
          expect(closeSettings).toHaveBeenCalledTimes(1);
          expect(openPluginsNavigation).toHaveBeenCalledWith(
            expect.objectContaining(opens(tracker)),
          );
        } finally {
          useNavigationStore.setState(navigation, true);
        }
      },
    );

    it.each(
      forEachTracker([
        { authStatus: 'not_connected', returns: 0 },
        { authStatus: 'connected', returns: 1 },
      ] as const),
    )(
      'takes a person who set up $label from Settings back there only once agents can use it ($authStatus, CAN-11064)',
      async ({ tracker, authStatus, returns }) => {
        detected = [catalogServer(tracker, authStatus)];
        const onConnected = jest.fn();
        const loadIndex = jest.spyOn(window.mcpServers, 'loadIndex');
        await act(async () => {
          root.render(
            <IssueTrackerConnectedReturn
              curatedKey={tracker.mcp.curatedKey}
              onConnected={onConnected}
            />,
          );
          await new Promise((resolve) => setTimeout(resolve, 50));
        });
        expect(loadIndex).toHaveBeenCalled();
        expect(onConnected).toHaveBeenCalledTimes(returns);
      },
    );

    it.each(
      forEachTracker([
        { ended: 'was cancelled', authStatus: 'not_connected', shown: true },
        { ended: 'failed', authStatus: 'error', shown: true },
        {
          ended: 'failed until it worked',
          authStatus: 'connected',
          shown: false,
        },
      ] as const),
    )(
      'says in $label settings that the login $ended only while it isn’t connected, and tries it again in one click (CAN-11064)',
      async ({ tracker, ended, authStatus, shown }) => {
        const { mcp, Tab } = tracker;
        const testId = `settings-${mcp.settingsSection}-agent-access`;
        const reason = `Login ${ended}.`;
        detected = [catalogServer(tracker, authStatus)];
        const navigation = useNavigationStore.getState();
        const openPluginsNavigation = jest.fn();
        useNavigationStore.setState({ openPluginsNavigation });
        try {
          act(() =>
            useNavigationStore.getState().openSettings(mcp.settingsSection, {
              loginEnded: { curatedKey: mcp.curatedKey, reason },
            }),
          );
          await render(Tab);
          await waitForRow(`${testId}-status`);
          expect(byId(testId)?.textContent?.includes(reason)).toBe(shown);
          await click(`${testId}-open`);
          expect(openPluginsNavigation).toHaveBeenCalledWith(
            expect.objectContaining({
              kind: 'entry-detail',
              entryId: serverPage(tracker),
              ...(shown ? { intent: 'connect' } : {}),
            }),
          );
          expect(useNavigationStore.getState().settingsLoginEnded).toBeNull();
        } finally {
          useNavigationStore.setState(navigation, true);
        }
      },
    );

    it.each([
      {
        when: 'an earlier login’s end is still shown',
        steps: [[false, 'old']],
      },
      {
        when: 'a check nobody asked for fails',
        steps: [[true], [false, 'check failed']],
      },
      {
        when: 'setup needs a form before the login',
        steps: ['start', [true], [false]],
      },
      {
        when: 'the new login has not started yet',
        steps: [[false, 'old'], 'start', [false, 'old']],
      },
      {
        when: 'the login ends',
        steps: [[false, 'old'], 'start', [true], [false], [false, 'cancelled']],
        returns: ['cancelled'],
      },
      {
        when: 'the login ends after its setup form',
        steps: ['start', [true], [false], [true], [false, 'failed']],
        returns: ['failed'],
      },
    ] satisfies readonly {
      when: string;
      steps: readonly ('start' | readonly [boolean, string?])[];
      returns?: readonly string[];
    }[])(
      'brings a person back to Settings only when the login they started ends: $when (CAN-11064)',
      ({ steps, returns = [] }) => {
        const onLoginEnded = jest.fn();
        let start = (): void => undefined;
        const Login = ({
          pending = false,
          reason,
        }: {
          pending?: boolean;
          reason?: string;
        }): null => {
          start = useLoginEnded({ pending, reason, onLoginEnded }).start;
          return null;
        };
        act(() => root.render(<Login />));
        for (const step of steps)
          act(() => {
            if (step === 'start') start();
            else root.render(<Login pending={step[0]} reason={step[1]} />);
          });
        expect(onLoginEnded.mock.calls.flat()).toEqual(returns);
      },
    );
  });
}
