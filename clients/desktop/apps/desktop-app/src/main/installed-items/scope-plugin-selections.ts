import type {
  ChatTabPluginSelections,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import {
  accountPickedOver,
  chatSurfaceUsesGlobalPluginDefaults,
  globalLayerForConnectorScope,
  unionPluginSelections,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { withOnlyAllowedOrganizationRefs } from '@canopy/desktop-shared/lib/organization-capabilities';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { installedItemKey } from '@canopy/protocol/installed-items';
import {
  isOwnerInContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { mapWithConcurrency } from '../lib/concurrency';
import { readCollectionConfigForContext } from '../collections/collection-store';
import { readCanopyCloudAccountWithStatus } from '../lib/canopy-cloud-account-store';
import { readWorkspaceIndexEntries } from '../lib/sidebar-items';
import {
  getWorkspaceContextService,
  getWorkspaceScopingContext,
} from '../lib/workspace-context-service';
import { normalizeAccountMcpSelections } from '../mcp/account-catalog';
import { resolveCachedConnectorScope } from '../plugins/connector-scope';
import { resolveEffectiveChatPluginContext } from '../plugins/global-plugin-overlay';
import { pluginDefaultsWorkspaceId } from '../plugins/plugin-defaults-revision';
import { cachedOrganizationLayerForWorkspace } from '../organization-capabilities/service';
import { disabledInstalledItemIntentKeys } from './disabled-installed-item-intents';

const VALID_COLLECTION_ID = /^[a-f0-9-]+$/;
type McpServerRef = NonNullable<
  ChatTabPluginSelections['mcpServerRefs']
>[number];

async function withCollectionMcpSelections(
  selections: ChatTabPluginSelections,
  disabledCollectionKeys: ReadonlySet<string>,
  readCollectionMcpRefs: (
    collectionId: string,
  ) => Promise<readonly McpServerRef[]>,
): Promise<ChatTabPluginSelections> {
  const direct = selections.mcpServerRefs ?? [];
  const collections = await mapWithConcurrency(
    Array.from(
      new Set(
        selections.collectionIds.filter(
          (id) =>
            VALID_COLLECTION_ID.test(id) &&
            !disabledCollectionKeys.has(
              installedItemKey({ kind: 'collection', collectionId: id }),
            ),
        ),
      ),
    ),
    8,
    async (collectionId) =>
      normalizePluginSelections({
        collectionIds: [],
        pluginRefs: [],
        skillRefs: [],
        mcpServerRefs: await readCollectionMcpRefs(collectionId),
      }).mcpServerRefs?.filter((ref) => !accountPickedOver(ref, direct)) ?? [],
  );
  return unionPluginSelections(selections, {
    collectionIds: [],
    pluginRefs: [],
    skillRefs: [],
    mcpServerRefs: collections.flat(),
  });
}

export async function scopePluginSelections(
  requested: WorkspaceContext | null | undefined,
  preferences: PreferencesData,
): Promise<ChatTabPluginSelections> {
  // undefined follows the applied host context. null is explicitly unscoped.
  const context =
    requested === undefined ? getWorkspaceScopingContext() : requested;
  const contextService = getWorkspaceContextService();
  const personalOrganizationId = context
    ? contextService.personalOrganizationId()
    : null;
  const organizationMemberships = new Set<string>();
  if (context === null) {
    const account = await readCanopyCloudAccountWithStatus();
    if (account.status !== 'ok')
      throw new Error('Could not read the account for installed-item status.');
    if (account.entry?.personalOrganizationId)
      organizationMemberships.add(account.entry.personalOrganizationId);
    for (const organization of account.entry?.organizations ?? [])
      organizationMemberships.add(organization.id);
  }
  const disabledCollectionKeys = disabledInstalledItemIntentKeys(preferences);
  const global = await normalizeAccountMcpSelections(
    normalizePluginSelections(preferences.globalPluginSelections),
  );
  const collectionReads = new Map<string, Promise<readonly McpServerRef[]>>();
  const readCollectionMcpRefs = (
    collectionId: string,
  ): Promise<readonly McpServerRef[]> => {
    const existing = collectionReads.get(collectionId);
    if (existing) return existing;
    const pending = readCollectionConfigForContext(
      collectionId,
      context ?? null,
    ).then(
      (file) => file?.collection.mcpServers ?? [],
      () => [],
    );
    collectionReads.set(collectionId, pending);
    return pending;
  };
  const globalScope =
    context?.kind === 'organization'
      ? {
          kind: 'org-workspace' as const,
          organizationId: context.organizationId,
        }
      : undefined;
  const defaults = withOnlyAllowedOrganizationRefs(
    await withCollectionMcpSelections(
      normalizePluginSelections(
        globalLayerForConnectorScope(global, globalScope),
      ),
      disabledCollectionKeys,
      readCollectionMcpRefs,
    ),
    undefined,
  ).selections;

  // Index entries carry no ownership. Resolve it once per project, then give
  // the same value to the chat resolver so scope and inheritance agree.
  const entries = await readWorkspaceIndexEntries();
  const projectIds = Array.from(
    new Set(
      entries.map(({ id }) =>
        pluginDefaultsWorkspaceId({ projectId: id, worktreeId: '' }),
      ),
    ),
  ).filter((id) => id !== '' && chatSurfaceUsesGlobalPluginDefaults(id));
  const layers = await mapWithConcurrency(projectIds, 8, async (projectId) => {
    const target = { projectId, worktreeId: '', chatId: '' };
    const workspaceScope = await resolveCachedConnectorScope(target);
    if (workspaceScope.kind === 'personal') {
      if (context?.kind === 'organization') return undefined;
    } else if (
      workspaceScope.organizationId === undefined ||
      (context
        ? !isOwnerInContext(
            {
              kind: 'organization',
              organizationId: workspaceScope.organizationId,
            },
            context,
            personalOrganizationId,
          )
        : !organizationMemberships.has(workspaceScope.organizationId))
    ) {
      return undefined;
    }
    const organizationResult = await cachedOrganizationLayerForWorkspace(
      projectId,
      workspaceScope,
    ).then(
      (organization) => ({ verified: true as const, organization }),
      () => ({ verified: false as const }),
    );
    // A transport failure does not prove that locally saved project defaults
    // still belong to the signed-in account. Keep healthy projects, but omit
    // this project's entire unverified layer.
    if (!organizationResult.verified) return undefined;
    const { organization } = organizationResult;
    // A live refusal invalidates the locally saved defaults as a status source.
    if (organization === null) return undefined;
    const { selections } = await resolveEffectiveChatPluginContext(
      undefined,
      target,
      { chatTombstones: {}, inheritsProjectDefaults: true },
      { preferences, global, workspaceScope, organization },
    );
    return withOnlyAllowedOrganizationRefs(
      await withCollectionMcpSelections(
        selections,
        disabledCollectionKeys,
        readCollectionMcpRefs,
      ),
      organization?.allowed,
    ).selections;
  });
  // Collect the project refs first so union deduplication runs once, even
  // when hundreds of projects inherit the same global layer.
  const projectSelections = {
    collectionIds: layers.flatMap((layer) => layer?.collectionIds ?? []),
    pluginRefs: layers.flatMap((layer) => layer?.pluginRefs ?? []),
    skillRefs: layers.flatMap((layer) => layer?.skillRefs ?? []),
    mcpServerRefs: layers.flatMap((layer) => layer?.mcpServerRefs ?? []),
  };
  return unionPluginSelections(defaults, projectSelections);
}
