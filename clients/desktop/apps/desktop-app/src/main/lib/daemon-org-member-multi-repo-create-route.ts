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

export function selectDaemonOrgMemberMultiRepoCreate(
  options: { readonly os?: PlatformOperatingSystem } = {},
): boolean {
  return DAEMON_ORG_MEMBER_MULTI_REPO_PLATFORMS[
    options.os ?? hostPlatformOperatingSystem()
  ];
}

export interface OrgMemberMultiRepoDaemonRouteDeps {
  readonly os?: () => PlatformOperatingSystem;
  readonly withAttempt?: <T>(
    request: CoreOrgProjectMemberMultiRepoCreateParams,
    send: (attemptId: string) => Promise<T>,
    recover?: (localWorkspaceId: string) => T,
  ) => Promise<T>;
  readonly isLatched?: () => boolean;
  readonly getClient?: (
    signal: AbortSignal,
  ) => Promise<Pick<ElectronDaemonClient, 'instruction'>>;
}

async function connectDefault(
  signal: AbortSignal,
): Promise<ElectronDaemonClient> {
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
  options: { readonly signal?: AbortSignal } = {},
  deps: OrgMemberMultiRepoDaemonRouteDeps = {},
): Promise<CoreOrgProjectMemberMultiRepoCreateResult> {
  const os = (deps.os ?? hostPlatformOperatingSystem)();
  if (!selectDaemonOrgMemberMultiRepoCreate({ os })) throw unavailableError();
  if (deps.isLatched?.() === true) {
    throw unavailableError();
  }
  const signal = options.signal
    ? AbortSignal.any([
        lifetime.signal,
        options.signal,
        AbortSignal.timeout(CREATE_TIMEOUT_MS),
      ])
    : AbortSignal.any([
        lifetime.signal,
        AbortSignal.timeout(CREATE_TIMEOUT_MS),
      ]);
  const client = await (deps.getClient ?? connectDefault)(signal);
  const withAttempt =
    deps.withAttempt ??
    (await import('../canopy-runtime/core-shared-multi-repo-host'))
      .withMemberProjectAttempt;
  return withAttempt(
    request,
    (attemptId) =>
      client.instruction(
        'core.orgProject.memberMultiRepo.create',
        { ...request, attemptId },
        { signal },
      ),
    // A workspace added before a timeout or lost reply stays resumable.
    (localWorkspaceId): CoreOrgProjectMemberMultiRepoCreateResult => ({
      ok: false,
      code: 'setup-failed',
      localWorkspaceId,
      conversionCode: 'conversion-failed',
    }),
  );
}
