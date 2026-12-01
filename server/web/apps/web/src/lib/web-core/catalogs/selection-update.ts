// ---------------------------------------------------------------------------
// Web core catalog selection writes (CAN-4161).
//
// `core.catalog.selection.update` replaces a workspace's default selection
// through `updateWorkspaceSettings`, under the defaults revision
// `core.catalog.selection.get` returns, once per idempotency key. A chat's
// selection changes through `core.chat.update` (CAN-4156), so a chat scope is
// refused here. No materialization is scheduled: each chat rebuilds its bundle
// from the new defaults before its next turn.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CORE_CATALOG_INSTRUCTION_DEFINITIONS,
  type CatalogSelectionUpdateParamsSchema,
} from '@canopy/protocol/canopy-core';
import type {
  RemoteControlChatTabPluginSelections,
  RemoteControlPluginCatalog,
} from '@canopy/protocol/remote-control/shell';
import type { z } from 'zod';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreOperation,
  refuse,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';
import {
  loaded,
  loaderRequest,
  signedIn,
} from '@/lib/web-core/catalogs/operations';

const NAME = 'core.catalog.selection.update';
const definition = CORE_CATALOG_INSTRUCTION_DEFINITIONS[NAME];

type Params = z.output<typeof CatalogSelectionUpdateParamsSchema>;
type Selection = RemoteControlChatTabPluginSelections;
type Refs = Pick<
  Selection,
  'collectionIds' | 'skillRefs' | 'pluginRefs' | 'mcpServerRefs'
>;

/** Loaded on first call, as the catalog reads load theirs. */
async function cloud() {
  const [entries, capabilityCatalog, cloudService, errors, input, store] =
    await Promise.all([
      import('@/lib/web-core/catalogs/entries'),
      import('@/lib/cloud/read-responses/capability-catalog'),
      import('@/lib/cloud/cloud-service'),
      import('@/lib/cloud/cloud-errors'),
      import('@/lib/cloud/workspace-settings-input'),
      import('@/lib/web-core/idempotency'),
    ]);
  return {
    ...entries,
    ...capabilityCatalog,
    ...cloudService,
    CloudWorkspaceDefaultsConflictError:
      errors.CloudWorkspaceDefaultsConflictError,
    WORKSPACE_DEFAULTS_CONFLICT_CODES: errors.WORKSPACE_DEFAULTS_CONFLICT_CODES,
    ...input,
    ...store,
  };
}

const selectionNotFound = () =>
  refuse('not_found', 'The selection was not found.', {
    code: 'core.catalog.selection.notFound',
  });

/**
 * The refs `ids` name, in their order, or the first id that names none. An id
 * resolves against the refs it was built from (the catalog, and what is
 * already selected), never by splitting it: a ref's parts may hold a `/`.
 */
async function selectedRefs(
  ids: readonly string[],
  catalog: RemoteControlPluginCatalog,
  current: Selection | null,
): Promise<Refs | string> {
  const { collectionEntryId, mcpServerEntryId, pluginEntryId, skillEntryId } =
    await cloud();
  const byId = new Map<string, Partial<Refs>>();
  for (const id of [
    ...catalog.collections.map((collection) => collection.id),
    ...(current?.collectionIds ?? []),
  ])
    byId.set(collectionEntryId(id), { collectionIds: [id] });
  for (const { sourceId, skillName } of [
    ...catalog.skills,
    ...(current?.skillRefs ?? []),
  ])
    byId.set(skillEntryId({ sourceId, skillName }), {
      skillRefs: [{ sourceId, skillName }],
    });
  for (const { marketplaceId, pluginName } of [
    ...catalog.plugins,
    ...(current?.pluginRefs ?? []),
  ])
    byId.set(pluginEntryId({ marketplaceId, pluginName }), {
      pluginRefs: [{ marketplaceId, pluginName }],
    });
  for (const { serverId, configId } of [
    ...catalog.mcpServers,
    ...(current?.mcpServerRefs ?? []),
  ])
    byId.set(mcpServerEntryId({ serverId, configId }), {
      mcpServerRefs: [{ serverId, configId }],
    });
  const refs: Required<Refs> = {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
  };
  for (const id of ids) {
    const ref = byId.get(id);
    if (ref === undefined) return id;
    refs.collectionIds.push(...(ref.collectionIds ?? []));
    refs.skillRefs.push(...(ref.skillRefs ?? []));
    refs.pluginRefs.push(...(ref.pluginRefs ?? []));
    refs.mcpServerRefs.push(...(ref.mcpServerRefs ?? []));
  }
  return refs;
}

async function updateWorkspaceSelection(
  session: WebCoreSession,
  workspaceId: string,
  params: Params,
) {
  const {
    CloudNotFoundError,
    CloudWorkspaceDefaultsConflictError,
    getWorkspaceCapabilityDefaults,
    loadCloudCapabilityCatalog,
    parseWorkspaceSettingsPatch,
    selectionEntryIds,
    updateWorkspaceSettings,
    WORKSPACE_DEFAULTS_CONFLICT_CODES,
  } = await cloud();
  try {
    const [current, { catalog }] = await Promise.all([
      getWorkspaceCapabilityDefaults(
        session.user.id,
        workspaceId,
        session.request,
      ),
      loaded(
        loadCloudCapabilityCatalog(
          loaderRequest(session, '/api/cloud/capabilities/catalog', {
            workspaceId,
          }),
        ),
      ),
    ]);
    const refs = await selectedRefs(
      params.selectedItemIds,
      catalog,
      current.defaultPluginSelections,
    );
    if (typeof refs === 'string')
      throw refuse('invalid_argument', `No catalog entry is named ${refs}.`);
    // The same validation the settings route applies; what a ref keeps
    // beyond its ids (auth preferences, pending capabilities) stays.
    const patch = parseWorkspaceSettingsPatch({
      defaultPluginSelections: {
        ...current.defaultPluginSelections,
        ...refs,
      },
      expectedDefaultPluginSelectionsRevision: params.expectedRevision,
    });
    if (!patch.ok) throw refuse('invalid_argument', patch.error);
    const { settings } = await updateWorkspaceSettings(
      session.user.id,
      workspaceId,
      patch.patch,
      { expectedDefaultPluginSelectionsRevision: params.expectedRevision },
    );
    return {
      revision: settings.defaultPluginSelectionsRevision,
      selectedItemIds: selectionEntryIds(settings.defaultPluginSelections),
      materializationOperation: null,
    };
  } catch (error) {
    if (error instanceof CloudNotFoundError) throw selectionNotFound();
    if (error instanceof CloudWorkspaceDefaultsConflictError)
      throw refuse('conflict', error.message, {
        ...(error.code === WORKSPACE_DEFAULTS_CONFLICT_CODES.changed
          ? { code: 'core.catalog.selection.revisionConflict' }
          : {}),
        retry: { kind: 'after_refresh', resource: 'core.catalog.selection' },
      });
    throw error;
  }
}

const selectionUpdate = defineWebCoreOperation(
  NAME,
  definition,
  async ({ session, params }) => {
    if (params.targetId !== undefined && params.targetId !== null)
      throw refuse('invalid_argument', 'Selections have no target here.');
    const { chatId, workspaceId, ...rest } = params.scope;
    if (chatId !== undefined)
      throw refuse(
        'capability_unavailable',
        "A chat's selection changes through core.chat.update.",
      );
    if (Object.keys(rest).length > 0 || workspaceId === undefined)
      throw refuse('invalid_argument', 'Scope a selection by a workspace.');
    const { withIdempotency } = await cloud();
    // shortcut: the selection commits before its replay receipt, so a crash between them turns a same-key retry into the revision guard's conflict (never a second write); write both in one transaction if that refusal is ever seen.
    return withIdempotency(
      session,
      { name: NAME, result: definition.result },
      params._meta.idempotencyKey,
      params,
      () => updateWorkspaceSelection(session, workspaceId, params),
    );
  },
  signedIn,
);

export const WEB_CORE_CATALOG_WRITE_HANDLERS: Readonly<
  Record<string, WebCoreDomainOperation>
> = { [NAME]: selectionUpdate };
