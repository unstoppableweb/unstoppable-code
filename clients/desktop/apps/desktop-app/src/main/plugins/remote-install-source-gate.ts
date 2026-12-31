import { access } from 'node:fs/promises';
import type { IPCResult } from '@canopy/execution-engine/types/pipeline';
import type { PluginInfo } from '@canopy/execution-engine/types/plugins';
import {
  controllerCredentialFreeGitUrl,
  controllerCredentialFreeText,
  controllerCredentialParts,
} from '../remote-control/host/controller-remote-urls';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  manifestSourceUrl,
  remoteInstallCredentialedFailureMessage,
  remoteInstallFailureReason,
  restrictedPluginSourceRefusal,
} from '@canopy/core-runtime/node/catalog/plugin-write-security';
import {
  assertSafeExternalPluginCloneUrl,
  UNRESOLVED_PLUGIN_HOST_MESSAGE,
  UnsafeExternalPluginUrlError,
} from './external-plugin-url';
import {
  sharedKeysNameMarketplace,
  sharedPluginKey,
} from '@canopy/execution-engine/plugin-refs';
import {
  REMOTE_PLUGIN_SOURCE_MISMATCH,
  REMOTE_PLUGIN_SOURCE_REFUSAL,
} from '@canopy/protocol/plugins/remote-install';

export { REMOTE_PLUGIN_SOURCE_MISMATCH, REMOTE_PLUGIN_SOURCE_REFUSAL };
export { marketplacePluginKeys } from '@canopy/execution-engine/plugin-refs';
export { sharedKeysNameMarketplace };

export type PluginSourceInstall = (
  marketplaceId: string,
  pluginName: string,
  sourceUrl: string,
  options?: {
    disableRedirects?: boolean;
    reviewedRevision?: string;
    movesToListing?: boolean;
  },
) => Promise<IPCResult<PluginInfo>>;

export type StoredPluginSource = (
  marketplaceId: string,
  pluginName: string,
) => Promise<string | undefined>;

export function storedPluginSourceUrl(plugin: {
  readonly externalSource?: unknown;
}): string | undefined {
  const source = plugin.externalSource;
  const url = typeof source === 'string' ? source : manifestSourceUrl(source);
  return url === '' ? undefined : url;
}

export async function automaticInstallRefusal(
  sourceUrl: string,
): Promise<string | undefined> {
  try {
    await assertSafeExternalPluginCloneUrl(sourceUrl);
    return undefined;
  } catch (error) {
    if (!(error instanceof UnsafeExternalPluginUrlError)) throw error;
    return error.message === UNRESOLVED_PLUGIN_HOST_MESSAGE
      ? `This plugin isn't installed. ${error.message}`
      : `This plugin isn't installed. ${error.message} To use it anyway, install it from Customize.`;
  }
}

export function strictSourceRefused(error: string | undefined): boolean {
  return (
    error !== undefined &&
    ((error.startsWith(REMOTE_PLUGIN_SOURCE_REFUSAL) &&
      !error.endsWith(UNRESOLVED_PLUGIN_HOST_MESSAGE)) ||
      /returned error: 30[12378]\b/.test(error))
  );
}

export { sharedPluginKey };

type PluginFiles = Partial<
  Pick<
    PluginInfo,
    | 'builtIn'
    | 'curated'
    | 'cachePath'
    | 'provenance'
    | 'sourceChanged'
    | 'facets'
  >
> & { readonly externalSource?: unknown };

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

export async function hasPluginCopy(plugin: PluginFiles): Promise<boolean> {
  return plugin.cachePath !== undefined && (await exists(plugin.cachePath));
}

export async function hasOwnPluginCopy(plugin: PluginFiles): Promise<boolean> {
  const provenance = plugin.facets?.claude?.provenance ?? plugin.provenance;
  return (
    provenance?.remoteSourceRestricted !== true &&
    plugin.sourceChanged !== true &&
    (await hasPluginCopy(plugin))
  );
}

export async function hostedPluginFilesMissing(
  plugin: PluginFiles,
): Promise<boolean> {
  if (plugin.externalSource !== undefined || plugin.builtIn || plugin.curated)
    return false;
  const folders = [plugin.facets?.claude, plugin.facets?.codex].flatMap(
    (facet) => (facet?.installLocation ? [facet.installLocation] : []),
  );
  return (
    folders.length > 0 &&
    !(await Promise.all(folders.map(exists))).includes(true)
  );
}

export async function installPluginForPrincipal(
  request: {
    remote: boolean;
    marketplaceId: string;
    pluginName: string;
    sourceUrl: string;
    revision?: string;
    movesToListing?: boolean;
  },
  install: PluginSourceInstall,
  readStoredSource: StoredPluginSource,
): Promise<IPCResult<PluginInfo>> {
  const { marketplaceId, pluginName, sourceUrl } = request;
  const pin = {
    ...(request.revision !== undefined && {
      reviewedRevision: request.revision,
    }),
    ...(request.movesToListing === true && { movesToListing: true }),
  };
  if (!request.remote)
    return Object.keys(pin).length === 0
      ? install(marketplaceId, pluginName, sourceUrl)
      : install(marketplaceId, pluginName, sourceUrl, pin);
  const stored = await readStoredSource(marketplaceId, pluginName);
  if (
    stored === undefined ||
    (sourceUrl !== '' &&
      sourceUrl !== stored &&
      sourceUrl !== controllerCredentialFreeGitUrl(stored))
  )
    return { success: false, error: REMOTE_PLUGIN_SOURCE_MISMATCH };
  const refusal = await restrictedPluginSourceRefusal(stored);
  if (refusal !== undefined) return { success: false, error: refusal };
  const result = await install(marketplaceId, pluginName, stored, {
    disableRedirects: true,
    ...pin,
  });
  if (result.error === undefined) return result;
  if (controllerCredentialParts(stored).length === 0 && !stored.includes('@'))
    return {
      ...result,
      error: controllerCredentialFreeText(result.error, stored),
    };
  const reason = remoteInstallFailureReason(result.error);
  logMainProcessWarn(
    '[remote-plugin-install] Install from a credentialed source failed',
    {
      marketplaceId,
      pluginName,
      reason,
      error: controllerCredentialFreeText(result.error, stored),
    },
  );
  return {
    ...result,
    error: remoteInstallCredentialedFailureMessage(
      stored,
      reason,
      controllerCredentialFreeGitUrl,
    ),
  };
}
