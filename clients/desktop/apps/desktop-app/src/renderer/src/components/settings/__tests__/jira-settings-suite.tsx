import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DetectedMcpServerInfo } from '@canopy/execution-engine/types/mcp-servers';
import type { InstalledItemSnapshot } from '@canopy/protocol/installed-items';
import type {
  CoreIntegrationIssueTrackerConnectionConnectResult,
  CoreIntegrationIssueTrackerConnectionsListResult,
} from '@canopy/protocol/canopy-core';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { buildUnifiedPluginEntries } from '@canopy/ui-app/capability/unifiedPluginEntries';
import { dispatchAppAction } from '@/lib/app-actions/dispatcher';
import { followOpenEntry } from '@/lib/plugins/followOpenEntry';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { JiraTab } from '../JiraTab';
import { resolveSettingsSection } from '../settings-section-resolution';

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
    let installed: InstalledItemSnapshot;
    const bridges = ['api', 'mcpServers', 'installedItems'] as const;
    let before: readonly (PropertyDescriptor | undefined)[];
    let container: HTMLElement;
    let root: Root;

    const byId = (testId: string): HTMLElement | null =>
      document.querySelector(`[data-testid="${testId}"]`);
    const click = async (testId: string): Promise<void> => {
      await act(async () => {
        byId(testId)?.click();
        await Promise.resolve();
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
    const render = async (): Promise<void> => {
      await act(async () => {
        root.render(<JiraTab />);
        await Promise.resolve();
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
      installed = { items: [] };
      before = bridges.map((name) =>
        Object.getOwnPropertyDescriptor(window, name),
      );
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: { issueTrackerConnections: { list, connect, disconnect } },
      });
      Object.defineProperty(window, 'mcpServers', {
        configurable: true,
        value: {
          onAuthChanged: () => (): void => undefined,
          loadIndex: () =>
            Promise.resolve({
              version: 1,
              servers: detected.map(({ serverId, serverName, curatedKey }) => ({
                id: serverId,
                name: serverName,
                curatedKey,
                configs: [{ id: 'default' }],
              })),
            }),
          listDetected: ({
            selections,
          }: {
            selections: { mcpServerRefs: readonly { serverId: string }[] };
          }) =>
            Promise.resolve({
              servers: detected.filter(({ serverId }) =>
                selections.mcpServerRefs.some(
                  (ref) => ref.serverId === serverId,
                ),
              ),
            }),
        },
      });
      Object.defineProperty(window, 'installedItems', {
        configurable: true,
        value: {
          listStatus: () => Promise.resolve(installed),
          onChanged: () => (): void => undefined,
        },
      });
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    });
    afterEach(() => {
      act(() => root.unmount());
      container.remove();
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

    it.each([
      {
        state: 'is not added',
        servers: [],
        says: 'Not connected. Add it',
        opens: 'mcp-catalog:atlassian',
        row: 'mcp-catalog:atlassian',
      },
      {
        state: 'waits for its sign-in',
        servers: [
          mcpServer('atlassian', 'Atlassian Rovo', {
            enabled: true,
            authStatus: 'not_connected',
            canConnect: true,
          }),
        ],
        says: 'Not connected. Log in',
        opens: 'mcp-local:atlassian-server',
        row: 'mcp-catalog:atlassian',
      },
      {
        state: 'is turned off',
        servers: [
          mcpServer('atlassian', 'Atlassian Rovo', {
            enabled: false,
            authStatus: 'connected',
            canConnect: true,
          }),
        ],
        says: 'turned off',
        opens: 'mcp-local:atlassian-server',
        row: 'mcp-catalog:atlassian',
      },
      {
        state: 'is signed in',
        servers: [
          mcpServer('atlassian', 'Atlassian Rovo', {
            enabled: true,
            authStatus: 'connected',
            canConnect: true,
          }),
        ],
        says: 'Connected. Agents can',
        opens: 'mcp-local:atlassian-server',
        row: 'mcp-catalog:atlassian',
      },
      {
        state: 'was added by hand under its own name',
        servers: [
          mcpServer('atlassian-rovo-mcp-server', 'atlassian-rovo-mcp-server', {
            curatedKey: undefined,
            enabled: true,
            authStatus: 'connected',
            canConnect: true,
          }),
        ],
        says: 'Connected. Agents can',
        opens: 'mcp-local:atlassian-rovo-mcp-server-server',
        row: 'mcp-local:atlassian-rovo-mcp-server-server',
      },
      {
        state: 'is not added but other Jira servers run',
        servers: ['jira', 'mcp-atlassian'].map((name) =>
          mcpServer(name, name, {
            curatedKey: undefined,
            enabled: true,
            authStatus: 'unsupported',
            canConnect: false,
          }),
        ),
        says: 'Not connected. Add it',
        opens: 'mcp-catalog:atlassian',
        row: 'mcp-catalog:atlassian',
      },
    ])(
      'shows whether agents can use the Atlassian MCP server when it $state, apart from Linear’s, and opens its page (CAN-11064)',
      async ({ servers, says, opens, row: customizeRow }) => {
        detected = [
          mcpServer('linear', 'Linear', {
            enabled: true,
            authStatus: 'connected',
            canConnect: true,
          }),
          ...servers,
        ];
        const navigation = useNavigationStore.getState();
        const workspace = useWorkspaceContextStore.getState();
        const openPluginsNavigation = jest.fn();
        useNavigationStore.setState({ openPluginsNavigation });
        useWorkspaceContextStore.setState({
          hydrated: true,
          accountEpoch: 1,
          mainAccountEpoch: 1,
        });
        try {
          await render();
          for (
            let turn = 0;
            turn < 50 && byId('settings-jira-agent-access-status') === null;
            turn += 1
          )
            await act(async () => {
              await new Promise((resolve) => setTimeout(resolve, 0));
            });
          const row = byId('settings-jira-agent-access');
          expect(row?.textContent).toContain('Atlassian');
          expect(row?.textContent).toContain(says);
          await click('settings-jira-agent-access-open');
          expect(openPluginsNavigation.mock.calls).toEqual([
            [{ kind: 'entry-detail', entryId: opens }],
          ]);
          expect(customizeRowOpenedBy(opens, detected)).toEqual({
            withCatalog: customizeRow,
            onceCatalogLoads: customizeRow,
          });
        } finally {
          useWorkspaceContextStore.setState(workspace, true);
          useNavigationStore.setState(navigation, true);
        }
      },
    );

    it('keeps the page of the account a person opened in Customize instead of moving to its catalog card (CAN-11064)', () => {
      const server = (
        scope: 'account' | 'device',
      ): CustomizeInputs['mcpServers'][number] => ({
        id: 'atlassian',
        scope,
        name: scope,
        description: '',
        type: 'http',
        curatedKey: 'atlassian',
        configs: [{ id: 'default', name: 'Default', enabled: true }],
        updatedAt: CUSTOMIZE_UPDATED_AT,
      });
      const account = server('account');
      const [page] = customizeRows([account], []);
      const rows = customizeRows([server('device'), account], ['atlassian']);
      expect(rows.map(({ id }) => id)).toEqual(['mcp-catalog:atlassian']);
      expect(
        rows[0]?.integration?.connections.map(({ binding }) => binding),
      ).toEqual(['device', 'account']);
      expect(page?.id).toBe('mcp-local:atlassian/default');
      expect(
        page &&
          followOpenEntry(rows, new Map(), page.id, {
            rowId: page.id,
            listingId: page.id,
          }),
      ).toBeNull();
    });

    it('opens the general page instead while the Jira flag is off', () => {
      const open = (jiraEnabled?: boolean): string =>
        resolveSettingsSection('jira', 'darwin', {
          ...(jiraEnabled === undefined ? {} : { jiraEnabled }),
        });
      expect([open(true), open(false), open()]).toEqual([
        'jira',
        'canopy',
        'canopy',
      ]);
    });

    it('tells an agent Jira settings are not available while the flag is off, and opens them while it is on', async () => {
      const flags = useFeatureFlagsStore.getState();
      const navigation = useNavigationStore.getState();
      const openSettings = jest.fn();
      const open = async (jiraEnabled: boolean): Promise<unknown> => {
        useFeatureFlagsStore.setState({
          isEnabled: (key) =>
            jiraEnabled &&
            key === CLIENT_FEATURE_FLAGS.canopyDesktopIssueTrackerJira.key,
        });
        return dispatchAppAction({
          requestId: `open-jira-settings-${jiraEnabled}`,
          source: 'assistant',
          action: { type: 'navigation.open_settings', section: 'jira' },
        });
      };
      useNavigationStore.setState({ openSettings });
      try {
        await expect(open(false)).resolves.toMatchObject({
          ok: false,
          error: { code: 'surface_unavailable' },
        });
        expect(openSettings).not.toHaveBeenCalled();
        await expect(open(true)).resolves.toMatchObject({ ok: true });
        expect(openSettings.mock.calls).toEqual([['jira']]);
      } finally {
        useFeatureFlagsStore.setState(flags, true);
        useNavigationStore.setState(navigation, true);
      }
    });
  });
}
