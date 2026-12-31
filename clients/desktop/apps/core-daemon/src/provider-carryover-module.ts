import { join } from 'node:path';
import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import { isLegacyCodexChatPluginMarketplace } from '@canopy/core-runtime/node/catalog/plugin-cache-sources';
import { resolveInheritedCursorRoots } from '@canopy/desktop-shared/node/cursor/inherited-roots';
import {
  summarizeProviderCarryover,
  type CodexPluginListLike,
  type CodexSkillsListLike,
} from '@canopy/desktop-shared/node/cursor/provider-carryover';
import { readPluginCatalogUnobservedAsync } from '@canopy/execution-engine/node/plugins/catalog-read-health';
import {
  CONFIG_PROVIDER_CARRYOVER_ATTENTION_MAX,
  CONFIG_PROVIDER_CARRYOVER_LABEL_MAX,
  CORE_CONFIG_PROVIDER_CARRYOVER_QUERY_DEFINITIONS,
  type ConfigProviderCarryoverGetParams,
  type ConfigProviderCarryoverGetResult,
} from '@canopy/protocol/canopy-core';

export interface DaemonProviderCarryoverCodex {
  listCodexPlugins(): Promise<CodexPluginListLike>;
  listCodexSkills(): Promise<CodexSkillsListLike>;
}

export interface DaemonProviderCarryoverOptions {
  readonly dataRoot: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly codex: () => DaemonProviderCarryoverCodex | undefined;
}

function codexPort(
  options: DaemonProviderCarryoverOptions,
): DaemonProviderCarryoverCodex {
  const codex = options.codex();
  if (!codex) throw new Error('Codex cannot run here.');
  return codex;
}

export function createDaemonProviderCarryoverModule(
  options: DaemonProviderCarryoverOptions,
): RuntimeModule {
  const env = options.environment ?? process.env;
  const inFlight = new Map<
    ConfigProviderCarryoverGetParams['provider'],
    Promise<ConfigProviderCarryoverGetResult>
  >();
  const summarize = async (
    provider: ConfigProviderCarryoverGetParams['provider'],
  ): Promise<ConfigProviderCarryoverGetResult> => {
    const summary = await summarizeProviderCarryover(provider, {
      roots: () => resolveInheritedCursorRoots(env),
      listCodexPlugins: () => codexPort(options).listCodexPlugins(),
      listCodexSkills: () => codexPort(options).listCodexSkills(),
      marketplaces: async () => {
        const health = await readPluginCatalogUnobservedAsync(
          join(options.dataRoot, 'plugins-cache.json'),
        );
        if (health.state !== 'valid') return [];
        return health.data.marketplaces.filter(
          (marketplace) => !isLegacyCodexChatPluginMarketplace(marketplace),
        );
      },
    });
    return {
      ...summary,
      attention: summary.attention
        .slice(0, CONFIG_PROVIDER_CARRYOVER_ATTENTION_MAX)
        .map((label) => label.slice(0, CONFIG_PROVIDER_CARRYOVER_LABEL_MAX)),
    };
  };
  return defineRuntimeModule({
    name: 'core.config.providerCarryover',
    plane: 'core',
    definitions: {
      queries: CORE_CONFIG_PROVIDER_CARRYOVER_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.config.providerCarryover.get': ({
          provider,
        }): Promise<ConfigProviderCarryoverGetResult> => {
          const running = inFlight.get(provider);
          if (running) return running;
          const read = summarize(provider).finally(() =>
            inFlight.delete(provider),
          );
          inFlight.set(provider, read);
          return read;
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
