import {
  fetchOrganizationSetupInDaemon,
  readOrganizationReceiptsInDaemon,
  publishOrganizationReceiptsInDaemon,
} from '../lib/daemon-organization-layer-route';
import { access, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  capabilitySetupItemKey,
  type OrganizationSetupRead,
} from '@canopy/protocol/canopy-core';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import type { ConnectorScope } from '@canopy/desktop-shared/lib/connector-scope';
import {
  organizationCapabilityScopeKey,
  organizationLayerItems,
  organizationLayerSelections,
  type AllowedOrganizationItems,
  type OrganizationLayerItem,
  type InstalledOrganizationItem,
  type OrganizationCapabilityScope,
  type OrganizationCapabilitySnapshot,
} from '@canopy/desktop-shared/lib/organization-capabilities';
import { importSharedMarketplacePlugin } from '@canopy/desktop-shared/lib/shared-import/shared-plugin-marketplace-import';
import type { PinnedShareablePluginRef } from '@canopy/protocol/plugins';
import type { SharedImportPort } from '@canopy/desktop-shared/lib/shared-import/port';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { readOrganizationPlugin, readOrganizationSkill } from './detail-reads';
import {
  removeOrgSkillCopyInDaemon,
  writeOrgSkillCopyInDaemon,
} from '../lib/daemon-skill-write-route';
import { getSkillDir, getSourceDir } from '../skills/paths';
import {
  bumpProjectPluginDefaultsRevision,
  pluginDefaultsWorkspaceId,
} from '../plugins/plugin-defaults-revision';
import { refreshOrganizationSuggestedBots } from './suggested-bots-host';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { readCanopyCloudAccountWithStatus } from '../lib/canopy-cloud-account-store';
import {
  heldAgentIds,
  organizationCreatedAgentIds,
} from '@canopy/core-runtime/node/catalog/installed-items/organization-agents';
import {
  installOrganizationItem,
  ownedByOrganization,
  pruneOrganizationSkills,
  type OrganizationInstallDeps,
} from './install';
import {
  agentResourceContextEnabled,
  agentResourceContextSettledOff,
} from '../agents/resource-lanes';

const FRESH_FOR_MS = 60_000;
const FIRST_READ_WAIT_MS = 5_000;

export interface OrganizationLayer {
  readonly layer: ChatTabPluginSelections;
  readonly allowed: AllowedOrganizationItems;
  readonly items: readonly OrganizationLayerItem[];
}

export interface OrganizationCapabilityCache {
  readonly revision: string;
  readonly snapshots: readonly OrganizationCapabilitySnapshot[];
  readonly pendingAgentRemovals: readonly string[];
}

export interface OrganizationCapabilityStore {
  read: typeof readOrganizationReceiptsInDaemon;
  write: typeof publishOrganizationReceiptsInDaemon;
}

export function organizationCapabilityScope(
  scope: ConnectorScope | undefined,
): OrganizationCapabilityScope | undefined {
  if (scope?.kind === 'org-project')
    return {
      organizationId: scope.organizationId,
      projectId: scope.orgProjectId,
    };
  if (scope?.kind === 'org-workspace' && scope.organizationId)
    return { organizationId: scope.organizationId, projectId: null };
  return undefined;
}

function sameItems(
  a: OrganizationCapabilitySnapshot | undefined,
  b: OrganizationCapabilitySnapshot,
): boolean {
  return (
    JSON.stringify(a?.items ?? null) === JSON.stringify(b.items) &&
    JSON.stringify(a?.connections ?? []) === JSON.stringify(b.connections ?? [])
  );
}

export interface OrganizationPipelines {
  readonly switchedOff: ReadonlySet<string>;
}

export interface OrganizationCapabilityService {
  observe(key: string, workspaceId: string): void;
  layerFor(
    workspaceId: string,
    connectorScope: ConnectorScope | undefined,
  ): Promise<OrganizationLayer | undefined>;
  refreshOrganization(organizationId: string): Promise<void>;
  refreshProject(projectId: string): Promise<void>;
  reconcileAgents(): Promise<void>;
  skillAllowed(
    workspaceId: string,
    ref: { sourceId: string; skillName: string },
  ): Promise<boolean>;
  pipelinesFor(
    workspaceId: string,
    connectorScope: ConnectorScope | undefined,
  ): Promise<OrganizationPipelines | undefined>;
  agentAllowed(
    workspaceId: string,
    agentId: string,
    connectorScope: () => Promise<ConnectorScope | undefined>,
  ): Promise<boolean>;
}

const skillKey = (ref: { sourceId: string; skillName: string }): string =>
  JSON.stringify([ref.sourceId, ref.skillName]);

export function createOrganizationCapabilityService(deps: {
  fetchEntries: typeof fetchOrganizationSetupInDaemon;
  install: OrganizationInstallDeps;
  store: OrganizationCapabilityStore;
  accountId: () => Promise<string | null>;
  onChanged: (workspaceId: string) => void;
}): OrganizationCapabilityService {
  const inFlight = new Map<
    string,
    Promise<OrganizationCapabilitySnapshot | null>
  >();
  let publications: Promise<unknown> = Promise.resolve();
  const readers = new Map<string, Set<string>>();
  const allowedSkills = new Map<
    string,
    { readonly accountId: string; readonly skills: ReadonlySet<string> }
  >();

  const pendingAgentRemovals = new Set<string>();
  const unrecordedAgents = new Set<string>();
  const installingAgents = new Set<string>();
  let revision: string | undefined;
  function serializePublication<T>(
    work: (map: Map<string, OrganizationCapabilitySnapshot>) => Promise<T>,
  ): Promise<T> {
    const next = publications.then(async () => {
      const cache = await deps.store.read();
      revision = cache.revision;
      try {
        for (const id of cache.pendingAgentRemovals)
          pendingAgentRemovals.add(id);
        for (const id of unrecordedAgents) pendingAgentRemovals.add(id);
        const map = new Map(
          cache.snapshots.map((snapshot) => [
            organizationCapabilityScopeKey(snapshot.scope),
            snapshot,
          ]),
        );
        return await work(map);
      } finally {
        pendingAgentRemovals.clear();
        revision = undefined;
      }
    });
    publications = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function writeCache(
    map: Map<string, OrganizationCapabilitySnapshot>,
  ): Promise<void> {
    if (!revision) throw new Error('Missing organization receipt revision.');
    revision = await deps.store.write({
      revision,
      snapshots: [...map.values()],
      pendingAgentRemovals: [...pendingAgentRemovals],
    });
    unrecordedAgents.clear();
  }

  function createdAgentIds(
    map: Map<string, OrganizationCapabilitySnapshot>,
  ): Set<string> {
    return new Set([
      ...organizationCreatedAgentIds(map.values()),
      ...pendingAgentRemovals,
    ]);
  }

  function holdingAgents(
    map: Map<string, OrganizationCapabilitySnapshot>,
  ): Set<string> {
    return deps.install.agentsSettledOff()
      ? new Set()
      : heldAgentIds(map.values());
  }

  async function removeDueAgents(
    map: Map<string, OrganizationCapabilitySnapshot>,
  ): Promise<void> {
    let removed = false;
    let settled = false;
    const held = holdingAgents(map);
    for (const agentId of [...pendingAgentRemovals]) {
      if (installingAgents.has(agentId)) continue;
      if (!held.has(agentId)) {
        try {
          removed =
            (await deps.install.removeOrganizationAgent(agentId)) || removed;
        } catch {
          continue;
        }
      }
      pendingAgentRemovals.delete(agentId);
      settled = true;
    }
    if (settled) await writeCache(map);
    if (removed)
      await deps.install.publishAgentChanges().catch(() => undefined);
  }

  async function publish(
    map: Map<string, OrganizationCapabilitySnapshot>,
    organizationId: string,
    agentsBefore: ReadonlySet<string>,
  ): Promise<void> {
    const held = holdingAgents(map);
    for (const agentId of [...agentsBefore, ...createdAgentIds(map)])
      if (!held.has(agentId)) pendingAgentRemovals.add(agentId);
    for (const agentId of pendingAgentRemovals)
      if (held.has(agentId)) pendingAgentRemovals.delete(agentId);
    await writeCache(map);
    if (pendingAgentRemovals.size > 0) await removeDueAgents(map);
    await pruneOrganizationSkills(
      deps.install,
      organizationId,
      new Set(
        [...map.values()]
          .filter((s) => s.scope.organizationId === organizationId)
          .flatMap((s) => s.items)
          .flatMap((item) =>
            item.status === 'installed' && item.skillRef
              ? [item.skillRef.skillName]
              : [],
          ),
      ),
    ).catch(() => undefined);
  }

  async function retryDueAgents(
    map: Map<string, OrganizationCapabilitySnapshot>,
  ): Promise<void> {
    if (unrecordedAgents.size > 0) await writeCache(map);
    if (pendingAgentRemovals.size > 0) await removeDueAgents(map);
  }

  async function reconcileAgents(
    map: Map<string, OrganizationCapabilitySnapshot>,
  ): Promise<void> {
    if (deps.install.agentsSettledOff())
      for (const agentId of organizationCreatedAgentIds(map.values()))
        pendingAgentRemovals.add(agentId);
    if (pendingAgentRemovals.size === 0) return;
    await writeCache(map);
    await removeDueAgents(map);
  }

  function tellReaders(key: string): void {
    for (const workspaceId of readers.get(key) ?? [])
      deps.onChanged(workspaceId);
  }

  async function refresh(
    scope: OrganizationCapabilityScope,
  ): Promise<OrganizationCapabilitySnapshot | null> {
    const key = organizationCapabilityScopeKey(scope);
    const running = inFlight.get(key);
    if (running) return running;
    const run = (async (): Promise<OrganizationCapabilitySnapshot | null> => {
      const accountId = await deps.accountId();
      if (accountId === null) return null;
      let fetched: OrganizationSetupRead;
      try {
        fetched = await deps.fetchEntries(scope, accountId);
      } catch {
        return serializePublication(async (map) => {
          await retryDueAgents(map);
          const kept = map.get(key);
          return kept?.accountId === accountId ? kept : null;
        });
      }
      const result = fetched;
      return serializePublication(async (map) => {
        const previous = map.get(key);
        const kept = previous?.accountId === accountId ? previous : undefined;
        if ((await deps.accountId()) !== accountId) return null;
        if (result.kind !== 'ok') {
          const agentsBefore = organizationCreatedAgentIds(map.values());
          if (map.delete(key)) {
            await publish(map, scope.organizationId, agentsBefore);
            tellReaders(key);
          } else {
            await retryDueAgents(map);
          }
          return null;
        }
        const prior = new Map(
          (kept?.items ?? []).map((item) => [item.key, item]),
        );
        const items: InstalledOrganizationItem[] = [];
        const createdAgents = createdAgentIds(map);
        const made = new Set<string>();
        const recordMade = async (agentId: string): Promise<void> => {
          made.add(agentId);
          installingAgents.add(agentId);
          unrecordedAgents.add(agentId);
          pendingAgentRemovals.add(agentId);
          await writeCache(map);
        };
        try {
          for (const entry of result.entries) {
            if (!entry.item.available) continue;
            items.push(
              await installOrganizationItem(
                deps.install,
                scope.organizationId,
                entry,
                prior.get(capabilitySetupItemKey(entry.item.ref)),
                createdAgents,
                recordMade,
              ),
            );
          }
          const snapshot: OrganizationCapabilitySnapshot = {
            scope,
            accountId,
            setupRevision: result.setupRevision,
            defaultsRevision: result.defaultsRevision,
            fetchedAt: Date.now(),
            items,
            ...(result.switchedOffPipelines.length > 0
              ? { switchedOffPipelines: [...result.switchedOffPipelines] }
              : {}),
            ...(result.connections.length > 0
              ? { connections: [...result.connections] }
              : {}),
          };
          if ((await deps.accountId()) !== accountId) return null;
          const agentsBefore = organizationCreatedAgentIds(map.values());
          map.set(key, snapshot);
          for (const agentId of made) installingAgents.delete(agentId);
          await publish(map, scope.organizationId, agentsBefore);
          if (!sameItems(previous, snapshot)) tellReaders(key);
          return snapshot;
        } finally {
          for (const agentId of made) installingAgents.delete(agentId);
        }
      });
    })().finally(() => inFlight.delete(key));
    inFlight.set(key, run);
    return run;
  }

  async function layerFor(
    workspaceId: string,
    connectorScope: ConnectorScope | undefined,
  ): Promise<OrganizationLayer | undefined> {
    return (await resolveLayer(workspaceId, connectorScope))?.layer;
  }

  function layerFromSnapshot(
    snapshot: OrganizationCapabilitySnapshot,
  ): OrganizationLayer {
    const layer = organizationLayerSelections(snapshot);
    return {
      layer,
      allowed: {
        organizationId: snapshot.scope.organizationId,
        selections: layer,
      },
      items: organizationLayerItems(snapshot),
    };
  }

  function noteReader(key: string, workspaceId: string): void {
    const seen = readers.get(key) ?? new Set<string>();
    seen.add(workspaceId);
    readers.set(key, seen);
  }

  async function resolveLayer(
    workspaceId: string,
    connectorScope: ConnectorScope | undefined,
  ): Promise<
    | {
        readonly layer: OrganizationLayer;
        readonly snapshot: OrganizationCapabilitySnapshot;
      }
    | undefined
  > {
    const scope = organizationCapabilityScope(connectorScope);
    if (!connectorScope || !scope) {
      allowedSkills.delete(workspaceId);
      return undefined;
    }
    const accountId = await deps.accountId();
    if (accountId === null) {
      allowedSkills.delete(workspaceId);
      return undefined;
    }
    const key = organizationCapabilityScopeKey(scope);
    noteReader(key, workspaceId);
    let stored: OrganizationCapabilitySnapshot | undefined;
    try {
      [stored] = (
        await deps.store.read({ workspaceId, scope: connectorScope, accountId })
      ).snapshots;
    } catch (error) {
      allowedSkills.delete(workspaceId);
      throw error;
    }
    const cached = stored?.accountId === accountId ? stored : undefined;
    let snapshot: OrganizationCapabilitySnapshot | null | undefined = cached;
    if (!cached) {
      snapshot = await Promise.race([
        refresh(scope),
        new Promise<null>((resolve) => {
          AbortSignal.timeout(FIRST_READ_WAIT_MS).addEventListener(
            'abort',
            () => resolve(null),
            { once: true },
          );
        }),
      ]);
    } else if (Date.now() - cached.fetchedAt > FRESH_FOR_MS) {
      void refresh(scope).catch(() => undefined);
    }
    if (!snapshot || snapshot.accountId !== (await deps.accountId())) {
      allowedSkills.delete(workspaceId);
      return undefined;
    }
    const layer = layerFromSnapshot(snapshot);
    allowedSkills.set(workspaceId, {
      accountId: snapshot.accountId,
      skills: new Set(layer.layer.skillRefs.map((ref) => skillKey(ref))),
    });
    return { layer, snapshot };
  }

  async function pipelinesFor(
    workspaceId: string,
    connectorScope: ConnectorScope | undefined,
  ): Promise<OrganizationPipelines | undefined> {
    if (!deps.install.agentsEnabled()) return undefined;
    const resolved = await resolveLayer(workspaceId, connectorScope);
    if (!resolved) return undefined;
    return {
      switchedOff: new Set(resolved.snapshot.switchedOffPipelines ?? []),
    };
  }

  async function agentAllowed(
    workspaceId: string,
    agentId: string,
    connectorScope: () => Promise<ConnectorScope | undefined>,
  ): Promise<boolean> {
    if (unrecordedAgents.has(agentId)) return false;
    const cache = await deps.store.read();
    if (
      !cache.pendingAgentRemovals.includes(agentId) &&
      !organizationCreatedAgentIds(cache.snapshots).has(agentId)
    )
      return true;
    const resolved = await resolveLayer(workspaceId, await connectorScope());
    return (
      resolved !== undefined && heldAgentIds([resolved.snapshot]).has(agentId)
    );
  }

  async function skillAllowed(
    workspaceId: string,
    ref: { sourceId: string; skillName: string },
  ): Promise<boolean> {
    const grant = allowedSkills.get(workspaceId);
    if (!grant?.skills.has(skillKey(ref))) return false;
    return grant.accountId === (await deps.accountId());
  }

  function refreshOrganization(organizationId: string): Promise<void> {
    return refreshKept((scope) => scope.organizationId === organizationId);
  }

  function refreshProject(projectId: string): Promise<void> {
    return refreshKept((scope) => scope.projectId === projectId);
  }

  async function refreshKept(
    matches: (scope: OrganizationCapabilityScope) => boolean,
  ): Promise<void> {
    const scopes = (await deps.store.read()).snapshots
      .map((snapshot) => snapshot.scope)
      .filter(matches);
    await Promise.all(
      scopes.map(async (scope) => {
        await inFlight
          .get(organizationCapabilityScopeKey(scope))
          ?.catch(() => null);
        await refresh(scope);
      }),
    );
  }

  return {
    layerFor,
    observe: noteReader,
    refreshOrganization,
    refreshProject,
    reconcileAgents: () => serializePublication(reconcileAgents),
    skillAllowed,
    agentAllowed,
    pipelinesFor,
  };
}

export async function importOrganizationMarketplacePlugin(
  ref: PinnedShareablePluginRef,
  port: SharedImportPort,
): Promise<{ marketplaceId: string; pluginName: string } | null> {
  if (ref.type !== 'plugin' && ref.type !== 'claude_plugin') return null;
  const imported = await importSharedMarketplacePlugin(
    port,
    ref.marketplace,
    ref.plugin_name,
    ref.revision === undefined ? {} : { revision: ref.revision },
  );
  return {
    marketplaceId: imported.marketplaceId,
    pluginName: imported.pluginName,
  };
}

function productionInstallDeps(): OrganizationInstallDeps {
  return {
    getSharedSkill: (id) => readOrganizationSkill(id),
    getSharedPluginRef: async (id) => {
      const detail = await readOrganizationPlugin(id);
      return { ref: detail.ref, owner: detail.owner };
    },
    importMarketplacePlugin: async (ref) => {
      if (ref.type !== 'plugin' && ref.type !== 'claude_plugin') return null;
      const { mainSharedImportPort } =
        await import('../app-advisor/shared-import-port');
      return importOrganizationMarketplacePlugin(
        ref,
        mainSharedImportPort({ remote: false, organizationRequired: true }),
      );
    },
    writeSkill: async (sourceId, skillName, rawSkill) => {
      if (!sourceId.startsWith('org:')) {
        throw new Error('Organization skill copy requires an org source.');
      }
      await writeOrgSkillCopyInDaemon(
        sourceId.slice('org:'.length),
        skillName,
        rawSkill,
      );
    },
    listSkills: async (sourceId) => {
      try {
        return (await readdir(getSourceDir(sourceId), { withFileTypes: true }))
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name);
      } catch {
        return [];
      }
    },
    removeSkill: async (sourceId, skillName) => {
      if (!sourceId.startsWith('org:')) {
        throw new Error('Organization skill copy requires an org source.');
      }
      await removeOrgSkillCopyInDaemon(
        sourceId.slice('org:'.length),
        skillName,
      );
    },
    agentsEnabled: agentResourceContextEnabled,
    agentsSettledOff: agentResourceContextSettledOff,
    importOrganizationAgent: async (id, organizationId, organizationCopy) => {
      const [
        { getSharedAgent },
        store,
        { importSharedAgentForOrganization, updateOrganizationAgentFromShare },
      ] = await Promise.all([
        import('../agents/canopy-server-client'),
        import('../agents/agent-model-store'),
        import('../ipc/agent-models'),
      ]);
      const detail = await getSharedAgent(id);
      if (!ownedByOrganization(detail.owner, organizationId)) return null;
      if (
        organizationCopy !== undefined &&
        (await updateOrganizationAgentFromShare(organizationCopy, detail))
      )
        return {
          agentId: organizationCopy,
          existedBefore: true,
          updated: true,
        };
      const before = new Set(
        (await store.listAgentModelsForInstallBackfill()).map(
          (agent) => agent.id,
        ),
      );
      const imported = await importSharedAgentForOrganization(detail);
      return {
        agentId: imported.finalId,
        existedBefore: before.has(imported.finalId),
      };
    },
    removeOrganizationAgent: async (agentId) => {
      const { removeOrganizationAgentCopy } =
        await import('../agents/agent-model-store');
      return removeOrganizationAgentCopy(agentId);
    },
    publishAgentChanges: async () => {
      const { publishOrganizationAgentChanges } =
        await import('../ipc/agent-models');
      await publishOrganizationAgentChanges().catch((failure: unknown) => {
        logMainProcessWarn(
          'Could not publish organization Agent changes',
          failure,
        );
      });
    },
    skillExists: async (sourceId, skillName) => {
      try {
        await access(join(getSkillDir(sourceId, skillName), 'SKILL.md'));
        return true;
      } catch {
        return false;
      }
    },
  };
}

let service: OrganizationCapabilityService | null = null;

export function observeOrganizationLayer(
  workspaceId: string,
  connector: ConnectorScope,
): void {
  const scope = organizationCapabilityScope(connector);
  if (scope)
    productionService().observe(
      organizationCapabilityScopeKey(scope),
      workspaceId,
    );
}

function productionService(): OrganizationCapabilityService {
  service ??= createOrganizationCapabilityService({
    fetchEntries: fetchOrganizationSetupInDaemon,
    install: productionInstallDeps(),
    store: {
      read: readOrganizationReceiptsInDaemon,
      write: publishOrganizationReceiptsInDaemon,
    },
    accountId: currentAccountId,
    onChanged: organizationLayerChanged,
  });
  return service;
}

export function organizationLayerForWorkspace(
  workspaceId: string,
  connectorScope: ConnectorScope | undefined,
): Promise<OrganizationLayer | undefined> {
  if (organizationCapabilityScope(connectorScope) === undefined)
    return service
      ? service.layerFor(workspaceId, connectorScope)
      : Promise.resolve(undefined);
  return productionService().layerFor(workspaceId, connectorScope);
}

export function refreshOrganizationCapabilities(
  organizationId: string,
): Promise<void> {
  refreshOrganizationSuggestedBots(organizationId);
  return productionService().refreshOrganization(organizationId);
}

export function refreshProjectCapabilities(projectId: string): Promise<void> {
  return productionService().refreshProject(projectId);
}

export function reconcileOrganizationAgentsWhenUnavailable(): void {
  if (!agentResourceContextSettledOff()) return;
  void productionService()
    .reconcileAgents()
    .catch(() => undefined);
}

export function organizationAgentAllowed(
  projectId: string,
  agentId: string,
): Promise<boolean> {
  const target = { projectId, worktreeId: projectId };
  return productionService().agentAllowed(
    pluginDefaultsWorkspaceId(target),
    agentId,
    async () => {
      const { resolveCachedConnectorScope } =
        await import('../plugins/connector-scope');
      return resolveCachedConnectorScope(target);
    },
  );
}

export async function organizationPipelinesFor(
  projectId: string,
): Promise<OrganizationPipelines | undefined> {
  const target = { projectId, worktreeId: projectId };
  const { resolveCachedConnectorScope } =
    await import('../plugins/connector-scope');
  const scope = await resolveCachedConnectorScope(target);
  if (organizationCapabilityScope(scope) === undefined) return undefined;
  return productionService().pipelinesFor(
    pluginDefaultsWorkspaceId(target),
    scope,
  );
}

const layerChangeListeners = new Set<(workspaceId: string) => void>();

export function subscribeOrganizationLayerChanged(
  listener: (workspaceId: string) => void,
): () => void {
  layerChangeListeners.add(listener);
  return () => {
    layerChangeListeners.delete(listener);
  };
}

function organizationLayerChanged(workspaceId: string): void {
  bumpProjectPluginDefaultsRevision(workspaceId);
  for (const listener of Array.from(layerChangeListeners)) {
    try {
      listener(workspaceId);
    } catch {}
  }
}

async function currentAccountId(): Promise<string | null> {
  const account = await readCanopyCloudAccountWithStatus().catch(() => null);
  return account?.status === 'ok' ? (account.entry?.account?.id ?? null) : null;
}

export async function organizationSkillAllowed(
  workspaceId: string | undefined,
  ref: { sourceId: string; skillName: string },
): Promise<boolean> {
  if (workspaceId === undefined || service === null) return false;
  return (
    (await service.skillAllowed(workspaceId, ref)) ||
    (await service.skillAllowed(resolveCoworkWorkspaceId(workspaceId), ref))
  );
}
