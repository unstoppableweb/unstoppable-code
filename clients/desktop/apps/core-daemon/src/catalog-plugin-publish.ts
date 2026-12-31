import { randomUUID } from 'node:crypto';
import {
  CatalogHostRefusedError,
  type CatalogHostRefusal,
  type CoreCatalogHost,
} from '@canopy/core-runtime/node/catalog/host';
import { readDaemonPluginsCache } from '@canopy/core-runtime/node/catalog/plugin-read-storage';
import type {
  CloudAccountRequestPort,
  CloudAccountResponse,
} from '@canopy/core-runtime/node/cloud-account/request-port';
import { parseGitHubRepo } from '@canopy/plugin-interop/github-repo';
import {
  pluginEntryId,
  type CatalogPluginsCache,
} from '@canopy/protocol/canopy-core';

/*
 * CAN-9911 S-E3a: `core.catalog.entry.publish` for a plugin without a package,
 * as Electron main's catalog host did it: the plugin's public GitHub
 * marketplace is added to the signed-in account's own cloud marketplaces and
 * its first sync confirmed; nothing else leaves the desktop. Both requests go
 * through the CAN-6997 request port, the confirm pinned to the account and
 * credential generation the add presented.
 */

const PATH = '/api/v1/plugin-marketplaces';

const refused = (refusal: CatalogHostRefusal): CatalogHostRefusedError =>
  new CatalogHostRefusedError(refusal);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A hosted sync answer, or null when it isn't one. */
function readSync(
  value: unknown,
): { status: unknown; revision: string; pluginKeys: string[] } | null {
  if (!isRecord(value)) return null;
  const { status, revision, plugins } = value;
  if (
    !['preview', 'applied', 'revision-mismatch'].includes(String(status)) ||
    typeof revision !== 'string' ||
    !Array.isArray(plugins)
  )
    return null;
  const pluginKeys = plugins.flatMap((plugin: unknown) =>
    isRecord(plugin) && typeof plugin.pluginKey === 'string'
      ? [plugin.pluginKey]
      : [],
  );
  return { status, revision, pluginKeys };
}

/** One POST through the port; a refusal or a non-2xx is main's refusal for it. */
async function post(
  requests: CloudAccountRequestPort,
  path: string,
  body: Record<string, unknown>,
  pin: { expectedAccountId?: string; expectedCredentialGeneration?: number },
): Promise<CloudAccountResponse> {
  const result = await requests
    .request({
      audience: { operation: 'core.catalog.entry.publish', key: randomUUID() },
      method: 'POST',
      path,
      body,
      requireValidated401: true,
      ...pin,
    })
    .catch(() => null);
  if (result?.kind === 'refused' && result.reason === 'account_mismatch')
    throw refused('publish-account-mismatch');
  if (result === null || result.kind === 'refused')
    throw refused('publish-remote-unavailable');
  if (result.status === 409) throw refused('publish-revision-moved');
  if (result.status === 400) throw refused('publish-source-unsupported');
  if (result.status < 200 || result.status > 299)
    throw refused('publish-remote-unavailable');
  return result;
}

/** The daemon's plugin lookup and cloud publish behind `core.catalog.entry.publish`. */
export function createDaemonCatalogPluginPublish(options: {
  readonly dataRoot: string;
  readonly requests: CloudAccountRequestPort;
}): Required<Pick<CoreCatalogHost, 'findPlugin' | 'publishPlugin'>> {
  // An unreadable or legacy cache finds nothing, as main's cache-only load.
  const marketplaces = async (): Promise<
    CatalogPluginsCache['marketplaces']
  > => {
    const read = await readDaemonPluginsCache(options.dataRoot).catch(
      () => null,
    );
    return read?.state === 'valid' ? read.cache.marketplaces : [];
  };
  return {
    findPlugin: async (entryId) => {
      for (const marketplace of await marketplaces()) {
        const { id } = marketplace;
        const prefix = pluginEntryId({ marketplaceId: id, pluginName: '' });
        if (!entryId.startsWith(prefix)) continue;
        // Main's lookup: an exact name, else one case-insensitive match.
        const name = entryId.slice(prefix.length);
        const exact = marketplace.plugins.filter((p) => p.name === name);
        const matches = exact.length
          ? exact
          : marketplace.plugins.filter(
              (p) => p.name.toLowerCase() === name.toLowerCase(),
            );
        const pluginName = matches.length === 1 ? matches[0]?.name : undefined;
        if (pluginName !== undefined)
          return {
            entryId: pluginEntryId({ marketplaceId: id, pluginName }),
            marketplaceId: id,
            pluginName,
            // The publish reads only the ids; this host installs nothing.
            install: 'none',
          };
      }
      return null;
    },
    publishPlugin: async (target, publishOptions) => {
      const marketplace = (await marketplaces()).find(
        ({ id }) => id === target.marketplaceId,
      );
      if (marketplace === undefined) throw refused('plugin-not-found');
      // Only a public GitHub marketplace is a source the cloud can fetch.
      const repository =
        marketplace.builtIn !== true &&
        marketplace.curated !== true &&
        marketplace.sourceType === 'github'
          ? parseGitHubRepo(marketplace.sourceUrl)
          : null;
      if (repository === null) throw refused('publish-source-unsupported');
      const expectedAccountId = publishOptions?.expectedAccountId;
      const added = await post(
        options.requests,
        PATH,
        { source: repository },
        expectedAccountId === undefined ? {} : { expectedAccountId },
      );
      const body = isRecord(added.body) ? added.body : {};
      const marketplaceId = isRecord(body.marketplace)
        ? body.marketplace.externalId
        : undefined;
      let sync = readSync(body.sync);
      if (typeof marketplaceId !== 'string' || sync === null)
        throw refused('publish-remote-unavailable');
      if (sync.status === 'preview') {
        const confirmed = await post(
          options.requests,
          `${PATH}/${encodeURIComponent(marketplaceId)}/sync`,
          { confirm: true, expectedRevision: sync.revision },
          {
            ...(added.accountId !== null && {
              expectedAccountId: added.accountId,
            }),
            expectedCredentialGeneration: added.credentialGeneration,
          },
        );
        sync = isRecord(confirmed.body) ? readSync(confirmed.body.sync) : null;
        if (sync === null) throw refused('publish-remote-unavailable');
      }
      if (sync.status !== 'applied') throw refused('publish-revision-moved');
      const lower = target.pluginName.toLowerCase();
      const pluginKey =
        sync.pluginKeys.find((key) => key === target.pluginName) ??
        sync.pluginKeys.find((key) => key.toLowerCase() === lower);
      if (pluginKey === undefined) throw refused('plugin-not-found');
      return {
        publicationId: marketplaceId,
        remoteEntryId: pluginEntryId({
          marketplaceId: `marketplace:${marketplaceId}`,
          pluginName: pluginKey,
        }),
        revision: sync.revision,
      };
    },
  };
}
