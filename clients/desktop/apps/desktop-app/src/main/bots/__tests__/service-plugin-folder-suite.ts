import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginCacheRootPaths } from '@canopy/core-runtime/node/catalog/plugin-cache-paths';
import type {
  MarketplaceInfo,
  PluginsCache,
} from '@canopy/execution-engine/types/plugins';
import type * as CatalogCacheDaemon from '../../__tests__/helpers/catalog-cache-daemon';
import type * as CatalogCacheRoute from '../../lib/daemon-catalog-cache-route';
import type * as ConfigPaths from '../../pipelines/config-paths';
import type * as PluginCatalogStore from '../../plugins/plugin-catalog-store';
import type * as PluginService from '../../plugins/plugin-service';

const BUILT_IN = 'builtin/app';
const CHECKED_AT = '2026-12-12T00:00:00.000Z';
const ROUTE = '../../lib/daemon-catalog-cache-route';
const CONFIG_PATHS = '../../pipelines/config-paths';

export function registerServicePluginFolderSuite(): void {
  describe('the plugin catalog is saved when the installed service has no copy of the app plugin folder (CAN-9907)', () => {
    let home = '';
    let data = '';
    let appPlugins = '';
    let serviceCopy = '';
    let codexHome = '';
    let homeSpy: jest.SpyInstance<string, []>;
    let route: { restore(): void } | undefined;
    const previous = new Map<string, string | undefined>();
    const setEnv = (key: string, value: string | undefined): void => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };

    beforeEach(() => {
      const folder = (name: string): string =>
        realpathSync(mkdtempSync(join(tmpdir(), `c9907-${name}-`)));
      home = folder('home');
      data = folder('data');
      appPlugins = folder('app-plugins');
      serviceCopy = folder('service-plugins');
      codexHome = folder('codex');
      homeSpy = jest.spyOn(os, 'homedir').mockReturnValue(home);
      for (const [key, value] of [
        ['CANOPY_DATA_DIR', data],
        ['CLAUDE_CONFIG_DIR', undefined],
        ['CODEX_HOME', codexHome],
      ] as const) {
        previous.set(key, process.env[key]);
        setEnv(key, value);
      }
      mkdirSync(join(appPlugins, '.claude-plugin'), { recursive: true });
      writeFileSync(
        join(appPlugins, '.claude-plugin', 'marketplace.json'),
        JSON.stringify({
          name: 'app-plugins',
          owner: { name: 'App' },
          plugins: [{ name: 'docs', source: './docs' }],
        }),
      );
      mkdirSync(join(appPlugins, 'docs', '.claude-plugin'), {
        recursive: true,
      });
      writeFileSync(
        join(appPlugins, 'docs', '.claude-plugin', 'plugin.json'),
        JSON.stringify({ name: 'docs', description: 'Docs', version: '1.0.0' }),
      );
    });

    afterEach(() => {
      route?.restore();
      route = undefined;
      jest.dontMock(CONFIG_PATHS);
      homeSpy.mockRestore();
      for (const [key, value] of previous) setEnv(key, value);
      for (const folder of [home, data, appPlugins, serviceCopy, codexHome])
        rmSync(folder, { recursive: true, force: true });
    });

    const appWith = async (
      service: PluginCacheRootPaths,
    ): Promise<{
      store: typeof PluginCatalogStore;
      plugins: typeof PluginService;
    }> => {
      jest.doMock(CONFIG_PATHS, (): typeof ConfigPaths => ({
        ...jest.requireActual<typeof ConfigPaths>(CONFIG_PATHS),
        getBundledPluginsDir: () => appPlugins,
        getBundledClaudePluginMarketplaceManifestPath: () =>
          join(appPlugins, '.claude-plugin', 'marketplace.json'),
        getBundledCodexPluginMarketplaceManifestPath: () =>
          join(appPlugins, '.agents', 'plugins', 'marketplace.json'),
      }));
      const { createDaemonCatalogCacheRoute } =
        jest.requireActual<typeof CatalogCacheRoute>(ROUTE);
      route = jest.replaceProperty(
        jest.requireMock<typeof CatalogCacheRoute>(ROUTE),
        'daemonCatalogCacheRoute',
        createDaemonCatalogCacheRoute({
          platform: 'linux',
          reachable: () => true,
          session: jest
            .requireActual<typeof CatalogCacheDaemon>(
              '../../__tests__/helpers/catalog-cache-daemon',
            )
            .inProcessCatalogCacheSession(service),
        }),
      );
      let loaded:
        | { store: typeof PluginCatalogStore; plugins: typeof PluginService }
        | undefined;
      await jest.isolateModulesAsync(async () => {
        loaded = {
          store: await import('../../plugins/plugin-catalog-store'),
          plugins: jest.requireActual<typeof PluginService>(
            '../../plugins/plugin-service',
          ),
        };
      });
      if (!loaded) throw new Error('The plugin catalog did not load.');
      return loaded;
    };

    const row = (id: string, folder: string, name: string): MarketplaceInfo => {
      const installLocation = join(folder, name);
      const claude = {
        provider: 'claude' as const,
        state: 'valid' as const,
        accepted: true,
        pluginCount: 1,
        lastCheckedAt: CHECKED_AT,
      };
      return {
        id,
        name: id,
        sourceType: 'github',
        sourceUrl: `https://github.com/acme/${name}.git`,
        installLocation,
        pluginCount: 1,
        plugins: [
          {
            name,
            sourcePath: installLocation,
            marketplaceId: id,
            providerSupport: { claude: 'native', codex: 'none' },
            facets: {
              claude: {
                provider: 'claude',
                mode: 'native',
                name,
                installLocation,
                sourcePath: installLocation,
              },
            },
          },
        ],
        providerStatus: {
          claude,
          codex: {
            ...claude,
            provider: 'codex',
            state: 'invalid',
            accepted: false,
            pluginCount: 0,
          },
        },
        validProviders: ['claude'],
      };
    };
    const catalog = (): PluginsCache => ({
      version: 2,
      lastRefreshed: CHECKED_AT,
      marketplaces: [
        row('acme', join(data, 'marketplaces'), 'tool'),
        row(BUILT_IN, appPlugins, 'docs'),
      ],
    });
    const ids = (cache: PluginsCache | undefined): string[] =>
      (cache?.marketplaces ?? []).map(({ id }) => id).sort();
    const file = (): string => join(data, 'plugins-cache.json');
    const saved = (): string[] =>
      ids(JSON.parse(readFileSync(file(), 'utf8')) as PluginsCache);

    it.each(['no plugin folder', 'its own copy'])(
      'saves every other row, and the app still has the built-in one, when the service has %s',
      async (kind) => {
        const { store, plugins } = await appWith({
          home,
          data,
          codexHome,
          ...(kind === 'its own copy' && { bundledPlugins: serviceCopy }),
        });

        const kept = await store.publishPluginCatalog(catalog());

        expect(ids(kept)).toEqual(['acme', BUILT_IN]);
        expect(saved()).toEqual(['acme']);
        expect(readFileSync(file(), 'utf8')).not.toContain(appPlugins);

        const read = await plugins.loadMarketplacesCacheOnly();
        expect(read).toMatchObject({ success: true });
        expect(ids(read.data)).toEqual(['acme', BUILT_IN]);
      },
      60_000,
    );

    it('saves the install records and the catalog together without the built-in row', async () => {
      const { store } = await appWith({ home, data, codexHome });

      const kept = await store.publishPluginCachePair(
        { version: 1, entries: {} },
        catalog(),
      );

      expect(ids(kept.catalog)).toEqual(['acme', BUILT_IN]);
      expect(
        kept.outcomes.map(({ document, state }) => [document, state]),
      ).toEqual([
        ['plugin_cache_index', 'durable'],
        ['plugins_cache', 'durable'],
      ]);
      expect(saved()).toEqual(['acme']);
      expect(existsSync(join(data, 'plugin-cache-index.json'))).toBe(true);
    }, 60_000);

    it('saves the built-in row when both use the same folder', async () => {
      const { store } = await appWith({
        home,
        data,
        codexHome,
        bundledPlugins: appPlugins,
      });
      await store.publishPluginCatalog(catalog());
      expect(saved()).toEqual(['acme', BUILT_IN]);
    }, 60_000);

    it('still refuses a service that uses another data folder, with nothing written', async () => {
      const { store } = await appWith({ home, data: serviceCopy, codexHome });
      await expect(store.publishPluginCatalog(catalog())).rejects.toThrow(
        'The background service uses another data folder.',
      );
      expect(existsSync(file())).toBe(false);
      expect(existsSync(join(serviceCopy, 'plugins-cache.json'))).toBe(false);
    }, 60_000);
  });
}
