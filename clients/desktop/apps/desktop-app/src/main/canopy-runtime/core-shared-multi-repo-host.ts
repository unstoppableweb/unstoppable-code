import {
  createSharedMultiRepoCoordinator,
  type SharedMultiRepoHost,
  type SharedMultiRepoCreationJournal,
  type SharedMultiRepoPorts,
  type SharedMultiRepoCoordinator,
} from '@canopy/core-runtime/node/workspace/org-shared-multi-repo';
import { requireSharedMultiRepoCaller } from './electron-daemon-shared-multi-repo-access';
import { createSharedMultiRepoJournalStore } from '@canopy/core-runtime/node/workspace/shared-multi-repo-journal';
import {
  prepareSharedMultiRepo,
  SharedMultiRepoUnreadableError,
  type SharedMultiRepoPreparePorts,
  type SharedMultiRepoPrepareWorkspace,
} from '@canopy/core-runtime/node/workspace/shared-multi-repo-prepare';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  isOrgProjectSummary,
  type PreparedSharedMultiRepo,
  type PrepareSharedMultiRepoParams,
  type CreateSharedMultiRepoOrgProjectResponse,
} from '@canopy/protocol/org-projects';
import { getCanopyCloudCredentials } from '../lib/canopy-cloud-account-store';
import { requestCanopyCloudJson } from '../canopy-cloud/client';
import { getDesktopOAuthClientDeviceId } from '../canopy-cloud/oauth-login';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { getOrgProjectCatalogService } from '../services/org-project-catalog-service';
import { readAllSidebarItemsSnapshot } from '../lib/sidebar-items';
import { getRemoteUrlStrict } from '../lib/git';
import { getOrgProjectMaterialization } from '../lib/org-project-materialization';
import { resolveOrgProjectSetupDestination } from '../lib/org-project-setup-destination';
import { getOrgSharedMultiRepoCreationsDir } from '../lib/paths';
import { writeFileAtomically } from '../lib/atomic-file';
import { logMainProcessError } from '../lib/main-process-logging';
import { organizationProjectsAvailable } from '../local-only/hosted-features';

async function identity(
  caller: CanopyCallerDescriptor,
): Promise<{ accountId: string; deviceId: string }> {
  requireSharedMultiRepoCaller(caller);
  const credentials = await getCanopyCloudCredentials();
  if (!credentials.account?.id)
    throw new Error('Sign in to access shared projects');
  return {
    accountId: credentials.account.id,
    deviceId: await getDesktopOAuthClientDeviceId(),
  };
}
async function authorize(
  caller: CanopyCallerDescriptor,
  organizationId: string,
): Promise<void> {
  await identity(caller);
  const credentials = await getCanopyCloudCredentials();
  if (
    !(credentials.organizations ?? []).some((org) => org.id === organizationId)
  )
    throw new Error('Organization access is unavailable');
}
/** Main's ports for the shared prepare decision (also the create coordinator's inspection). */
const desktopPreparePorts: SharedMultiRepoPreparePorts = {
  account: async () => {
    const credentials = await getCanopyCloudCredentials();
    return {
      accountId: credentials.account?.id,
      organizations: credentials.organizations ?? [],
      capabilities: credentials.capabilities,
    };
  },
  workspaces: async () => {
    const inventory = await readAllSidebarItemsSnapshot();
    if (inventory.authority !== 'ok' && inventory.authority !== 'absent')
      throw new SharedMultiRepoUnreadableError();
    return inventory.file.items.map(
      (item): SharedMultiRepoPrepareWorkspace => ({
        id: item.id,
        type: item.type,
        repoPaths:
          item.type === 'single-repo'
            ? [item.repoPath]
            : item.type === 'multi-repo'
              ? item.repos.map((repo) => repo.repoPath)
              : [],
        ...(item.type === 'multi-repo' &&
          item.sourceRepoPath && { sourceRepoPath: item.sourceRepoPath }),
        ...(item.owner?.type === 'organization' && {
          owner: {
            type: 'organization',
            organizationId: item.owner.organizationId,
            projectId: item.owner.projectId,
          },
        }),
      }),
    );
  },
  selectedOrganizationId: () => {
    const selected = getWorkspaceContextService().getState().context;
    return Promise.resolve(
      selected.kind === 'organization' ? selected.organizationId : undefined,
    );
  },
  refreshCatalog: (organizationId) =>
    // Catalog service merges every page before returning a snapshot.
    getOrgProjectCatalogService().refresh(
      { kind: 'organization', organizationId },
      { force: true },
    ),
  remoteUrl: (repoPath) => getRemoteUrlStrict(repoPath),
  organizationProjectsAvailable,
};

export async function prepareDesktopSharedMultiRepo(
  caller: CanopyCallerDescriptor,
  params: PrepareSharedMultiRepoParams,
): Promise<PreparedSharedMultiRepo> {
  await identity(caller);
  return prepareSharedMultiRepo(desktopPreparePorts, params);
}
async function currentCredentials(
  caller: CanopyCallerDescriptor,
  journal: SharedMultiRepoCreationJournal,
): Promise<Awaited<ReturnType<typeof getCanopyCloudCredentials>>> {
  const current = await identity(caller);
  if (
    current.accountId !== journal.accountId ||
    current.deviceId !== journal.deviceId
  )
    throw new Error('The account or desktop changed');
  await authorize(caller, journal.status.organizationId);
  return getCanopyCloudCredentials();
}

let coordinator:
  | ReturnType<typeof createSharedMultiRepoCoordinator>
  | undefined;
export const desktopSharedMultiRepoHost: SharedMultiRepoHost = {
  load(): Promise<SharedMultiRepoCoordinator> {
    coordinator ??= createSharedMultiRepoCoordinator({
      identity,
      authorize,
      inspect: prepareDesktopSharedMultiRepo,
      journal: createSharedMultiRepoJournalStore({
        rootDir: getOrgSharedMultiRepoCreationsDir,
        writeAtomic: (path, content) =>
          writeFileAtomically(path, content, { mode: 0o600 }),
      }),
      now: (): string => new Date().toISOString(),
      reportError: (error): void =>
        logMainProcessError('Shared multi-repo operation failed', error),
      create: async (
        caller,
        journal,
      ): Promise<CreateSharedMultiRepoOrgProjectResponse> => {
        const credentials = await currentCredentials(caller, journal);
        const response: unknown = await requestCanopyCloudJson(
          '/api/v1/projects/shared/multi-repo',
          {
            method: 'POST',
            body: JSON.stringify(journal.params.request),
            credentialContext: credentials,
          },
        );
        if (
          typeof response !== 'object' ||
          response === null ||
          !('creationKey' in response) ||
          typeof response.creationKey !== 'string' ||
          !('project' in response) ||
          !isOrgProjectSummary(response.project)
        )
          throw new Error('Invalid shared creation response');
        return { creationKey: response.creationKey, project: response.project };
      },
      setup: async (caller, journal) => {
        await currentCredentials(caller, journal);
        const projectId = journal.status.projectId;
        if (!projectId)
          return { state: 'setup-failed', errorCode: 'invalid-destination' };
        const materialization = getOrgProjectMaterialization();
        const destinationRoot = await resolveOrgProjectSetupDestination();
        await currentCredentials(caller, journal);
        return new Promise<Awaited<ReturnType<SharedMultiRepoPorts['setup']>>>(
          (resolve, reject) => {
            const unsubscribe = materialization.subscribe((progress): void => {
              if (
                progress.projectId !== projectId ||
                !['ready', 'failed', 'cancelled'].includes(progress.state)
              )
                return;
              unsubscribe();
              resolve({
                state:
                  progress.state === 'ready'
                    ? 'ready'
                    : progress.state === 'cancelled'
                      ? 'setup-cancelled'
                      : progress.errorCode === 'completion-pending'
                        ? 'completion-pending'
                        : 'setup-failed',
                errorCode: progress.errorCode,
              });
            });
            void materialization
              .startSetup(projectId, destinationRoot, {
                organizationId: journal.status.organizationId,
                accountId: journal.accountId,
                deviceId: journal.deviceId,
              })
              .catch((error: unknown): void => {
                unsubscribe();
                reject(
                  error instanceof Error
                    ? error
                    : new Error('Setup unavailable'),
                );
              });
          },
        );
      },
      refresh: async (organizationId): Promise<void> => {
        await getOrgProjectCatalogService().refresh(
          { kind: 'organization', organizationId },
          { force: true },
        );
      },
    });
    return Promise.resolve(coordinator);
  },
};

/** Startup recovery is a host lifecycle effect, never a status-query effect. */
export async function resumeDesktopSharedMultiRepoCreations(): Promise<void> {
  const credentials = await getCanopyCloudCredentials();
  if (!credentials.account?.id) return;
  const service = await desktopSharedMultiRepoHost.load();
  await service.resumePending({
    principalId: 'local-desktop-user',
    authorityId: 'local-desktop',
    clientInstanceId: 'shared-multi-repo-startup',
    interfaceKind: 'desktop',
    grants: ['core.workspace.read', 'core.workspace.write'],
  });
}
