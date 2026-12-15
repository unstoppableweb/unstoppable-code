import { access } from 'node:fs/promises';
import {
  normalizeGitHubRepoRef,
  type ShareablePluginRef,
} from '@canopy/execution-engine/plugin-refs';
import type { IPCResult } from '@canopy/execution-engine/types/pipeline';
import {
  BUILTIN_PLUGIN_MARKETPLACE_ID,
  type PluginInfo,
} from '@canopy/execution-engine/types/plugins';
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
  pluginKey,
  sharedKeysNameMarketplace,
} from '@canopy/execution-engine/plugin-refs';
import {
  REMOTE_PLUGIN_SOURCE_MISMATCH,
  REMOTE_PLUGIN_SOURCE_REFUSAL,
} from '@canopy/protocol/plugins/remote-install';

export { REMOTE_PLUGIN_SOURCE_MISMATCH, REMOTE_PLUGIN_SOURCE_REFUSAL };
export { marketplacePluginKeys } from '@canopy/execution-engine/plugin-refs';
// CAN-10040: moved to execution-engine for the Codex app-server guard.
export { sharedKeysNameMarketplace };

/** The install `plugins:install-plugin` runs, as `plugin-service` exposes it. */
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

/**
 * The source this computer's marketplace cache records for a plugin, or
 * `undefined` when it records none.
 */
export type StoredPluginSource = (
  marketplaceId: string,
  pluginName: string,
) => Promise<string | undefined>;

/**
 * A plugin record's external source URL, stored as its manifest source or as
 * the URL itself.
 */
export function storedPluginSourceUrl(plugin: {
  readonly externalSource?: unknown;
}): string | undefined {
  const source = plugin.externalSource;
  const url = typeof source === 'string' ? source : manifestSourceUrl(source);
  return url === '' ? undefined : url;
}

/**
 * Why a restricted copy may not be cloned from a source, the allowlisted
 * reason a failed install reads as, and the fixed message for a credentialed
 * source all come from the rules the daemon's plugin writes use, so both
 * paths refuse and redact alike (CAN-9911).
 */

/** The same check for an automatic install, in words for the chat. */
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

/**
 * Whether a strict install failed because its source was refused, not
 * because it couldn't be reached (CAN-9968). Git words a refused redirect.
 */
export function strictSourceRefused(error: string | undefined): boolean {
  return (
    error !== undefined &&
    ((error.startsWith(REMOTE_PLUGIN_SOURCE_REFUSAL) &&
      !error.endsWith(UNRESOLVED_PLUGIN_HOST_MESSAGE)) ||
      /returned error: 30[12378]\b/.test(error))
  );
}

/**
 * How the plugin index records a plugin a share named (CAN-9968): by where
 * the ref says it is and its name, never its address, which the marketplace
 * can change. None for a skill, or a ref that names no repository.
 */
export function sharedPluginKey(ref: ShareablePluginRef): string | undefined {
  if (ref.type === 'skill') return undefined;
  if (ref.type === 'codex_plugin')
    return pluginKey('marketplace', ref.marketplace.id, ref.plugin_name);
  if (ref.marketplace.type === 'builtin')
    return pluginKey(
      'marketplace',
      BUILTIN_PLUGIN_MARKETPLACE_ID,
      ref.plugin_name,
    );
  try {
    return pluginKey(
      'github',
      normalizeGitHubRepoRef(ref.marketplace.repo),
      ref.plugin_name,
    );
  } catch {
    return undefined;
  }
}

/** What these read of a marketplace's plugin row. */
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

/** Whether a plugin fetched from its own source has a copy here. */
export async function hasPluginCopy(plugin: PluginFiles): Promise<boolean> {
  return plugin.cachePath !== undefined && (await exists(plugin.cachePath));
}

/**
 * Whether that copy was installed outside a share from the address the
 * marketplace still lists: an import leaves it as it is (CAN-9968).
 */
export async function hasOwnPluginCopy(plugin: PluginFiles): Promise<boolean> {
  const provenance = plugin.facets?.claude?.provenance ?? plugin.provenance;
  return (
    provenance?.remoteSourceRestricted !== true &&
    plugin.sourceChanged !== true &&
    (await hasPluginCopy(plugin))
  );
}

/**
 * Whether a plugin hosted in its marketplace has no files here: the
 * marketplace lists a folder it doesn't have (CAN-9968). A row that names no
 * folder isn't judged; nor is a built-in plugin, which installs its own way.
 */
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

/**
 * Runs a renderer plugin install by who asked for it (CAN-5764). A remote
 * principal (a Remote Control bridge sender) gets the Portal's rule: the source
 * must pass the shared clone URL gate and the clone refuses
 * redirects. The local user keeps any source their own git can reach, such as
 * a private-network forge or an ssh remote.
 *
 * A remote principal only ever sees plugin sources without their credentials
 * (CAN-7082), so the URL it sends picks this computer's own record and is
 * never cloned itself: it must be the stored source, the stored source as
 * a controller sees it, or exactly `''`, which a browser controller always
 * sends (CAN-7442) and which means "the source you have stored". The clone
 * uses the stored source, so an empty URL passes every check a named one
 * does. A failure from a
 * stored source that holds a credential part, or any `@`, reaches the
 * controller only as a fixed message, and its details, scrubbed, are in this
 * computer's log (which can leave the machine in a bug report, so it never
 * holds the raw error); any other failure is scrubbed. A source the record
 * doesn't name is refused, so a new credential only arrives through adding
 * its marketplace.
 */
export async function installPluginForPrincipal(
  request: {
    remote: boolean;
    marketplaceId: string;
    pluginName: string;
    sourceUrl: string;
    /** The commit a shared Bot pinned (CAN-9546): that commit or nothing. */
    revision?: string;
    /** The person's own Install or Update (CAN-10046). */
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
  // An `@` anywhere in the stored source counts as a credential part: a
  // reader that takes userinfo up to the last `@` finds one there.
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
