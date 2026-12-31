import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CORE_ORG_PROJECT_MEMBER_MULTI_REPO_GRANTS,
  type CoreOrgProjectMemberMultiRepoCreateParams,
  type CoreOrgProjectMemberMultiRepoCreateResult,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { getDataDir, isSameDataRoot } from './paths';

export const DAEMON_ORG_MEMBER_MULTI_REPO_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const DAEMON_ORG_MEMBER_MULTI_REPO_CLIENT_ID =
  'electron-main:org-member-multi-repo-create';

const CREATE_TIMEOUT_MS = 120_000;
const lifetime = new AbortController();

function unavailableError(): Error {
  return new Error(
    "The background service couldn't create the organization multi-repo project. Try again.",
  );
}

export function selectDaemonOrgMemberMultiRepoCreate(): boolean {
  return DAEMON_ORG_MEMBER_MULTI_REPO_PLATFORMS[hostPlatformOperatingSystem()];
}

async function connect(signal: AbortSignal): Promise<ElectronDaemonClient> {
  const health = getElectronDaemonHealth();
  if (health.isLatched()) throw unavailableError();
  const context = await getElectronDaemonFilesContext();
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    throw unavailableError();
  }
  const connection = await getElectronDaemonConnections().get(
    {
      principalId: 'local-desktop-user',
      clientInstanceId: DAEMON_ORG_MEMBER_MULTI_REPO_CLIENT_ID,
      interfaceKind: 'desktop',
      authorityId: context.authorityId,
      grants: [CORE_ORG_PROJECT_MEMBER_MULTI_REPO_GRANTS.write],
    },
    signal,
  );
  return connection.client;
}

export async function createOrgMemberMultiRepoProjectInDaemon(
  request: CoreOrgProjectMemberMultiRepoCreateParams,
): Promise<CoreOrgProjectMemberMultiRepoCreateResult> {
  if (!selectDaemonOrgMemberMultiRepoCreate()) throw unavailableError();
  const signal = AbortSignal.any([
    lifetime.signal,
    AbortSignal.timeout(CREATE_TIMEOUT_MS),
  ]);
  const client = await connect(signal);
  const { withMemberProjectAttempt } =
    await import('../canopy-runtime/core-shared-multi-repo-host');
  return withMemberProjectAttempt(
    request,
    (attemptId) =>
      client.instruction(
        'core.orgProject.memberMultiRepo.create',
        { ...request, attemptId },
        { signal },
      ),
    (localWorkspaceId): CoreOrgProjectMemberMultiRepoCreateResult => ({
      ok: false,
      code: 'setup-failed',
      localWorkspaceId,
      conversionCode: 'conversion-failed',
    }),
  );
}
