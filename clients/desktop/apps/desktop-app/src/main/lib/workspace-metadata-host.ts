import {
  CoreWorkspaceRepositorySchema,
  type CanopyCallerDescriptor,
  type CoreWorkspaceRepository,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  CoreWorkspaceMetadataCall,
  CoreWorkspaceMetadataHost,
} from '@canopy/core-runtime/node/workspace/metadata-commands';
import { CoreWorkspaceAddressRefusedError } from '@canopy/core-runtime/node/workspace/metadata-wire-errors';
import type {
  W5ManifestRepositoryView,
  W5WorkspaceCommandHost,
} from '@canopy/core-runtime/node/w5/workspace-metadata/ports';
import type { ScriptHookSettingsSource } from '@canopy/core-runtime/node/w5/workspace-metadata/settings';
import {
  runWorkspaceMetadataProjection,
  takeWorkspaceMetadataProjection,
} from '../canopy-runtime/workspace-metadata-dispatch';
import { sanitizeRemoteUrl } from './plan-share-repos';
import { getWorkspaceIndexRepository } from './sidebar-items';
import { w5UnreadableMessage } from './w5-file-store';
import { desktopW5WireCommandHost } from './w5-workspace-command-host';
import {
  readWorkspaceConfigDetailed,
  WorkspaceConfigUnreadableError,
} from './workspace-persistence';
import { createDesktopWorkspacePrivateMemoryCommand } from './workspace-private-memory';
import {
  createDesktopWorkspaceRepositoryCommands,
  WorkspaceRepositoryRefusedError,
} from './workspace-repositories';
import { createDesktopWorkspaceSettingsCommands } from './workspace-script-hook-settings';

const INDEX_UNAVAILABLE_MESSAGE =
  "Couldn't update this project because the project list couldn't be read. Try again.";
const ORGANIZATION_OWNED_MESSAGE =
  "An organization project's repositories can't be changed this way yet.";

function settingsSource(
  caller: CanopyCallerDescriptor,
): ScriptHookSettingsSource {
  return caller.interfaceKind === 'portal' ? 'portal' : 'desktop';
}

export async function admitWorkspace(
  workspaceId: string,
  missing: 'not-found' | 'configuration-unavailable',
): Promise<void> {
  const { entries, authority, unserved, unreadableRowIds } =
    await getWorkspaceIndexRepository().read();
  if (authority === 'unreadable')
    throw new CoreWorkspaceAddressRefusedError(
      'index-unavailable',
      w5UnreadableMessage(INDEX_UNAVAILABLE_MESSAGE, unserved),
    );
  const readable = entries.filter((entry) => entry.id === workspaceId).length;
  const unreadable = (unreadableRowIds ?? []).filter(
    (id) => id === workspaceId,
  ).length;
  if (readable + unreadable > 1)
    throw new CoreWorkspaceAddressRefusedError(
      'duplicate-workspace',
      `More than one project is stored as ${workspaceId}. Repair the project list and try again.`,
    );
  if (readable === 0)
    throw new CoreWorkspaceAddressRefusedError(
      missing,
      missing === 'not-found'
        ? `Project ${workspaceId} not found.`
        : new WorkspaceConfigUnreadableError().message,
    );
}

function isOrganizationOwned(view: {
  type: string;
  owner?: { readonly type?: string };
}): boolean {
  return view.type === 'multi-repo' && view.owner?.type === 'organization';
}

async function admitPersonalRepositories(workspaceId: string): Promise<void> {
  const { config } = await readWorkspaceConfigDetailed(workspaceId);
  if (isOrganizationOwned(config))
    throw new CoreWorkspaceAddressRefusedError(
      'organization-owned',
      ORGANIZATION_OWNED_MESSAGE,
    );
}

function refuseOrganizationOwned(
  _workspaceId: string,
  view: { type: string; owner?: { readonly type?: string } },
): void {
  if (isOrganizationOwned(view))
    throw new WorkspaceRepositoryRefusedError(
      'organization-owned',
      ORGANIZATION_OWNED_MESSAGE,
    );
}

function projectRepository(
  repository: Pick<
    W5ManifestRepositoryView,
    'id' | 'name' | 'source' | 'manifestUrl'
  >,
): CoreWorkspaceRepository {
  const url = sanitizeRemoteUrl(repository.manifestUrl ?? null);
  const manifestUrl =
    url !== null &&
    CoreWorkspaceRepositorySchema.shape.manifestUrl.safeParse(url).success
      ? url
      : undefined;
  return {
    id: repository.id,
    name: repository.name,
    ...(repository.source !== undefined && { source: repository.source }),
    ...(manifestUrl !== undefined && { manifestUrl }),
  };
}

function wireHost<Source extends string>(
  call: CoreWorkspaceMetadataCall,
  admitAddress: () => Promise<void>,
): W5WorkspaceCommandHost<Source> {
  return desktopW5WireCommandHost<Source>(
    call.caller.principalId,
    admitAddress,
  );
}

export type DesktopWorkspaceMetadataHost = Omit<
  CoreWorkspaceMetadataHost,
  'update' | 'reorder' | 'updateScripts'
>;

export const desktopWorkspaceMetadataHost: DesktopWorkspaceMetadataHost = {
  async updatePlanDetection(input, call) {
    const projection = takeWorkspaceMetadataProjection(
      'core.workspace.planDetection.update',
    );
    if (projection) {
      await runWorkspaceMetadataProjection(projection);
      return;
    }
    await createDesktopWorkspaceSettingsCommands(
      wireHost(call, () =>
        admitWorkspace(input.workspaceId, 'configuration-unavailable'),
      ),
    ).updatePlanDetection({
      ...input,
      source: settingsSource(call.caller),
      idempotencyKey: call.idempotencyKey,
    });
  },
  async updatePrivateMemory(input, call) {
    const projection = takeWorkspaceMetadataProjection(
      'core.workspace.privateMemory.update',
    );
    const outcome = projection
      ? await runWorkspaceMetadataProjection(projection)
      : await createDesktopWorkspacePrivateMemoryCommand(
          wireHost(call, () => admitWorkspace(input.workspaceId, 'not-found')),
        )({
          ...input,
          source: 'workspace_settings',
          idempotencyKey: call.idempotencyKey,
        });
    return {
      workspaceId: outcome.workspaceId,
      privateMemory: outcome.privateMemory,
    };
  },
  async addRepository(input) {
    if (input.repositorySelectionPath !== undefined)
      throw new WorkspaceRepositoryRefusedError(
        'invalid-request',
        'A host path cannot be supplied directly on this host.',
      );
    const projection = takeWorkspaceMetadataProjection(
      'core.workspace.repository.add',
    );
    if (!projection)
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Choosing a repository folder is unavailable on this host.',
        retry: { kind: 'never' },
      });
    return {
      repository: projectRepository(
        await runWorkspaceMetadataProjection(projection),
      ),
    };
  },
  async removeRepository(input, call) {
    const projection = takeWorkspaceMetadataProjection(
      'core.workspace.repository.remove',
    );
    const { removed } = projection
      ? await runWorkspaceMetadataProjection(projection)
      : await createDesktopWorkspaceRepositoryCommands(
          wireHost(call, async () => {
            await admitWorkspace(input.workspaceId, 'not-found');
            await admitPersonalRepositories(input.workspaceId);
          }),
          refuseOrganizationOwned,
        ).remove({
          ...input,
          source: 'workspace_settings',
          idempotencyKey: call.idempotencyKey,
        });
    return { removed: removed === null ? null : projectRepository(removed) };
  },
};
