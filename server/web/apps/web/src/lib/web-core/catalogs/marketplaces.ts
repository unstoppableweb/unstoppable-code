// ---------------------------------------------------------------------------
// Cloud plugin marketplaces on the web core (CAN-6924 B6a).
//
// `core.catalog.marketplace.list`, `.sync` and `.delete` serve what
// `/api/cloud/plugin-marketplaces` serves, through the same service, caller
// context and rollout flag. A sync that fails after claiming its generation
// answers a `failed` result with that generation; the route answers it as a
// 422 whose body carries it. The desktop does not serve them.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CORE_CATALOG_MARKETPLACE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MARKETPLACE_SYNC_SCHEMA_REVISION,
  CORE_CATALOG_MARKETPLACE_QUERY_DEFINITIONS,
  type CatalogMarketplace,
  type CatalogMarketplaceSync,
} from '@canopy/protocol/canopy-core';
import type { CanopyOperationCode } from '@canopy/protocol/canopy-core';
import { parseSecurityAudit } from '@canopy/ui-shared/lib/security-audit';
import { isUuid } from '@/lib/uuid';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreOperation,
  refuse,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';
import { loaderRequest, signedIn } from '@/lib/web-core/catalogs/operations';
import { isCloudPluginMarketplacesEnabled } from '@/lib/feature-flags/plugin-marketplaces';

/** Loaded on first call, as the catalog reads load theirs. */
async function cloud() {
  const [service, request, spec] = await Promise.all([
    import('@/lib/plugin-marketplaces/marketplace-service'),
    import('@/lib/capabilities/cloud-chat-capability-request'),
    import('@/lib/plugin-marketplaces/source-spec'),
  ]);
  return { ...service, ...request, ...spec };
}

type Service = Awaited<ReturnType<typeof cloud>>;
type View = Awaited<ReturnType<Service['listPluginMarketplaces']>>[number];
type SyncResult = Awaited<ReturnType<Service['syncOwnedPluginMarketplace']>>;

/**
 * A signed-in browser, with the route's rollout flag on. A desktop key keeps
 * its own path, `/api/v1`, which only reaches the user's own marketplaces.
 */
const available = async (session: WebCoreSession): Promise<boolean> =>
  session.auth.kind === 'browser' &&
  signedIn(session) &&
  (await isCloudPluginMarketplacesEnabled());

/** The caller the route resolves: the session user under the request's brand. */
async function callerOf(session: WebCoreSession) {
  const { resolveCapabilityProducerContext } = await cloud();
  const context = await resolveCapabilityProducerContext(
    loaderRequest(session, '/api/cloud/plugin-marketplaces', {}),
    session.user,
  );
  if (context === null)
    throw refuse('unauthenticated', 'Sign in to manage marketplaces.');
  if (context instanceof Response)
    throw refuse('capability_unavailable', 'Marketplaces are not served here.');
  return context;
}

const notFound = () =>
  refuse('not_found', 'This marketplace is no longer available.', {
    code: 'core.catalog.marketplaceNotFound',
  });

/** The service's refusal as its typed error; anything else stays internal. */
async function refusal(
  error: unknown,
  invalid?: CanopyOperationCode,
): Promise<never> {
  const { PluginMarketplaceServiceError } = await cloud();
  if (!(error instanceof PluginMarketplaceServiceError)) throw error;
  if (error.status === 404) throw notFound();
  if (error.status === 403)
    throw refuse('permission_denied', error.message, {
      code: 'core.catalog.marketplaceForbidden',
    });
  if (error.status === 400)
    throw refuse('invalid_argument', error.message, {
      ...(invalid === undefined ? {} : { code: invalid }),
    });
  // A concurrent registration of the source that vanished before it was read.
  if (error.status === 409) throw refuse('conflict', error.message);
  if (error.status === 422)
    throw refuse('failed_precondition', error.message, {
      code: 'core.catalog.marketplaceSyncFailed',
    });
  throw error;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (record: Readonly<Record<string, unknown>>, key: string) => {
  const value = record[key];
  return typeof value === 'string' ? value : null;
};

function sourceOf(spec: unknown): CatalogMarketplace['source'] {
  if (!isRecord(spec)) return { type: 'other' };
  const owner = text(spec, 'owner');
  const repo = text(spec, 'repo');
  const url = text(spec, 'url');
  if (spec.type === 'github' && owner && repo)
    return {
      type: 'github',
      owner,
      repo,
      ref: text(spec, 'ref'),
      skill: text(spec, 'skill'),
    };
  if (spec.type === 'url' && url) return { type: 'url', url };
  if (spec.type === 'desktop')
    return { type: 'desktop', deviceLabel: text(spec, 'deviceLabel') ?? '' };
  return { type: 'other' };
}

function ownerOf(owner: View['owner']): CatalogMarketplace['owner'] {
  switch (owner.type) {
    case 'system':
      return { type: 'system' };
    case 'team':
      return {
        type: 'team',
        id: owner.id,
        name: owner.name,
        organization: {
          id: owner.organization.id,
          name: owner.organization.name,
        },
      };
    default:
      return { type: owner.type, id: owner.id, name: owner.name };
  }
}

function authorOf(author: unknown): string | null {
  if (typeof author === 'string') return author;
  return isRecord(author) ? text(author, 'name') : null;
}

const SYNC_STATUS = {
  PENDING: 'pending',
  SYNCED: 'synced',
  ERROR: 'error',
} as const;

function marketplaceOf(view: View): CatalogMarketplace {
  return {
    marketplaceId: view.externalId,
    displayName: view.displayName,
    owner: ownerOf(view.owner),
    source: sourceOf(view.source),
    pinnedRevision: view.pinnedRevision,
    syncStatus: SYNC_STATUS[view.syncStatus],
    lastSyncAt: view.lastSyncAt,
    lastSyncError: view.lastSyncError,
    plugins: view.plugins.map((plugin) => ({
      pluginKey: plugin.pluginKey,
      name: plugin.name,
      description: plugin.description,
      version: plugin.version,
      author: authorOf(plugin.author),
      categories: plugin.categories,
      syncError: plugin.syncError,
      hooksStripped: plugin.hooksStripped,
      mcpOnly: plugin.mcpOnly,
      sourceUrl: plugin.sourceUrl,
      license: plugin.license,
    })),
    actions: { update: view.actions.update, remove: view.actions.remove },
  };
}

/** `audited`: each plugin's audit, which sync serves only at revision 2. */
function syncOf(result: SyncResult, audited: boolean): CatalogMarketplaceSync {
  return {
    status: result.status,
    applied: result.applied,
    revision: result.revision,
    diff: {
      added: result.diff.added,
      removed: result.diff.removed,
      changed: result.diff.changed,
    },
    plugins: result.plugins.map((plugin) => ({
      pluginKey: plugin.pluginKey,
      name: plugin.name,
      description: plugin.description,
      syncError: plugin.syncError,
      hooksStripped: plugin.hooksStripped,
      mcpOnly: plugin.mcpOnly,
      sourceUrl: plugin.sourceUrl,
      license: plugin.license,
      // Advisory: an audit the schema would refuse is dropped, never the
      // committed sync it describes.
      ...(audited
        ? { securityAudit: parseSecurityAudit(plugin.securityAudit) }
        : {}),
    })),
    syncGeneration: result.syncGeneration,
  };
}

const list = defineWebCoreOperation(
  'core.catalog.marketplace.list',
  CORE_CATALOG_MARKETPLACE_QUERY_DEFINITIONS['core.catalog.marketplace.list'],
  async ({ session, params }) => {
    const caller = await callerOf(session);
    const { listPluginMarketplaces } = await cloud();
    // The route's `shareScope` query, which the service reads.
    const query = new URLSearchParams();
    if (params.scope?.kind === 'personal') query.set('shareScope', 'private');
    if (params.scope?.kind === 'organization') {
      query.set('shareScope', 'organization');
      query.set('organizationId', params.scope.organizationId);
    }
    const views = await listPluginMarketplaces(
      caller.user,
      caller.brandExternalId,
      query,
    ).catch((error: unknown) =>
      refusal(error, 'core.catalog.marketplaceInvalid'),
    );
    return { marketplaces: views.map(marketplaceOf) };
  },
  available,
);

const sync = defineWebCoreOperation(
  'core.catalog.marketplace.sync',
  CORE_CATALOG_MARKETPLACE_INSTRUCTION_DEFINITIONS[
    'core.catalog.marketplace.sync'
  ],
  async ({ session, params }) => {
    if (params.mode === 'apply' && params.expectedRevision === null)
      throw refuse(
        'invalid_argument',
        'An apply needs the previewed expectedRevision.',
      );
    if (!isUuid(params.marketplaceId)) throw notFound();
    const caller = await callerOf(session);
    const { syncOwnedPluginMarketplace, PluginMarketplaceServiceError } =
      await cloud();
    try {
      return syncOf(
        await syncOwnedPluginMarketplace(caller.user, params.marketplaceId, {
          confirm: params.mode === 'apply',
          ...(params.expectedRevision === null
            ? {}
            : { expectedRevision: params.expectedRevision }),
        }),
        params.revision === CORE_CATALOG_MARKETPLACE_SYNC_SCHEMA_REVISION,
      );
    } catch (error) {
      // Failed after its claim: the generation is the cleanup's new token.
      if (
        error instanceof PluginMarketplaceServiceError &&
        error.syncGeneration !== undefined
      )
        return {
          status: 'failed' as const,
          syncError: error.message,
          syncGeneration: error.syncGeneration,
        };
      return refusal(error);
    }
  },
  available,
);

const add = defineWebCoreOperation(
  'core.catalog.marketplace.add',
  CORE_CATALOG_MARKETPLACE_INSTRUCTION_DEFINITIONS[
    'core.catalog.marketplace.add'
  ],
  async ({ session, params }) => {
    const {
      addPluginMarketplace,
      parseMarketplaceSourceSpec,
      MarketplaceSourceSpecError,
      PluginMarketplaceServiceError,
    } = await cloud();
    let source: ReturnType<typeof parseMarketplaceSourceSpec>;
    try {
      source = parseMarketplaceSourceSpec(params.source);
    } catch (error) {
      if (!(error instanceof MarketplaceSourceSpecError)) throw error;
      throw refuse('invalid_argument', error.message, {
        code: 'core.catalog.marketplaceInvalid',
      });
    }
    const caller = await callerOf(session);
    try {
      const added = await addPluginMarketplace(caller.user, source);
      return {
        created: added.created,
        marketplace: marketplaceOf(added.marketplace),
        sync: syncOf(added.sync, true),
      };
    } catch (error) {
      // Failed after its claim: the generation is the cleanup's token.
      if (
        error instanceof PluginMarketplaceServiceError &&
        error.syncGeneration !== undefined &&
        error.registration !== undefined
      ) {
        const { created, marketplace } = error.registration;
        return {
          created,
          marketplace: marketplace === null ? null : marketplaceOf(marketplace),
          sync: {
            status: 'failed' as const,
            syncError: error.message,
            syncGeneration: error.syncGeneration,
          },
        };
      }
      return refusal(error, 'core.catalog.marketplaceInvalid');
    }
  },
  available,
);

const remove = defineWebCoreOperation(
  'core.catalog.marketplace.delete',
  CORE_CATALOG_MARKETPLACE_INSTRUCTION_DEFINITIONS[
    'core.catalog.marketplace.delete'
  ],
  async ({ session, params }) => {
    if (!isUuid(params.marketplaceId)) throw notFound();
    const caller = await callerOf(session);
    const { deleteOwnedPluginMarketplace } = await cloud();
    const deleted = await deleteOwnedPluginMarketplace(
      caller.user,
      params.marketplaceId,
      {
        onlyIfStaged: params.staged,
        ...(params.expectedSyncGeneration === null
          ? {}
          : { expectedSyncGeneration: params.expectedSyncGeneration }),
      },
    ).catch(refusal);
    return { marketplaceId: params.marketplaceId, deleted };
  },
  available,
);

/** A result outside its schema fails as `internal` and is never forwarded. */
function checked(operation: WebCoreDomainOperation): WebCoreDomainOperation {
  const { definition } = operation;
  if (!('result' in definition)) return operation;
  return {
    ...operation,
    handle: async (context) => {
      const parsed = definition.result.safeParse(
        await operation.handle(context),
      );
      if (!parsed.success)
        throw refuse('internal', 'The marketplace answer was malformed.', {
          cause: parsed.error,
        });
      return parsed.data;
    },
  };
}

export const WEB_CORE_CATALOG_MARKETPLACE_HANDLERS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  'core.catalog.marketplace.list': checked(list),
  'core.catalog.marketplace.sync': checked(sync),
  'core.catalog.marketplace.add': checked(add),
  'core.catalog.marketplace.delete': checked(remove),
};
