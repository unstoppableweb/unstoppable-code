import type { PluginWriteOrigin } from '@canopy/protocol/canopy-core';
import {
  harnessInstallItemKey,
  type HarnessInstallItemRef,
} from '@canopy/protocol/plugins';
import type { InstallBuiltInPluginRequest } from '@canopy/execution-engine/types/plugins';
import { daemonPluginWriteRoute } from '../lib/daemon-plugin-write-route';
import { failClosedOnOutage } from './plugin-write-outage';
import {
  noteDirectPluginAdd,
  releasePluginCompanionLinks,
  resyncHarnessInstallsAfterUpdate,
} from './harness-install-runtime';
import { refreshInvocableInventoryAfterMutation } from './invocable-inventory-service';
import {
  parseRoutedBuiltInInstallResult,
  parseRoutedPluginInstallResult,
} from './routed-plugin-result';
import type * as service from './plugin-service';

interface ImportRequest {
  marketplaceId: string;
  pluginName: string;
  sourceUrl: string;
  remote: boolean;
  revision?: string;
}

function fence({
  marketplaceId,
  pluginName,
}: Pick<ImportRequest, 'marketplaceId' | 'pluginName'>): Extract<
  HarnessInstallItemRef,
  { kind: 'plugin' }
> {
  const item = { kind: 'plugin' as const, marketplaceId, pluginName };
  noteDirectPluginAdd(harnessInstallItemKey(item));
  return item;
}

export async function installImportedPlugin(
  request: ImportRequest,
  inProcess: () => ReturnType<typeof service.installPlugin>,
  origin?: PluginWriteOrigin,
): ReturnType<typeof service.installPlugin> {
  const item = fence(request);
  if (request.revision !== undefined) return inProcess();
  const { marketplaceId, pluginName, sourceUrl, remote } = request;
  const outcome = await daemonPluginWriteRoute.installExternal(
    {
      marketplaceId,
      pluginName,
      sourceUrl,
      remote,
      origin: origin ?? { kind: 'main', strict: remote },
    },
    failClosedOnOutage(origin?.kind === 'window', inProcess),
  );
  if (!outcome.routed) return outcome.result;
  const routed = parseRoutedPluginInstallResult(outcome.result);
  if (routed.success) {
    refreshInvocableInventoryAfterMutation('plugins:install-plugin');
    await releasePluginCompanionLinks(item);
    await resyncHarnessInstallsAfterUpdate({
      plugins: { marketplaceId, name: pluginName },
    });
  }
  return routed;
}

export async function installImportedBuiltIn(
  request: InstallBuiltInPluginRequest,
  inProcess: () => ReturnType<typeof service.installBuiltInPlugin>,
  onInstalled?: () => void,
): ReturnType<typeof service.installBuiltInPlugin> {
  const item = fence(request);
  const { marketplaceId, pluginName, providers } = request;
  const outcome = await daemonPluginWriteRoute.installBuiltIn(
    { marketplaceId, pluginName, providers },
    inProcess,
  );
  if (!outcome.routed) return outcome.result;
  const routed = parseRoutedBuiltInInstallResult(outcome.result);
  if (routed.success) {
    await releasePluginCompanionLinks(item);
    onInstalled?.();
  }
  return routed;
}
