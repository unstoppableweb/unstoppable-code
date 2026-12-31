import { readPersonalProjectConversionPolicy } from '../canopy-cloud/personal-organization-upgrade';
import { isRetiredTemporaryWorkspace } from '@canopy/desktop-shared/lib/workspace-visibility';
import { getObservabilityService } from '../observability';
import { getCanopyCloudCredentials } from '../lib/canopy-cloud-account-store';
import { getRemoteUrlStrict } from '../lib/git';
import { getOrgProjectMaterialization } from '../lib/org-project-materialization';
import { createOrgProjectMigrationPassStore } from '../lib/org-project-migration-passes';
import { getOrgProjectMigrationPassesFilePath } from '../lib/paths';
import { readAllSidebarItemsSnapshot } from '../lib/sidebar-items';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { readWorkspaceOwnership } from '../lib/workspace-persistence';
import { getOrgProjectCatalogService } from './org-project-catalog-service';
import {
  createOrgProjectAutoConversion,
  type OrgProjectAutoConversion,
  type OrgProjectAutoConversionDeps,
  type OrgProjectAutoConversionEvent,
  type OrgProjectAutoConversionWorkspaces,
  type OrgProjectMigrationPassEvent,
} from './org-project-auto-conversion';
import { organizationProjectsAvailable } from '../local-only/hosted-features';

let service: OrgProjectAutoConversion | null = null;

function allowedInThisBuild(): boolean {
  return !(
    __CANOPY_E2E__ && process.env.CANOPY_E2E_ORG_PROJECT_AUTO_CONVERT === 'off'
  );
}

function enabled(): boolean {
  return organizationProjectsAvailable() && allowedInThisBuild();
}

function record(event: OrgProjectAutoConversionEvent): void {
  getObservabilityService().recordSessionDiagnostic({
    version: 1,
    timestamp: new Date().toISOString(),
    kind: 'org_project_auto_conversion',
    sessionKey: 'org-project-auto-conversion',
    projectId: event.workspaceId,
    worktreeId: '',
    chatId: '',
    providerType: 'unknown',
    orgProjectAutoConversionOutcome: event.outcome,
    ...(event.outcome === 'converted'
      ? {}
      : { orgProjectAutoConversionReason: event.reason }),
    ...(event.outcome === 'failed'
      ? { orgProjectAutoConversionRetry: event.retry }
      : {}),
    ...(event.organizationId === undefined
      ? {}
      : { orgProjectAutoConversionOrganizationId: event.organizationId }),
    ...(event.projectId === undefined
      ? {}
      : { orgProjectAutoConversionProjectId: event.projectId }),
    ...(event.outcome === 'skipped' && event.organizationCount !== undefined
      ? { orgProjectAutoConversionOrganizationCount: event.organizationCount }
      : {}),
  });
}

function recordPass(event: OrgProjectMigrationPassEvent): void {
  getObservabilityService().recordAppDiagnostic({
    version: 1,
    timestamp: new Date().toISOString(),
    kind: 'org_project_migration_pass',
    orgProjectMigrationPassOutcome: event.outcome,
    orgProjectMigrationPassOrganizationId: event.organizationId,
    ...(event.outcome === 'started'
      ? { orgProjectMigrationPassWorkspaceCount: event.workspaceCount }
      : { orgProjectMigrationPassCompletion: event.completion }),
  });
}

function createProductionDeps(): OrgProjectAutoConversionDeps {
  return {
    enabled,
    access: async (): Promise<
      Awaited<ReturnType<OrgProjectAutoConversionDeps['access']>>
    > => {
      try {
        const credentials = await getCanopyCloudCredentials();
        const policy = await readPersonalProjectConversionPolicy(
          credentials.account?.id ?? '',
        );
        return {
          accountId: policy.accountId,
          capabilities: credentials.capabilities,
          organizationIds: policy.organizationIds,
          excludedOrganizationIds: policy.excludedOrganizationIds,
        };
      } catch {
        return { accountId: null, capabilities: [], organizationIds: [] };
      }
    },
    loadCatalog: (organizationId) =>
      getOrgProjectCatalogService().list({
        kind: 'organization',
        organizationId,
      }),
    readWorkspaces: async (): Promise<OrgProjectAutoConversionWorkspaces> => {
      const snapshot = await readAllSidebarItemsSnapshot();
      return {
        items: snapshot.file.items.map((item) => ({
          id: item.id,
          repoPath: item.type === 'single-repo' ? item.repoPath : null,
          ...(item.type === 'multi-repo'
            ? {
                retired: isRetiredTemporaryWorkspace(item),
                temporary: item.temporary,
                repoPaths: Array.from(
                  new Set(
                    [
                      item.sourceRepoPath,
                      ...item.repos.map((repo): string => repo.repoPath),
                    ].flatMap((path): string[] => (path ? [path] : [])),
                  ),
                ),
              }
            : {}),
          owner: item.owner,
        })),
        indexedIds:
          snapshot.indexAuthority === 'ok' ||
          snapshot.indexAuthority === 'absent'
            ? snapshot.indexedWorkspaceIds
            : null,
      };
    },
    readOwnership: readWorkspaceOwnership,
    readRemoteUrl: getRemoteUrlStrict,
    convert: (request, options) =>
      getOrgProjectMaterialization().convertWorkspace(request, options),
    convertMultiRepo: (request, options) =>
      getOrgProjectMaterialization().convertMultiRepoWorkspace(
        request,
        options,
      ),
    record,
    reportFailure: reportOrgProjectAutoConversionFailure,
    passes: createOrgProjectMigrationPassStore(
      getOrgProjectMigrationPassesFilePath,
    ),
    recordPass,
    now: (): number => Date.now(),
  };
}

export function startOrgProjectAutoConversion(): void {
  if (service) return;
  const current = createOrgProjectAutoConversion(createProductionDeps());
  service = current;
  getOrgProjectCatalogService().subscribe((snapshot): void => {
    if (snapshot.context.startsWith('org:')) current.trigger();
  });
  getWorkspaceContextService().subscribe((state): void => {
    if (state.reason !== 'switch') current.trigger();
  });
  current.start();
}

export function reportOrgProjectAutoConversionFailure(error: unknown): void {
  try {
    getObservabilityService().recordAppDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind: 'startup_background_task_failed',
      reason: 'org_project_auto_conversion',
      error: error instanceof Error ? error.message : String(error),
    });
  } catch {}
}

export async function convertOrgProjectCombinationNow(
  workspaceId: string,
): Promise<OrgProjectAutoConversionEvent | null> {
  try {
    if (!service || !enabled()) return null;
    return await service.convertNow(workspaceId);
  } catch (error) {
    reportOrgProjectAutoConversionFailure(error);
    return null;
  }
}

export function requestOrgProjectAutoConversion(): void {
  try {
    service?.trigger();
  } catch (error) {
    reportOrgProjectAutoConversionFailure(error);
  }
}
