import type { CanopyHandlerContext, RuntimeModule } from '@canopy/core-runtime';
import type { CloudAccountAuthorityRead } from '@canopy/core-runtime/node/cloud-account/authority';
import type { GitRepositoryReader } from '@canopy/core-runtime/node/git/repository-reads';
import type { OrgProjectCatalogService } from '@canopy/core-runtime/node/org-projects/catalog-service';
import { createCoreOrgProjectFolderInspectionModule } from '@canopy/core-runtime/node/org-projects/folder-inspection';
import {
  createCoreOrgMemberMultiRepoModule,
  type CoreOrgMemberMultiRepoDeps,
} from '@canopy/core-runtime/node/org-projects/member-multi-repo-create';
import type { CanopyJsonSourcePort } from '@canopy/core-runtime/node/script/canopy-json-port';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import { memberProjectEffects } from './multi-repo-owner';
import { isOrgTeamsLapsed } from '@canopy/protocol/canopy-server/org-billing-state-parsing';
import {
  CORE_ORG_PROJECT_MEMBER_MULTI_REPO_GRANTS,
  CORE_ORG_PROJECT_MEMBER_MULTI_REPO_INSTRUCTION_DEFINITIONS,
  CoreOrgProjectFolderInspectResultSchema,
} from '@canopy/protocol/canopy-core';

const ORG_PROJECTS_CAPABILITY = 'org-projects-v1';
const ORG_MEMBER_CODE_PROJECTS_CAPABILITY = 'org-member-code-projects-v1';

export const DAEMON_ORG_MEMBER_MULTI_REPO_OPERATIONS = Object.freeze(
  Object.keys(CORE_ORG_PROJECT_MEMBER_MULTI_REPO_INSTRUCTION_DEFINITIONS),
);

export const DAEMON_ORG_MEMBER_MULTI_REPO_CALLER_GRANTS = [
  CORE_ORG_PROJECT_MEMBER_MULTI_REPO_GRANTS.write,
] as const;

export interface DaemonOrgMemberMultiRepoHostOverrides {
  readonly eligible?: CoreOrgMemberMultiRepoDeps['eligible'];
  readonly inspect?: CoreOrgMemberMultiRepoDeps['inspect'];
  readonly workspace?: CoreOrgMemberMultiRepoDeps['workspace'];
  readonly materialization?: CoreOrgMemberMultiRepoDeps['materialization'];
}

export interface DaemonOrgMemberMultiRepoOptions {
  readonly dataRoot: string;
  readonly os: string | null;
  readonly owner?: PipelineOwnerChannel;
  readonly selectedOrganizationId?: () => Promise<string | undefined>;
  readonly organizationProjectsAvailable: () => boolean;
  readonly readAccount?: () => Promise<CloudAccountAuthorityRead>;
  readonly catalog?: Pick<OrgProjectCatalogService, 'peek' | 'refresh'>;
  readonly git: () => GitRepositoryReader | undefined;
  readonly gitTimeoutMs: number;
  readonly canopyJson: CanopyJsonSourcePort;
  readonly overrides?: DaemonOrgMemberMultiRepoHostOverrides;
}

export async function daemonOrgProjectEligible(
  options: Pick<
    DaemonOrgMemberMultiRepoOptions,
    'organizationProjectsAvailable' | 'readAccount'
  >,
  organizationId: string,
  pin: (id: string | null) => void,
  cowork = false,
): Promise<boolean | undefined> {
  if (!options.organizationProjectsAvailable() || !options.readAccount) {
    return false;
  }
  const read = await options.readAccount();
  if (read.kind !== 'ok') return undefined;
  if (!read.record || read.sessionExpired || read.credentialRefused)
    return false;
  pin(read.record.accountId);
  const record = read.record;
  if (!record.organizationIds.includes(organizationId.toLowerCase())) {
    return false;
  }
  if (isOrgTeamsLapsed(record.orgBillingStates, organizationId)) {
    return false;
  }
  const capabilities: unknown = record.entry['capabilities'];
  return (
    Array.isArray(capabilities) &&
    capabilities.includes(ORG_PROJECTS_CAPABILITY) &&
    (cowork || capabilities.includes(ORG_MEMBER_CODE_PROJECTS_CAPABILITY))
  );
}

export function createDaemonOrgMemberMultiRepoModule(
  options: DaemonOrgMemberMultiRepoOptions,
): RuntimeModule | undefined {
  if (
    !options.owner &&
    !(options.overrides?.workspace && options.overrides.materialization)
  )
    return undefined;

  const folderModule = options.catalog
    ? createCoreOrgProjectFolderInspectionModule({
        catalog: options.catalog,
        dataRoot: options.dataRoot,
        git: options.git,
        gitTimeoutMs: options.gitTimeoutMs,
        canopyJson: options.canopyJson,
        platform: options.os,
      })
    : undefined;
  const folderInspectHandler =
    folderModule?.handlers.queries['core.orgProject.folder.inspect'];

  return createCoreOrgMemberMultiRepoModule(({ attemptId }) => {
    let accountId: string | undefined;
    const effects = memberProjectEffects(
      options.owner,
      attemptId,
      () => accountId,
    );
    return {
      eligible:
        options.overrides?.eligible ??
        (async (organizationId) => {
          if (
            options.selectedOrganizationId &&
            (await options.selectedOrganizationId()) !== organizationId
          )
            return false;
          return (
            (await daemonOrgProjectEligible(
              options,
              organizationId,
              (id): void => {
                accountId = id ?? undefined;
              },
            )) === true
          );
        }),
      inspect:
        options.overrides?.inspect ??
        (async (organizationId, path, signal) => {
          if (!folderInspectHandler) {
            return { kind: 'refused', reason: 'unreadable' };
          }
          const inspectContext: CanopyHandlerContext = {
            requestId: 'org-member-multi-repo-inspect',
            caller: {
              principalId: 'core-daemon',
              clientInstanceId: 'core-daemon:org-member-multi-repo',
              authorityId: 'core-daemon',
              interfaceKind: 'desktop',
              grants: [],
            },
            metadata: {},
            signal,
          };
          const raw: unknown = await folderInspectHandler(
            { organizationId, path },
            inspectContext,
          );
          return CoreOrgProjectFolderInspectResultSchema.parse(raw);
        }),
      workspace: options.overrides?.workspace ?? effects.workspace,
      materialization:
        options.overrides?.materialization ?? effects.materialization,
    };
  });
}
