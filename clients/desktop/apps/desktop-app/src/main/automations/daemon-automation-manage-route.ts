import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  AUTOMATION_MANAGE_GRANT,
  type AutomationManageListParams,
  type AutomationManageResult,
} from '@canopy/protocol/canopy-core';
import type {
  ApproveAutomationSharedPipelineReviewRequest,
  AutomationCreateRequest,
  AutomationDeleteRequest,
  AutomationMutationResponse,
  AutomationRunNowRequest,
  AutomationScheduleMoveResponse,
  AutomationsListResponse,
  InstallAutomationCapabilityPackageRequest,
  InstallAutomationPipelinesResponse,
  InstallSharedAutomationRequest,
  InstallSharedAutomationResponse,
  PreviewAutomationPipelinesResponse,
} from '@canopy/desktop-shared/types';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { ensureDaemonPipelineOwnerSettlement } from '../pipelines/daemon-pipeline-owner';
import {
  automationManageApproveParams,
  automationManageDeleteParams,
  automationManageInstallCapabilityPackageParams,
  automationManageInstallSharedParams,
  automationManageMoveParams,
  readAutomationManageCapabilityPackage,
  readAutomationManageInstallShared,
  readAutomationManageList,
  readAutomationManageMove,
  readAutomationManageMutation,
  toAutomationManageCreateRequest,
  withAutomationManageTicket,
} from './automation-manage-route-core';
import type { SharedAutomationInstaller } from './shared-automation-install';

/*
 * CAN-9910 (W611): the Automations page's list, create, delete, Run now and
 * Run in go to core-daemon on every platform (`core.automation.manage.*`),
 * as do (W622) the install dialog's shared install, a capability package's
 * install stages and a shared workflow review's approval.
 * The daemon reads each request against its automation store and answers
 * an unknown schedule itself; main's AutomationsService answers the rest as
 * the store's owner host (`owner.automation.manage`), after reloading a
 * cache read at another store revision. Fail closed: no in-process
 * fallback, and a write that may have been sent is never replayed.
 */
export const DAEMON_AUTOMATION_MANAGE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const lifetime = new AbortController();

async function manageClient(): Promise<ElectronDaemonClient> {
  const platform = hostPlatformOperatingSystem();
  if (!platform || !DAEMON_AUTOMATION_MANAGE_PLATFORMS[platform])
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'Automations are unavailable on this platform.',
      retry: { kind: 'never' },
    });
  getElectronDaemonHealth().setConsumerEnabled('pipelines', true);
  // The daemon answers through main's owner session: open it before asking,
  // so the first request after launch finds main attached.
  await ensureDaemonPipelineOwnerSettlement();
  const { authorityId } = await getElectronDaemonFilesContext();
  const { client } = await getElectronDaemonConnections().get(
    {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:automation-manage',
      authorityId,
      interfaceKind: 'desktop',
      grants: [AUTOMATION_MANAGE_GRANT],
    },
    lifetime.signal,
  );
  return client;
}

/** A daemon refusal keeps its own message; anything else says why plainly. */
function failure(error: unknown): Error {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof CanopyClientError)
    return new CanopyOperationError(error.payload, error);
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message: 'Automations are unavailable. Try again shortly.',
      retry: { kind: 'never' },
    },
    error,
  );
}

async function send(
  call: (client: ElectronDaemonClient) => Promise<AutomationManageResult>,
): Promise<unknown> {
  try {
    return (await call(await manageClient())).response;
  } catch (error) {
    throw failure(error);
  }
}

export const automationManageDaemon = {
  async list(
    request: Omit<AutomationManageListParams, '_meta'>,
  ): Promise<AutomationsListResponse> {
    return readAutomationManageList(
      await send((client) =>
        client.query('core.automation.manage.list', request),
      ),
    );
  },
  create(
    request: AutomationCreateRequest,
    caller: SharedAutomationInstaller,
  ): Promise<AutomationMutationResponse> {
    return withAutomationManageTicket('create', caller, async (callerTicket) =>
      readAutomationManageMutation(
        await send((client) =>
          client.instruction('core.automation.manage.create', {
            request: toAutomationManageCreateRequest(request),
            callerTicket,
          }),
        ),
      ),
    );
  },
  delete(
    request: AutomationDeleteRequest,
    caller: SharedAutomationInstaller,
  ): Promise<AutomationMutationResponse> {
    return withAutomationManageTicket('delete', caller, async (callerTicket) =>
      readAutomationManageMutation(
        await send((client) =>
          client.instruction(
            'core.automation.manage.delete',
            automationManageDeleteParams(request, callerTicket),
          ),
        ),
      ),
    );
  },
  async runNow(
    request: AutomationRunNowRequest,
  ): Promise<AutomationMutationResponse> {
    return readAutomationManageMutation(
      await send((client) =>
        client.instruction('core.automation.manage.runNow', {
          id: request.id,
        }),
      ),
    );
  },
  async moveSchedule(request: {
    readonly id: string;
    readonly to: 'cloud' | 'local';
    readonly destination?: unknown;
    readonly models?: unknown;
  }): Promise<AutomationScheduleMoveResponse> {
    return readAutomationManageMove(
      await send((client) =>
        client.instruction(
          'core.automation.manage.moveSchedule',
          automationManageMoveParams(request),
        ),
      ),
    );
  },
  installShared(
    request: InstallSharedAutomationRequest,
    caller: SharedAutomationInstaller,
  ): Promise<InstallSharedAutomationResponse> {
    return withAutomationManageTicket(
      'installShared',
      caller,
      async (callerTicket) =>
        readAutomationManageInstallShared(
          await send((client) =>
            client.instruction(
              'core.automation.manage.installShared',
              automationManageInstallSharedParams(request, callerTicket),
            ),
          ),
        ),
    );
  },
  async installCapabilityPackage(
    request: InstallAutomationCapabilityPackageRequest,
  ): Promise<
    | InstallAutomationPipelinesResponse
    | PreviewAutomationPipelinesResponse
    | undefined
  > {
    return readAutomationManageCapabilityPackage(
      await send((client) =>
        client.instruction(
          'core.automation.manage.installCapabilityPackage',
          automationManageInstallCapabilityPackageParams(request),
        ),
      ),
    );
  },
  approveSharedPipelineReview(
    request: ApproveAutomationSharedPipelineReviewRequest,
    caller: SharedAutomationInstaller,
  ): Promise<AutomationMutationResponse> {
    return withAutomationManageTicket(
      'approveSharedPipelineReview',
      caller,
      async (callerTicket) =>
        readAutomationManageMutation(
          await send((client) =>
            client.instruction(
              'core.automation.manage.approveSharedPipelineReview',
              automationManageApproveParams(request, callerTicket),
            ),
          ),
        ),
    );
  },
};
