import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  CanopyOperationError,
  type CanopyDispatcherHandlerMap,
  type CanopyDispatcherInstructionHandlerMap,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  type CORE_CATALOG_ORGANIZATION_LAYER_QUERIES,
  type CORE_CATALOG_ORGANIZATION_LAYER_INSTRUCTIONS,
  type CatalogConnectorScope,
  type OrganizationReceipts,
  type OrganizationSetupRead,
  capabilitySetupItemKey,
  type CatalogProjectSetupGetResult,
  CatalogProjectSetupGetResultSchema,
  CatalogOrganizationDefaultsGetResultSchema,
  OrganizationReceiptsSchema,
} from '@canopy/protocol/canopy-core';
import {
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import type { DaemonCatalogMcpCuratedOptions } from './catalog-mcp-curated';
import type { CapabilitySetupRelay } from './catalog-capability-setup';

type Snapshot = OrganizationReceipts['snapshots'][number];
type OrganizationSharedConnection = NonNullable<
  Snapshot['connections']
>[number];

export type OrganizationWorkspaceReader = (id: string) => Promise<{
  scope: CatalogConnectorScope;
  overlay(
    global: ChatTabPluginSelections,
    snapshot: Snapshot | undefined,
    accountId: string | undefined,
  ): Promise<{
    selections: ChatTabPluginSelections;
    allowed?: { organizationId: string; selections: ChatTabPluginSelections };
  }>;
}>;

function sharedConnectionsOf(
  setup: Pick<CatalogProjectSetupGetResult, 'connectors'>,
): OrganizationSharedConnection[] {
  if (setup.connectors?.canUse === false) return [];
  return (setup.connectors?.effective ?? []).flatMap(({ item, source }) =>
    item.available && item.configId !== undefined && item.serverKey !== ''
      ? [
          {
            key: `connector:${item.ref.id}`,
            connectionId: item.ref.id,
            name: item.name,
            source,
            serverKey: item.serverKey,
            configId: item.configId,
            identityKind: item.identityKind,
            status: item.status,
          },
        ]
      : [],
  );
}

function switchedOffPipelines(
  setup: Pick<
    CatalogProjectSetupGetResult,
    'removed' | 'organizationDefaults' | 'effective'
  >,
): string[] {
  const defaults = new Set(
    setup.organizationDefaults.map((item) => capabilitySetupItemKey(item.ref)),
  );
  const effective = new Set(
    setup.effective.map((entry) => capabilitySetupItemKey(entry.item.ref)),
  );
  return setup.removed.flatMap((ref) => {
    const key = capabilitySetupItemKey(ref);
    return ref.kind === 'pipeline' && defaults.has(key) && !effective.has(key)
      ? [ref.id]
      : [];
  });
}

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.catalog.organizationLayer.unavailable',
    message: 'Organization setup is unavailable.',
    retry: { kind: 'never' },
  });
}

function sameScope(
  a: CatalogConnectorScope,
  b: CatalogConnectorScope,
): boolean {
  return a.kind === 'personal'
    ? b.kind === 'personal'
    : b.kind !== 'personal' &&
        a.kind === b.kind &&
        a.organizationId === b.organizationId &&
        (a.kind !== 'org-project' ||
          (b.kind === 'org-project' && a.orgProjectId === b.orgProjectId));
}

const receiptsPath = (dataRoot: string): string =>
  join(dataRoot, 'organization-capabilities', 'cache.json');

export async function readOrganizationReceipts(
  dataRoot: string,
): Promise<OrganizationReceipts> {
  let text: string;
  try {
    text = await readFile(receiptsPath(dataRoot), 'utf8');
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return { version: 1, snapshots: [] };
    throw unavailable();
  }
  try {
    return OrganizationReceiptsSchema.parse(JSON.parse(text));
  } catch {
    throw unavailable();
  }
}

const agentIdsIn = (
  snapshots: readonly Snapshot[],
  counts: (ref: { readonly createdByOrganization: boolean }) => boolean,
): string[] =>
  snapshots
    .flatMap(({ items }) => items)
    .flatMap((item) =>
      item.status === 'installed' && item.agentRef && counts(item.agentRef)
        ? [item.agentRef.agentId]
        : [],
    );

export type OrganizationAgentCheck = (
  projectId: string,
  agentId: string,
) => Promise<boolean>;

export function createOrganizationAgentCheck(options: {
  readonly dataRoot: string;
  readonly workspace: () => OrganizationWorkspaceReader | undefined;
  readonly accountId: () => Promise<string | undefined>;
}): OrganizationAgentCheck {
  return async (projectId, agentId) => {
    const { snapshots, pendingAgentRemovals = [] } =
      await readOrganizationReceipts(options.dataRoot);
    if (
      !pendingAgentRemovals.includes(agentId) &&
      !agentIdsIn(snapshots, (ref) => ref.createdByOrganization).includes(
        agentId,
      )
    )
      return true;
    if (projectId === PIPELINE_EDITOR_PROJECT_ID || isBotProjectId(projectId))
      return false;
    const [workspace, accountId] = await Promise.all([
      options.workspace()?.(projectId),
      options.accountId(),
    ]);
    if (!workspace || accountId === undefined) throw unavailable();
    const { scope } = workspace;
    if (scope.kind === 'personal') return false;
    const orgProjectId =
      scope.kind === 'org-project' ? scope.orgProjectId : null;
    return agentIdsIn(
      snapshots.filter(
        (row) =>
          row.accountId === accountId &&
          row.scope.organizationId === scope.organizationId &&
          row.scope.projectId === orgProjectId,
      ),
      () => true,
    ).includes(agentId);
  };
}

export function createOrganizationLayerHandlers(
  options: DaemonCatalogMcpCuratedOptions,
  peerGrant: string,
  relay: CapabilitySetupRelay,
): {
  queries: CanopyDispatcherHandlerMap<
    typeof CORE_CATALOG_ORGANIZATION_LAYER_QUERIES
  >;
  instructions: CanopyDispatcherInstructionHandlerMap<
    typeof CORE_CATALOG_ORGANIZATION_LAYER_INSTRUCTIONS
  >;
} {
  const path = receiptsPath(options.dataRoot);
  let revision = randomUUID();
  let loaded: Promise<OrganizationReceipts> | undefined;
  let writes: Promise<void> = Promise.resolve();
  const access = new Map<
    string,
    { until: number; allowed: Promise<boolean> }
  >();
  function peer(context: CanopyHandlerContext): void {
    if (!context.caller.grants.some((grant) => grant === peerGrant))
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Organization setup requires the desktop peer.',
        retry: { kind: 'never' },
      });
  }
  async function current(): Promise<{
    revision: string;
    receipts: OrganizationReceipts;
  }> {
    await writes;
    const pending = (loaded ??= readOrganizationReceipts(options.dataRoot));
    try {
      const receipts = await pending;
      if (pending !== loaded) return await current();
      return { revision, receipts };
    } catch (error) {
      if (pending === loaded) loaded = undefined;
      throw error;
    }
  }

  async function fetchSetup(
    organizationId: string,
    projectId: string | null,
    context: CanopyHandlerContext,
  ): Promise<OrganizationSetupRead> {
    const common = {
      context,
      codes: {
        hostUnattached: 'core.catalog.capabilitySetup.hostUnattached',
        accountMismatch: 'core.catalog.capabilitySetup.accountMismatch',
      },
      idempotency: 'none',
    } as const;
    try {
      if (projectId !== null) {
        const setup = CatalogProjectSetupGetResultSchema.parse(
          await relay({
            ...common,
            method: 'core.catalog.projectSetup.get',
            params: { projectId },
          }),
        );
        if (
          setup.projectId !== projectId ||
          setup.organizationId !== organizationId
        )
          throw unavailable();
        return {
          kind: 'ok',
          entries: setup.effective,
          setupRevision: setup.revision,
          defaultsRevision: setup.organizationDefaultsRevision,
          switchedOffPipelines: switchedOffPipelines(setup),
          connections: sharedConnectionsOf(setup),
        };
      }
      const defaults = CatalogOrganizationDefaultsGetResultSchema.parse(
        await relay({
          ...common,
          method: 'core.catalog.organizationDefaults.get',
          params: { organizationId },
        }),
      );
      if (defaults.organizationId !== organizationId) throw unavailable();
      return {
        kind: 'ok',
        entries: defaults.items.map((item) => ({
          item,
          source: 'organization' as const,
        })),
        defaultsRevision: defaults.revision,
        setupRevision: null,
        switchedOffPipelines: [],
        connections: [],
      };
    } catch (error) {
      if (
        error instanceof CanopyOperationError &&
        (error.payload.kind === 'not_found' ||
          error.payload.kind === 'permission_denied') &&
        !error.payload.code?.endsWith('.hostUnattached')
      )
        return { kind: 'refused' };
      throw unavailable();
    }
  }
  return {
    queries: {
      'core.catalog.organizationLayer.receipts': async (
        { forWorkspace },
        context,
      ) => {
        peer(context);
        if (!forWorkspace) return structuredClone(await current());
        const accountId = context.metadata.expectedCloudAccountId;
        if (!accountId || !options.organizationWorkspace) throw unavailable();
        const { scope } = await options.organizationWorkspace(
          forWorkspace.workspaceId,
        );
        if (
          scope.kind === 'personal' ||
          !scope.organizationId ||
          !sameScope(scope, forWorkspace.scope)
        )
          throw unavailable();
        const projectId =
          scope.kind === 'org-project' ? scope.orgProjectId : null;
        const state = await current();
        const snapshots = state.receipts.snapshots.filter(
          (row) =>
            row.accountId === accountId &&
            row.scope.organizationId === scope.organizationId &&
            row.scope.projectId === projectId,
        );
        return {
          revision: state.revision,
          receipts: {
            version: 1 as const,
            snapshots: structuredClone(snapshots),
          },
        };
      },
      'core.catalog.organizationLayer.fetch': async (
        { organizationId, projectId },
        context,
      ) => {
        peer(context);
        try {
          return await fetchSetup(organizationId, projectId, context);
        } finally {
          access.clear();
        }
      },
      'core.catalog.connectorScope.get': async ({ workspaceId }, context) => {
        peer(context);
        if (!options.organizationWorkspace) throw unavailable();
        return (await options.organizationWorkspace(workspaceId)).scope;
      },
      'core.catalog.organizationLayer.overlay': async (
        { workspaceId, global, scope },
        context,
      ) => {
        peer(context);
        const reader = options.organizationWorkspace;
        if (!reader) throw unavailable();
        const workspace = await reader(workspaceId);
        if (!sameScope(scope, workspace.scope)) return null;
        const accountId = context.metadata.expectedCloudAccountId;
        if (scope.kind === 'personal')
          return workspace.overlay(global, undefined, accountId);
        if (!scope.organizationId || !accountId) return null;
        const credentials = await options.readCloudCredentials?.();
        if (!credentials) throw unavailable();
        try {
          if (credentials.accountId !== accountId) throw unavailable();
          const projectId =
            scope.kind === 'org-project' ? scope.orgProjectId : null;
          if (projectId !== null) {
            const key = JSON.stringify([
              accountId,
              credentials.fence?.credentialGeneration,
              scope.organizationId,
              projectId,
            ]);
            let check = access.get(key);
            if (!check || check.until < Date.now()) {
              const allowed = fetchSetup(
                scope.organizationId,
                projectId,
                context,
              ).then((result) => result.kind === 'ok');
              check = { until: Date.now() + 60_000, allowed };
              if (access.size >= 2048) access.clear();
              access.set(key, check);
            }
            if (!(await check.allowed) || access.get(key) !== check)
              return null;
          }
          const snapshot = (await current()).receipts.snapshots.find(
            (row) =>
              row.scope.organizationId === scope.organizationId &&
              row.scope.projectId === projectId &&
              row.accountId === accountId,
          );
          const overlay = await workspace.overlay(global, snapshot, accountId);
          if (credentials.fence && !(await credentials.fence.revalidate()))
            throw unavailable();
          return overlay;
        } finally {
          credentials.fence?.release();
        }
      },
    },
    instructions: {
      'core.catalog.organizationLayer.publish': async (
        { revision: expected, receipts },
        context,
      ) => {
        peer(context);
        const write = writes.then(async () => {
          if (expected !== revision)
            throw new CanopyOperationError({
              kind: 'conflict',
              message: 'Organization receipts changed.',
              retry: { kind: 'never' },
            });
          const next = structuredClone(receipts);
          const directory = dirname(path);
          await mkdir(directory, { recursive: true, mode: 0o700 });
          const temporary = join(directory, `cache-${randomUUID()}.tmp`);
          try {
            await writeFile(temporary, JSON.stringify(next), {
              flag: 'wx',
              flush: true,
              mode: 0o600,
            });
            await rename(temporary, path);
          } catch {
            await unlink(temporary).catch(() => undefined);
            throw unavailable();
          }
          loaded = Promise.resolve(next);
          revision = randomUUID();
          access.clear();
          await options.secureFiles.syncDirectory(directory);
          return { revision };
        });
        writes = write.then(
          () => undefined,
          () => undefined,
        );
        return write;
      },
    },
  };
}
