import { BrowserWindow } from 'electron';
import {
  IPC_CHANNELS,
  isWorkspaceContext,
  type SetWorkspaceContextRequest,
  type WorkspaceContextSnapshot,
} from '@canopy/desktop-shared/types';
import type { CoreWorkspaceContextSnapshot } from '@canopy/protocol/canopy-core';
import { getWorkspaceContextInDaemon } from '../canopy-runtime/daemon-workspace-items-route';
import { validateId } from '../lib/validation';
import {
  getWorkspaceContextService,
  type WorkspaceContextService,
} from '../lib/workspace-context-service';
import { registerIpcHandler } from './register';
import { sendToWebContents } from '../lib/web-contents-send';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseSetRequest(value: unknown): SetWorkspaceContextRequest {
  if (!isRecord(value) || !isWorkspaceContext(value.context)) {
    throw new Error('Invalid workspace context.');
  }
  if (value.context.kind === 'organization') {
    validateId(value.context.organizationId, 'organization id');
  }
  const { expectedRevision } = value;
  if (expectedRevision === undefined) {
    return { context: value.context };
  }
  if (
    typeof expectedRevision !== 'number' ||
    !Number.isInteger(expectedRevision) ||
    expectedRevision < 0
  ) {
    throw new Error('Invalid workspace context revision.');
  }
  return { context: value.context, expectedRevision };
}

/**
 * Read the workspace context snapshot for `workspace-context:get`, serialized
 * against context mutations and always returning Electron main's authority
 * `accountEpoch` so hydrated windows stay in the same epoch space as
 * `workspace-context:set` responses and `workspace-context:changed` broadcasts.
 *
 * Note: if `getFromDaemon` triggers a lazy `ensureWorkspaceContextSynced`,
 * `onDaemonSynced` may emit a `workspace-context:changed` broadcast before
 * this IPC reply resolves. That ordering is safe because both carry Electron
 * main's `accountEpoch` (serialized by `withSelectionLock`).
 */
export function readWorkspaceContextSnapshotForIpc(
  service: WorkspaceContextService,
  getFromDaemon: (
    inProcess: () => Promise<CoreWorkspaceContextSnapshot>,
  ) => Promise<CoreWorkspaceContextSnapshot> = getWorkspaceContextInDaemon,
): Promise<WorkspaceContextSnapshot> {
  return service.withSelectionLock(async () => {
    const localState = service.getState();
    const localEpoch = service.accountEpoch();
    const daemon = await getFromDaemon(() =>
      Promise.resolve({
        context: localState.context,
        revision: localState.revision,
        organizations: localState.organizations.map((organization) => ({
          id: organization.id,
          name: organization.name,
          ...(organization.logoUrl !== undefined
            ? { logoUrl: organization.logoUrl }
            : {}),
          role: organization.role,
        })),
        accountEpoch: localEpoch,
      }),
    );
    return {
      context: daemon.context,
      revision: daemon.revision,
      organizations: [...daemon.organizations],
      accountEpoch: service.accountEpoch(),
    };
  });
}

export function registerWorkspaceContextHandlers(): void {
  const service = getWorkspaceContextService();
  const snapshot = (): WorkspaceContextSnapshot => ({
    ...service.getState(),
    accountEpoch: service.accountEpoch(),
  });

  service.subscribe((state) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        sendToWebContents(
          window.webContents,
          IPC_CHANNELS.workspaceContextChanged,
          state,
        );
      }
    }
  });

  registerIpcHandler<[], WorkspaceContextSnapshot>(
    IPC_CHANNELS.workspaceContextGet,
    () => readWorkspaceContextSnapshotForIpc(service),
  );

  registerIpcHandler<[unknown], WorkspaceContextSnapshot>(
    IPC_CHANNELS.workspaceContextSet,
    async (_event, request) => {
      const parsed = parseSetRequest(request);
      await service.setContext(parsed.context, parsed.expectedRevision);
      await service.whenIdle();
      return snapshot();
    },
  );
}
