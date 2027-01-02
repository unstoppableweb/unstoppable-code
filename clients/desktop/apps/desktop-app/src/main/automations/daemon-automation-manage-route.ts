import { isOneTimeChatPrompt } from '@canopy/desktop-shared/types';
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
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type {
  ApproveAutomationSharedPipelineReviewRequest,
  AutomationCreateRequest,
  AutomationDeleteRequest,
  AutomationMutationResponse,
  AutomationRunNowRequest,
  AutomationScheduleMoveResponse,
  AutomationsListResponse,
  AutomationUpdateRequest,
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
import {
  ensureDaemonPipelineOwnerSettlement,
  retryDaemonPipelineOwnerSettlement,
} from '../pipelines/daemon-pipeline-owner';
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
  sendAutomationManageUpdate,
  toAutomationManageCreateRequest,
  withAutomationManageTicket,
} from './automation-manage-route-core';
import {
  AUTOMATIONS_NOT_OFFERED,
  AUTOMATIONS_TRY_AGAIN,
  automationsSetupFailureMessage,
} from './daemon-automation-unavailable';
import type { SharedAutomationInstaller } from './shared-automation-install';

export const DAEMON_AUTOMATION_MANAGE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const lifetime = new AbortController();

const PROVEN_ONLY = 'core.automation.manage.list';

function unavailable(error: unknown, message: string): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message,
      retry: { kind: 'never' },
    },
    error,
  );
}

async function manageClient(): Promise<ElectronDaemonClient> {
  const platform = hostPlatformOperatingSystem();
  if (!platform || !DAEMON_AUTOMATION_MANAGE_PLATFORMS[platform])
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'Automations are unavailable on this platform.',
      retry: { kind: 'never' },
    });
  getElectronDaemonHealth().setConsumerEnabled('pipelines', true);
  try {
    const attached = await ensureDaemonPipelineOwnerSettlement().then(
      () => true,
      () => false,
    );
    const { authorityId } = await getElectronDaemonFilesContext();
    const caller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:automation-manage',
      authorityId,
      interfaceKind: 'desktop',
      grants: [AUTOMATION_MANAGE_GRANT],
    };
    const connections = getElectronDaemonConnections();
    let session = await connections.get(caller, lifetime.signal);
    await (attached
      ? ensureDaemonPipelineOwnerSettlement()
      : retryDaemonPipelineOwnerSettlement());
    if (!session.client.manifest.has('operations', PROVEN_ONLY))
      session = await connections.get(caller, lifetime.signal, {
        reprobe: true,
        replacing: [session],
      });
    return session.client;
  } catch (error) {
    throw unavailable(error, automationsSetupFailureMessage(error));
  }
}

function failure(error: unknown): Error {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof CanopyClientError)
    return error.payload.kind === 'capability_unavailable'
      ? unavailable(error, AUTOMATIONS_NOT_OFFERED)
      : new CanopyOperationError(error.payload, error);
  return unavailable(error, AUTOMATIONS_TRY_AGAIN);
}

async function send(
  call: (client: ElectronDaemonClient) => Promise<AutomationManageResult>,
  assertCanSend?: () => void,
): Promise<unknown> {
  let client: ElectronDaemonClient;
  try {
    client = await manageClient();
  } catch (error) {
    throw failure(error);
  }
  assertCanSend?.();
  try {
    return (await call(client)).response;
  } catch (error) {
    throw failure(error);
  }
}

const CHANGES_REOPEN_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const CHANGES_OPEN_MS_THAT_RESETS_BACKOFF = 30_000;

export function watchAutomationManageChanges(
  onRevision: (revision: string | null) => void,
): () => void {
  let stopped = false;
  let handle: { close: () => void } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let attempts = 0;
  const reopenLater = (): void => {
    if (stopped || timer) return;
    const delay =
      CHANGES_REOPEN_DELAYS_MS[
        Math.min(attempts, CHANGES_REOPEN_DELAYS_MS.length - 1)
      ] ?? 30_000;
    attempts += 1;
    timer = setTimeout(() => {
      timer = null;
      void open();
    }, delay);
    timer.unref?.();
  };
  const open = async (): Promise<void> => {
    try {
      const client = await manageClient();
      if (stopped) return;
      const opened = await client.openStream(
        'core.automation.manage.changes',
        { cursor: null },
        {},
      );
      if (stopped) {
        opened.close();
        return;
      }
      handle = opened;
      const openedAt = Date.now();
      opened.onFrame((frame) => {
        if (frame.kind === 'item') {
          onRevision(frame.item.revision);
          return;
        }
        if (handle === opened) handle = null;
        if (Date.now() - openedAt >= CHANGES_OPEN_MS_THAT_RESETS_BACKOFF)
          attempts = 0;
        reopenLater();
      });
    } catch {
      reopenLater();
    }
  };
  void open();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    handle?.close();
    handle = null;
  };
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
  async create(
    request: AutomationCreateRequest,
    caller: SharedAutomationInstaller,
  ): Promise<AutomationMutationResponse> {
    const { composerOwner, ...form } = request;
    if (
      caller.personEditor &&
      isOneTimeChatPrompt(form) &&
      typeof composerOwner !== 'number'
    )
      throw new Error('The sending account changed.');
    if (caller.personEditor && composerOwner !== undefined)
      caller = { ...caller, composerOwner };
    return withAutomationManageTicket('create', caller, async (callerTicket) =>
      readAutomationManageMutation(
        await send((client) =>
          client.instruction('core.automation.manage.create', {
            request: toAutomationManageCreateRequest(form),
            callerTicket,
          }),
        ),
      ),
    );
  },
  delete(
    request: AutomationDeleteRequest,
    caller: SharedAutomationInstaller,
    assertCanRemove?: () => void,
  ): Promise<AutomationMutationResponse> {
    return withAutomationManageTicket('delete', caller, async (callerTicket) =>
      readAutomationManageMutation(
        await send(
          (client) =>
            client.instruction(
              'core.automation.manage.delete',
              automationManageDeleteParams(request, callerTicket),
            ),
          assertCanRemove,
        ),
      ),
    );
  },
  setEnabled(
    request: { readonly id: string; readonly enabled: boolean },
    caller: SharedAutomationInstaller,
  ): Promise<AutomationMutationResponse> {
    return withAutomationManageTicket(
      'setEnabled',
      caller,
      async (callerTicket) =>
        readAutomationManageMutation(
          await send((client) =>
            client.instruction('core.automation.manage.setEnabled', {
              id: request.id,
              enabled: request.enabled,
              callerTicket,
            }),
          ),
        ),
    );
  },
  update(
    request: AutomationUpdateRequest,
    caller: SharedAutomationInstaller,
  ): Promise<AutomationMutationResponse> {
    return sendAutomationManageUpdate(request, caller, (params) =>
      send((client) =>
        client.instruction('core.automation.manage.update', params),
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
