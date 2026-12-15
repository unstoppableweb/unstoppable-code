// ---------------------------------------------------------------------------
// Web core catalog and config reads (CAN-4161).
//
// Each read calls the same loader its `/api/cloud` route serves, with the
// connection's own request headers, so both bindings see one policy: org
// model policy, the guest allowlist, workspace owner lanes and connection
// state. No result carries a credential, token or proxy route; per-chat
// selection writes belong to `core.chat.update`, and `core.config.update` is
// not served. Neither are the whole preferences document operations and events
// (`core.config.document.*`, `.legacyClientLocal.get`, `.loadError.acknowledge`,
// CAN-7926): the document is the desktop's own `preferences.json`, so they are
// desktop-only by decision.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CORE_CATALOG_INVOCABLE_QUERY_DEFINITIONS,
  CORE_CATALOG_QUERY_DEFINITIONS,
  CORE_CATALOG_SNAPSHOT_GET_DESKTOP_UPLOADS_REVISION,
  CORE_CATALOG_SNAPSHOT_GET_SERVED_BY_REVISION,
  CORE_CATALOG_SNAPSHOT_GET_COMPATIBILITY_REVISION,
  CORE_CATALOG_SNAPSHOT_GET_PROVIDER_KEY_REVISION,
  CORE_CATALOG_SNAPSHOT_GET_CAPABILITY_CATALOG_REVISION,
  CORE_CONFIG_QUERY_DEFINITIONS,
  CatalogCapabilityCatalogSchema,
  CatalogCloudModelsSchema,
  CoreCloudRecordSchema,
  type CanopyErrorPayload,
  type CanopyWorkspaceScope,
  type CatalogCapabilityCatalog,
  type CatalogCloudModels,
  type CatalogEntry,
} from '@canopy/protocol/canopy-core';
import { CAPABILITY_BUNDLE_MAX_MCP_SERVERS } from '@canopy/protocol/capability-bundle';
import { CLOUD_MODELS_PROVIDER_KEY_PARAM } from '@canopy/protocol/models';
import { shareSessionScope } from '@/lib/session-user-scope';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreOperation,
  WebCoreError,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';

/**
 * The cloud stack, loaded on first call: every web core route reaches this
 * module through `manifest.ts`, and would otherwise load Prisma, auth and the
 * catalog services just to list the operations (as `cloudRoute` does).
 */
async function cloud() {
  const [
    entries,
    capabilityCatalog,
    models,
    routing,
    cloudService,
    overrides,
    bundleLimits,
    workOwner,
    coreFacade,
    invocables,
    desktopUploads,
  ] = await Promise.all([
    import('@/lib/web-core/catalogs/entries'),
    import('@/lib/cloud/read-responses/capability-catalog'),
    import('@/lib/cloud/read-responses/models'),
    import('@/lib/cloud/read-responses/model-routing-availability'),
    import('@/lib/cloud/cloud-service'),
    import('@/lib/capabilities/plugin-selection-overrides'),
    import('@/lib/capabilities/cloud-chat-capabilities'),
    import('@/lib/work-owner/verified-work-owner'),
    import('@/lib/agentic-core/core-facade'),
    import('@/lib/cloud/read-responses/invocables'),
    import('@/lib/web-core/catalogs/desktop-uploads'),
  ]);
  return {
    ...entries,
    ...capabilityCatalog,
    ...models,
    ...routing,
    ...cloudService,
    ...overrides,
    ...bundleLimits,
    ...workOwner,
    ...invocables,
    ...desktopUploads,
    CoreApiError: coreFacade.CoreApiError,
  };
}

const CAPABILITY_KINDS = new Set<CatalogEntry['kind']>([
  'skill',
  'plugin',
  'mcp_server',
  'collection',
]);

/** Signed-in users only; a guest never holds a web core connection anyway. */
export const signedIn = (session: WebCoreSession) => !session.user.isAnonymous;

/** The connection's own request, re-aimed at a loader's `/api/cloud` path. */
export function loaderRequest(
  session: WebCoreSession,
  path: string,
  query: Record<string, string | undefined>,
): Request {
  const url = new URL(path, session.request.url);
  for (const [key, value] of Object.entries(query))
    if (value !== undefined) url.searchParams.set(key, value);
  const request = new Request(url, { headers: session.request.headers });
  // The same caller: a desktop-key connection's verified user carries over.
  shareSessionScope(session.request, request);
  return request;
}

const REFUSAL_KINDS = new Map<number, CanopyErrorPayload['kind']>([
  [400, 'invalid_argument'],
  [401, 'unauthenticated'],
  [403, 'permission_denied'],
  [404, 'not_found'],
]);

/** A loader's refusal as the typed error its call answers with. */
function refusal(
  status: number,
  code?: CanopyErrorPayload['code'],
): WebCoreError {
  const kind =
    REFUSAL_KINDS.get(status) ??
    (status === 429 || status >= 500 ? 'unavailable' : 'internal');
  return new WebCoreError({
    kind,
    message: `The catalog read was refused (${status}).`,
    ...(code === undefined || kind !== 'not_found' ? {} : { code }),
    retry:
      kind === 'unavailable' ? { kind: 'same_request' } : { kind: 'never' },
  });
}

/**
 * A loader's result, its refusals as typed errors: those it returns, and those
 * it throws that `cloudRoute` would answer with a status. Escaping, they would
 * fail the whole connection rather than this call.
 */
export async function loaded<T>(
  read: Promise<T | Response>,
  code?: CanopyErrorPayload['code'],
): Promise<T> {
  const { CloudNotFoundError, CoreApiError, WorkOwnerRefusedError } =
    await cloud();
  let result: T | Response;
  try {
    result = await read;
  } catch (error) {
    // A Core outage or rate limit answers `unavailable`, to retry as sent.
    if (error instanceof WorkOwnerRefusedError || error instanceof CoreApiError)
      throw refusal(error.status, code);
    if (error instanceof CloudNotFoundError) throw refusal(404, code);
    throw error;
  }
  if (result instanceof Response) throw refusal(result.status, code);
  return result;
}

function invalid(message: string): WebCoreError {
  return new WebCoreError({
    kind: 'invalid_argument',
    message,
    retry: { kind: 'never' },
  });
}

/** Only a workspace or an organization scopes a hosted catalog read. */
function hostedScope(scope: CanopyWorkspaceScope | undefined): {
  workspaceId?: string;
  organizationId?: string;
} {
  const { workspaceId, organizationId, ...rest } = scope ?? {};
  if (Object.keys(rest).length > 0)
    throw invalid('Scope a catalog read by a workspace or an organization.');
  return { workspaceId, organizationId };
}

async function capabilityCatalogEntries(
  session: WebCoreSession,
  workspaceId: string | undefined,
  at: string,
  options: { readonly servedBy: boolean; readonly compatibility?: boolean },
) {
  const { loadCloudCapabilityCatalog, capabilityEntries } = await cloud();
  const response = await loaded(
    loadCloudCapabilityCatalog(
      loaderRequest(session, '/api/cloud/capabilities/catalog', {
        workspaceId,
      }),
    ),
  );
  return {
    entries: capabilityEntries(response.catalog, at, options),
    response,
  };
}

const snapshotGet = defineWebCoreOperation(
  'core.catalog.snapshot.get',
  CORE_CATALOG_QUERY_DEFINITIONS['core.catalog.snapshot.get'],
  async ({ session, params }) => {
    const scope = hostedScope(params.scope);
    // An empty `kinds` asks for every kind.
    const wants = (kind: CatalogEntry['kind']) =>
      params.kinds.length === 0 || params.kinds.includes(kind);
    const at = new Date().toISOString();
    const entries: CatalogEntry[] = [];
    const { loadCloudModels, modelEntries, contentRevision } = await cloud();
    let cloudModels: CatalogCloudModels | undefined;
    if (wants('model')) {
      // Revision 6: the caller's own-key `byok/` rows; an older reader would
      // show one as an ordinary credits model.
      const providerKeyModels =
        (params.revision ?? 0) >=
        CORE_CATALOG_SNAPSHOT_GET_PROVIDER_KEY_REVISION;
      const models = await loaded(
        loadCloudModels(
          loaderRequest(session, '/api/cloud/models', {
            ...scope,
            ...(providerKeyModels
              ? { [CLOUD_MODELS_PROVIDER_KEY_PARAM]: '1' }
              : {}),
          }),
        ),
      );
      entries.push(...modelEntries(models, at));
      // Revision 2 (CAN-6093): the route's body, as it serializes it.
      if (params.revision !== undefined)
        cloudModels = CatalogCloudModelsSchema.parse(
          JSON.parse(JSON.stringify(models)),
        );
    }
    // Revision 4 (CAN-6725): the plugins the calling desktop uploaded.
    const uploads =
      (params.revision ?? 0) >=
      CORE_CATALOG_SNAPSHOT_GET_DESKTOP_UPLOADS_REVISION
        ? await (await cloud()).readThisDesktopUploads(session)
        : null;
    let capabilityCatalog: CatalogCapabilityCatalog | undefined;
    if ([...CAPABILITY_KINDS].some(wants)) {
      if (scope.organizationId !== undefined && scope.workspaceId === undefined)
        throw invalid('Capabilities are scoped by a workspace.');
      const read = await capabilityCatalogEntries(
        session,
        scope.workspaceId,
        at,
        {
          servedBy:
            (params.revision ?? 0) >=
            CORE_CATALOG_SNAPSHOT_GET_SERVED_BY_REVISION,
          // Revision 5 (CAN-6807): derived harness compatibility.
          compatibility:
            (params.revision ?? 0) >=
            CORE_CATALOG_SNAPSHOT_GET_COMPATIBILITY_REVISION,
        },
      );
      // Revision 7 (CAN-6924): the route's body, as it serializes it.
      if (
        (params.revision ?? 0) >=
        CORE_CATALOG_SNAPSHOT_GET_CAPABILITY_CATALOG_REVISION
      )
        capabilityCatalog = CatalogCapabilityCatalogSchema.parse(
          JSON.parse(JSON.stringify(read.response)),
        );
      const capabilities = read.entries.filter((entry) => wants(entry.kind));
      entries.push(
        ...(uploads === null
          ? capabilities
          : (await cloud()).markThisDesktopUploads(capabilities, uploads)),
      );
    }
    const served = params.includeUnavailable
      ? entries
      : entries.filter((entry) => entry.availability === 'available');
    // Without the read's time, so an unchanged catalog keeps its revision.
    const untimed = served.map((entry) => ({
      ...entry,
      createdAt: '',
      updatedAt: '',
    }));
    return {
      // Revision 7's catalog changes the revision too; earlier ones hash as before.
      revision: contentRevision(
        capabilityCatalog === undefined
          ? untimed
          : { entries: untimed, capabilityCatalog },
      ),
      entries: served,
      generatedAt: at,
      ...(cloudModels === undefined ? {} : { cloudModels }),
      ...(capabilityCatalog === undefined ? {} : { capabilityCatalog }),
      ...(uploads === null ? {} : { thisDesktopUploads: true as const }),
    };
  },
  signedIn,
);

// The invocables routes' own readers, so both bindings read one inventory.
const invocablesList = defineWebCoreOperation(
  'core.catalog.invocables.list',
  CORE_CATALOG_INVOCABLE_QUERY_DEFINITIONS['core.catalog.invocables.list'],
  async ({ session, params }) => {
    const { loadCloudChatInvocables, loadCloudWorkspaceInvocables } =
      await cloud();
    const { modelDefinitionId } = params;
    if ('chatId' in params) {
      const path = `/api/cloud/chats/${encodeURIComponent(params.chatId)}/invocables`;
      const rows = await loaded(
        loadCloudChatInvocables(
          loaderRequest(session, path, { modelDefinitionId }),
          params.chatId,
        ),
      );
      return { rows };
    }
    const path = `/api/cloud/workspaces/${encodeURIComponent(params.workspaceId)}/invocables`;
    const { rows, defaultPluginSelections } = await loaded(
      loadCloudWorkspaceInvocables(
        loaderRequest(session, path, {
          modelDefinitionId,
          pluginSelections:
            params.pluginSelections === undefined
              ? undefined
              : JSON.stringify(params.pluginSelections),
        }),
        params.workspaceId,
      ),
    );
    return {
      rows,
      // As the route serializes it.
      defaultPluginSelections:
        defaultPluginSelections === null
          ? null
          : CoreCloudRecordSchema.parse(
              JSON.parse(JSON.stringify(defaultPluginSelections)),
            ),
    };
  },
  signedIn,
);

const selectionNotFound = () =>
  new WebCoreError({
    kind: 'not_found',
    message: 'The selection was not found.',
    code: 'core.catalog.selection.notFound',
    retry: { kind: 'never' },
  });

interface SelectionRead {
  readonly selected: string[];
  readonly revision: number;
  /** Whose catalog decides what the selection can offer. */
  readonly catalogWorkspaceId: string;
  /** A chat's: the stamp of the defaults `selected` used (CAN-9977). */
  readonly defaultsRevision?: string;
}

async function chatSelection(
  session: WebCoreSession,
  chatId: string,
): Promise<SelectionRead> {
  const {
    contentRevision,
    effectivePluginSelections,
    getOwnedChat,
    pluginDefaultsRevision,
    selectionEntryIds,
  } = await cloud();
  const chat = await getOwnedChat(session.user.id, chatId);
  if (chat === null) throw selectionNotFound();
  // What the chat inherits: its organization's defaults and its workspace's
  // own, as `getOwnedChat` composes them (CAN-6237).
  const defaults = chat.workspaceDefaultPluginSelections;
  // shortcut: a chat that predates overrides reads as its workspace's
  // defaults until its next bundle normalizes them; read the bundle's
  // provenance if that gap matters to a client.
  const selected = selectionEntryIds(
    chat.pluginSelectionOverrides
      ? effectivePluginSelections(defaults, chat.pluginSelectionOverrides)
      : defaults,
  );
  return {
    selected,
    // The selection too: a guarded override write during an unresolved
    // handoff changes it without moving either counter.
    revision: contentRevision({
      chat: chat.capabilityBundleStateVersion,
      defaults: chat.workspaceDefaultPluginSelectionsRevision ?? 0,
      // The owner organization's defaults are part of the set (CAN-6237);
      // a chat without them keeps the revision it had.
      ...(chat.organizationDefaults == null
        ? {}
        : { organizationDefaults: chat.organizationDefaults.revision }),
      selected: [...selected].sort(),
    }),
    catalogWorkspaceId: chat.workspaceId,
    defaultsRevision: pluginDefaultsRevision(
      chat.workspaceDefaultPluginSelectionsRevision ?? 0,
      chat.organizationDefaults,
    ),
  };
}

async function workspaceSelection(
  session: WebCoreSession,
  workspaceId: string | undefined,
): Promise<SelectionRead> {
  const {
    CloudNotFoundError,
    getWorkspaceCapabilityDefaults,
    selectionEntryIds,
  } = await cloud();
  if (workspaceId === undefined) throw selectionNotFound();
  try {
    const defaults = await getWorkspaceCapabilityDefaults(
      session.user.id,
      workspaceId,
      session.request,
    );
    return {
      selected: selectionEntryIds(defaults.defaultPluginSelections),
      revision: defaults.defaultPluginSelectionsRevision,
      catalogWorkspaceId: workspaceId,
    };
  } catch (error) {
    if (error instanceof CloudNotFoundError) throw selectionNotFound();
    throw error;
  }
}

const selectionGet = defineWebCoreOperation(
  'core.catalog.selection.get',
  CORE_CATALOG_QUERY_DEFINITIONS['core.catalog.selection.get'],
  async ({ session, params }) => {
    if (params.targetId !== undefined && params.targetId !== null)
      throw invalid('Selections have no target here.');
    const { chatId, workspaceId, ...rest } = params.scope;
    if (
      Object.keys(rest).length > 0 ||
      (chatId === undefined) === (workspaceId === undefined)
    )
      throw invalid('Scope a selection by a chat or a workspace.');
    const { selected, revision, catalogWorkspaceId, defaultsRevision } =
      chatId === undefined
        ? await workspaceSelection(session, workspaceId)
        : await chatSelection(session, chatId);
    // What the workspace's catalog cannot offer, its bundle drops.
    const offered = new Set(
      (
        await capabilityCatalogEntries(
          session,
          catalogWorkspaceId,
          new Date().toISOString(),
          { servedBy: false },
        )
      ).entries
        .filter((entry) => entry.availability === 'available')
        .map((entry) => entry.entryId),
    );
    return {
      revision,
      selectedItemIds: selected,
      unavailableItemIds: selected.filter((id) => !offered.has(id)),
      ...(defaultsRevision === undefined ? {} : { defaultsRevision }),
    };
  },
  signedIn,
);

/** The one config namespace served: what a new chat starts from. */
export const CHAT_DEFAULTS_NAMESPACE = 'chat.defaults';

const configGet = defineWebCoreOperation(
  'core.config.get',
  CORE_CONFIG_QUERY_DEFINITIONS['core.config.get'],
  async ({ session, params }) => {
    if (params.namespace !== CHAT_DEFAULTS_NAMESPACE)
      throw new WebCoreError({
        kind: 'not_found',
        message: `The ${params.namespace} namespace is not served.`,
        code: 'core.config.notFound',
        retry: { kind: 'never' },
      });
    const scope = hostedScope(params.scope);
    const {
      contentRevision,
      loadCloudModels,
      loadModelRoutingAvailability,
      MAX_CAPABILITY_BUNDLE_BYTES,
    } = await cloud();
    const [models, auto] = await Promise.all([
      loaded(
        loadCloudModels(loaderRequest(session, '/api/cloud/models', scope)),
        'core.config.notFound',
      ),
      loaded(
        loadModelRoutingAvailability(
          loaderRequest(session, '/api/cloud/model-routing-availability', {}),
        ),
      ),
    ]);
    const value = {
      models: {
        defaultModelId: models.defaultModelId,
        defaultModelBlocked: models.defaultModelBlocked,
        defaultModelFallbackId: models.defaultModelFallbackId ?? null,
        modelLibrary: models.modelLibrary ?? null,
      },
      routing: { auto },
      limits: {
        capabilityBundleBytes: MAX_CAPABILITY_BUNDLE_BYTES,
        mcpServers: CAPABILITY_BUNDLE_MAX_MCP_SERVERS,
      },
    };
    return {
      namespace: CHAT_DEFAULTS_NAMESPACE,
      scope: params.scope ?? {},
      revision: contentRevision(value),
      value,
      // An enforcing organization's policy decides the default model.
      enforcedPaths:
        models.defaultModelBlocked ||
        models.defaultModelFallbackId !== undefined
          ? ['models.defaultModelId']
          : [],
    };
  },
  signedIn,
);

export const WEB_CORE_CATALOG_HANDLERS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  'core.catalog.snapshot.get': snapshotGet,
  'core.catalog.selection.get': selectionGet,
  'core.catalog.invocables.list': invocablesList,
  'core.config.get': configGet,
};
