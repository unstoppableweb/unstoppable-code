import { hasPersonalOrgProjectRelationship } from '../services/org-project-relationship-service';
import { readPersonalProjectConversionPolicy } from '../canopy-cloud/personal-organization-upgrade';
import {
  isOrgProjectSummary,
  type OrgProjectSummary,
} from '@canopy/protocol/org-projects';
import { getOrgProjectCatalogService } from '../services/org-project-catalog-service';
import { requestCanopyCloudJson } from '../canopy-cloud/client';
import { getDesktopOAuthClientDeviceId } from '../canopy-cloud/oauth-login';
import { getCanopyCloudCredentials } from './canopy-cloud-account-store';
import { getWorkspaceContextService } from './workspace-context-service';
import {
  readPreferencesFile,
  readPreferencesFileDetailed,
} from './preferences-store';
import { readInstallationGeneration } from './installation-generation';
import {
  coworkWorkspaceRootDirFor,
  getActivityScopeRepairFilePath,
  getOrgProjectSetupsDir,
} from './paths';
import {
  enforcementForOrganization,
  resolveEffectiveTelemetrySharing,
} from '@canopy/desktop-shared/lib/telemetry-enforcement';
import { loadStoredTelemetryEnforcementByOrganization } from './telemetry-enforcement-state';
import { createActivityRepairLedger } from './activity-scope-repair';
import {
  readAllSidebarItems,
  readAllSidebarItemsSnapshot,
  readWorkspaceIndexEntriesWithAuthority,
} from './sidebar-items';
import { resolveGitHubTokenWithSource } from './github-auth';
import {
  cloneRepoWithProgress,
  getRemoteUrlStrict,
  initLocalRepo,
} from './git';
import {
  readAttachedRepositories,
  readWorkspaceOwnership,
} from './workspace-persistence';
import {
  recordWorkspaceOwner,
  refreshOrganizationOwner,
  releaseAdoptedWorkspace,
} from './workspace-ownership';
import { recordOrganizationPrivateMemory } from './workspace-private-memory';
import {
  buildWorkspaceId,
  createBoundMultiRepoSetupWorkspace,
  createBoundSingleRepoWorkspace,
} from './workspace-service';
import { multiRepoSetupManifest } from './org-project-multi-repo';
import type { OrgProjectMaterializationDeps } from './org-project-materialization';
import { getOrgCoworkCreator } from './org-cowork-create-deps';
import type { TelemetrySharingPreferences } from '@canopy/desktop-shared/types';
import { getBackgroundExecutionContextRebinder } from '../services/background-execution-rebinding';
import {
  logMainProcessError,
  logMainProcessInfo,
} from './main-process-logging';
import { app } from 'electron';
import { parseOrgProjectSetupPause } from './org-project-setup-journal';
import { reportActivityMove } from './org-project-activity-move-report';
import { settleAll } from '@canopy/desktop-shared/node/lib/detached-work';
import { assertImportFolderExists } from '@canopy/desktop-shared/node/lib/import-folder';
import { organizationProjectsAvailable } from '../local-only/hosted-features';
import { deleteWorkspaceById } from './workspace-deletion';

export const ORG_PROJECT_CLONE_TIMEOUT_MS = 12 * 60 * 1000;

export function createProductionDeps(): OrgProjectMaterializationDeps {
  return {
    catalog: getOrgProjectCatalogService(),
    cowork: {
      setUp: (input) => getOrgCoworkCreator().setUp(input),
    },
    cloud: {
      claim: async (projectId, request, credentialContext) =>
        requestCanopyCloudJson(
          `/api/v1/projects/${projectId}/instances/claim`,
          {
            method: 'POST',
            body: JSON.stringify(request),
            credentialContext:
              credentialContext ?? (await getCanopyCloudCredentials()),
          },
        ),
      complete: async (instanceId, request, credentialContext) =>
        requestCanopyCloudJson(
          `/api/v1/projects/instances/${instanceId}/complete`,
          {
            method: 'POST',
            body: JSON.stringify(request),
            credentialContext:
              credentialContext ?? (await getCanopyCloudCredentials()),
          },
        ),
      detach: async (instanceId, credentialContext, fence) =>
        requestCanopyCloudJson(
          `/api/v1/projects/instances/${instanceId}/detach${fence ? `?${new URLSearchParams({ operationId: fence.operationId, fencingGeneration: String(fence.fencingGeneration) })}` : ''}`,
          {
            method: 'POST',
            credentialContext:
              credentialContext ?? (await getCanopyCloudCredentials()),
          },
        ),
      createMemberMultiRepoProject: async (
        request,
        credentialContext,
      ): Promise<OrgProjectSummary> => {
        const project: unknown = await requestCanopyCloudJson(
          '/api/v1/projects/member/multi-repo',
          {
            method: 'POST',
            body: JSON.stringify(request),
            credentialContext:
              credentialContext ?? (await getCanopyCloudCredentials()),
          },
        );
        if (!isOrgProjectSummary(project))
          throw new Error('Invalid member multi-repo project response');
        return project;
      },
      createMemberCoworkProject: async (
        request,
      ): Promise<OrgProjectSummary> => {
        const project: unknown = await requestCanopyCloudJson(
          '/api/v1/projects/member',
          {
            method: 'POST',
            body: JSON.stringify(request),
            credentialContext: await getCanopyCloudCredentials(),
          },
        );
        if (!isOrgProjectSummary(project))
          throw new Error('Invalid member Cowork project response');
        return project;
      },
      moveActivity: async (projectId, request, credentialContext) =>
        requestCanopyCloudJson(
          `/api/v1/projects/${projectId}/activity-transfer`,
          {
            method: 'POST',
            body: JSON.stringify(request),
            credentialContext:
              credentialContext ?? (await getCanopyCloudCredentials()),
          },
        ),
      returnPersonalActivity: async (request) =>
        requestCanopyCloudJson('/api/v1/projects/personal/activity-return', {
          method: 'POST',
          body: JSON.stringify(request),
          credentialContext: await getCanopyCloudCredentials(),
        }),
    },
    activityRepair: {
      sharingFor: async (
        organizationId,
      ): Promise<TelemetrySharingPreferences | null> => {
        try {
          const [read, byOrganization] = await settleAll([
            readPreferencesFileDetailed(),
            loadStoredTelemetryEnforcementByOrganization(),
          ]);
          if (read.authority === 'unreadable') return null;
          if (
            read.preferences.dataSharingOptInHistory?.some(
              (entry) => entry.sharing.metadata !== 'organization',
            )
          ) {
            return {
              ...read.preferences.telemetrySharing,
              metadata: 'private',
            };
          }
          return resolveEffectiveTelemetrySharing(
            read.preferences.telemetrySharing,
            enforcementForOrganization(byOrganization, organizationId),
          );
        } catch {
          return null;
        }
      },
      ledger: createActivityRepairLedger(getActivityScopeRepairFilePath),
    },
    git: {
      initializeRoot: (path, name, repositories) =>
        initLocalRepo(
          path,
          name,
          repositories ? multiRepoSetupManifest(repositories) : undefined,
        ),
      clone: (url, destination, options) =>
        cloneRepoWithProgress(url, destination, {
          ...options,
          nonInteractive: true,
          timeoutMs: ORG_PROJECT_CLONE_TIMEOUT_MS,
        }),
    },
    workspace: {
      createBoundMultiRepoWorkspace: async (input): Promise<void> => {
        await createBoundMultiRepoSetupWorkspace(input);
      },
      createBoundCopyWorkspace: async ({
        path,
        localWorkspaceId,
        owner,
      }): Promise<void> => {
        await assertImportFolderExists(path);
        const { items } = await readAllSidebarItems();
        const copy = items.find((item) => item.id === localWorkspaceId);
        if (copy?.type !== 'multi-repo' || copy.sourceRepoPath !== path)
          throw new Error('The project copy is no longer in the app');
        await refreshOrganizationOwner({
          workspaceId: localWorkspaceId,
          source: 'org_project_reclaim',
          owner,
        });
      },
      removeBoundCopyWorkspace: async (
        localWorkspaceId,
        instanceId,
      ): Promise<boolean> => {
        const current = await readWorkspaceOwnership(localWorkspaceId);
        if (current.authority === 'absent') return true;
        if (
          current.authority !== 'ok' ||
          current.owner?.instanceId !== instanceId
        )
          return false;
        await deleteWorkspaceById(localWorkspaceId, 'shared_container_fork');
        return true;
      },
      buildLocalWorkspaceId: buildWorkspaceId,
      applyManagedPrivateMemory: async (input): Promise<void> => {
        await recordOrganizationPrivateMemory(input);
      },
      createBoundWorkspace: async (
        path,
        localWorkspaceId,
        owner,
        preferredName,
      ): Promise<void> => {
        await createBoundSingleRepoWorkspace({
          repoPath: path,
          ...(preferredName !== undefined && { preferredName }),
          owner,
          localWorkspaceId,
        });
      },
      removeBoundWorkspace: (localWorkspaceId, instanceId): Promise<boolean> =>
        releaseAdoptedWorkspace({
          workspaceId: localWorkspaceId,
          source: 'org_project_adoption_rollback',
          instanceId,
        }),
      readOwnership: readWorkspaceOwnership,
      updateOwnership: (workspaceId, update) =>
        recordWorkspaceOwner({
          workspaceId,
          source: 'org_project_materialization',
          update,
        }),
      readRemoteUrl: getRemoteUrlStrict,
    },
    backgroundExecution: {
      ownershipChanged: async (change): Promise<void> => {
        await getBackgroundExecutionContextRebinder()
          .rebindWorkspace(change, 'ownership-change')
          .catch((error: unknown): void => {
            logMainProcessError(
              'Failed to move background items with a project that changed owner:',
              error,
            );
          });
      },
    },
    reportActivityMove,
    resolveDeviceId: getDesktopOAuthClientDeviceId,
    readInstallationGeneration,
    now: (): string => new Date().toISOString(),
    paths: {
      setupsDir: getOrgProjectSetupsDir,
      coworkRootDir: coworkWorkspaceRootDirFor,
    },
    automaticConversionAllowed: async (
      organizationId,
      accountId,
    ): Promise<boolean> => {
      const policy = await readPersonalProjectConversionPolicy(accountId);
      return (
        policy.organizationIds.includes(organizationId) &&
        !policy.excludedOrganizationIds.includes(organizationId)
      );
    },
    access: async (): Promise<
      Awaited<ReturnType<OrgProjectMaterializationDeps['access']>>
    > => {
      const credentials = await getCanopyCloudCredentials();
      return {
        context: getWorkspaceContextService().getState().context,
        accountId: credentials.account?.id ?? '',
        enabled: organizationProjectsAvailable(),
        capabilities: credentials.capabilities,
      };
    },
    preferences: readPreferencesFile,
    readItems: async () => (await readAllSidebarItems()).items,
    readAttachedRepositories,
    readIndexedAttachedRepositories: async () => {
      const index = await readWorkspaceIndexEntriesWithAuthority();
      if (index.authority !== 'ok' && index.authority !== 'absent')
        throw new Error('attached repositories could not be read');
      return readAttachedRepositories(index.entries, { requireComplete: true });
    },
    readItemsSnapshot: async (): Promise<
      Awaited<ReturnType<OrgProjectMaterializationDeps['readItemsSnapshot']>>
    > => {
      const snapshot = await readAllSidebarItemsSnapshot();
      return {
        items: snapshot.file.items,
        authority: snapshot.authority,
        everyItemLoaded:
          snapshot.file.items.length === snapshot.indexedWorkspaceIds.length,
      };
    },
    hasPersonalRelationship: hasPersonalOrgProjectRelationship,
    resolveTokenSource: async () =>
      (await resolveGitHubTokenWithSource()).source,
    cloneBase: __CANOPY_E2E__
      ? process.env.CANOPY_E2E_ORG_PROJECT_CLONE_BASE
      : undefined,
    checkpointed: async (journal, phase): Promise<void> => {
      logMainProcessInfo(
        `[org-project-setup] journal=${journal.journalId} project=${journal.projectId} phase=${phase}`,
      );
      const pause = app.isPackaged
        ? null
        : parseOrgProjectSetupPause(
            process.env.CANOPY_DEV_ORG_PROJECT_SETUP_PAUSE,
          );
      if (pause?.phase !== phase) return;
      logMainProcessInfo(
        `[org-project-setup] pausing ${pause.ms / 1000}s after phase=${phase}`,
      );
      await new Promise<void>((resolve): void => {
        setTimeout(resolve, pause.ms);
      });
    },
  };
}
