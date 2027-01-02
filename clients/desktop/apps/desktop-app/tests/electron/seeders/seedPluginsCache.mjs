import path from 'node:path';
import { writeJson } from './fsHelpers.mjs';

const ISO = '2026-06-17T00:00:00.000Z';

const EMPTY_DETAILS = {
  skills: [],
  agents: [],
  commands: [],
  hooks: [],
  mcpServers: [],
  lspServers: [],
  hasReadme: false,
};

function externalNeedsInstall(name) {
  return {
    name,
    description: `${name} (external)`,
    sourcePath: '',
    marketplaceId: 'demo/market',
    details: null,
    externalSource: {
      source: 'github',
      url: `https://example.com/${name}.git`,
    },
    providerSupport: { claude: 'native', codex: 'none' },
    facets: {},
  };
}

function externalInstalled(name, cachePath = `/tmp/${name}`) {
  return {
    name,
    description: `${name} (installed)`,
    sourcePath: '',
    marketplaceId: 'demo/market',
    details: EMPTY_DETAILS,
    externalSource: {
      source: 'github',
      url: `https://example.com/${name}.git`,
    },
    cachePath,
    cachedAt: ISO,
    providerSupport: { claude: 'native', codex: 'none' },
    facets: {},
  };
}

function inlinePlugin(name) {
  return {
    name,
    description: `${name} (inline)`,
    sourcePath: `plugins/${name}`,
    marketplaceId: 'demo/market',
    details: EMPTY_DETAILS,
    providerSupport: { claude: 'native', codex: 'none' },
    facets: {},
  };
}

export function seedPluginsCache(options) {
  const {
    userDataDir,
    installedPluginCachePaths = {},
    additionalPlugins = [],
    builtInPlugins = [],
  } = options ?? {};
  if (!userDataDir) {
    throw new Error('seedPluginsCache requires userDataDir');
  }
  const plugins = [
    externalNeedsInstall('alpha-tool'),
    externalNeedsInstall('beta-tool'),
    externalInstalled('gamma-tool', installedPluginCachePaths['gamma-tool']),
    inlinePlugin('delta-tool'),
    ...additionalPlugins.map((extra) => ({
      ...inlinePlugin(extra.name),
      ...extra,
    })),
  ];
  const cache = {
    version: 2,
    lastRefreshed: ISO,
    lastProviderRefreshAt: ISO,
    marketplaces: [
      {
        id: 'demo/market',
        name: 'Demo Market',
        description: 'Seeded marketplace',
        sourceType: 'github',
        sourceUrl: 'https://github.invalid/demo/market',
        installLocation: '/tmp/demo-market',
        lastUpdated: ISO,
        pluginCount: plugins.length,
        plugins,
        providerStatus: {
          claude: {
            provider: 'claude',
            state: 'valid',
            accepted: true,
            pluginCount: plugins.length,
            lastCheckedAt: ISO,
          },
          codex: {
            provider: 'codex',
            state: 'invalid',
            accepted: false,
            pluginCount: 0,
            lastCheckedAt: ISO,
          },
        },
        validProviders: ['claude'],
      },
      ...(builtInPlugins.length === 0
        ? []
        : [
            {
              id: 'builtin/app',
              name: 'Built-in',
              description: 'Plugins bundled with the app',
              sourceType: 'builtin',
              sourceUrl: 'builtin:app',
              builtIn: true,
              installLocation: '/tmp/builtin-app',
              lastUpdated: ISO,
              pluginCount: builtInPlugins.length,
              plugins: builtInPlugins.map((extra) => ({
                ...inlinePlugin(extra.name),
                ...extra,
                marketplaceId: 'builtin/app',
              })),
              providerStatus: {
                claude: {
                  provider: 'claude',
                  state: 'valid',
                  accepted: true,
                  pluginCount: builtInPlugins.length,
                  lastCheckedAt: ISO,
                },
                codex: {
                  provider: 'codex',
                  state: 'invalid',
                  accepted: false,
                  pluginCount: 0,
                  lastCheckedAt: ISO,
                },
              },
              validProviders: ['claude'],
            },
          ]),
    ],
  };
  const cacheFilePath = path.join(userDataDir, 'plugins-cache.json');
  writeJson(cacheFilePath, cache);
  return { cacheFilePath };
}
