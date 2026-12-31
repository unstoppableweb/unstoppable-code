import {
  codexContextWindowThreadConfig,
  resolveCodexContextWindowSupport,
  type CodexContextWindowSetting,
  type CodexContextWindowThreadConfig,
} from '@canopy/execution-engine/lib/codex-context-window';
import {
  isCodexSpeedRouteCatalogBacked,
  type CodexSpeedRouteFacts,
} from '@canopy/execution-engine/lib/codex-speed-availability';
import { codexProviderHostPort } from '@canopy/core-runtime/node/agent/providers/codex';

export interface CodexContextWindowResolution {
  config: CodexContextWindowThreadConfig | undefined;
  resolved: boolean;
}

export async function resolveCodexContextWindowConfig(
  setting: CodexContextWindowSetting | undefined,
  route: CodexSpeedRouteFacts,
): Promise<CodexContextWindowResolution> {
  if (
    setting === undefined ||
    setting === 'model-default' ||
    !isCodexSpeedRouteCatalogBacked(route)
  ) {
    return { config: undefined, resolved: true };
  }
  const catalog =
    await codexProviderHostPort().modelGatewayAndRouting.readCodexSpeedCatalog(
      route.routeProfile === 'account-proxy' ? { route: 'account-proxy' } : {},
    );
  const support = resolveCodexContextWindowSupport(catalog, route);
  return {
    config: codexContextWindowThreadConfig(setting, support),
    resolved: support.kind !== 'unavailable' || support.reason !== 'catalog',
  };
}
