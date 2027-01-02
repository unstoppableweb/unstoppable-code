import {
  AgentPortError,
  type AgentActionCall,
  type AgentInventorySyncPort,
  type AgentInventorySyncState,
  type AgentInventorySyncWriteResult,
} from '@canopy/agent-actions';
import type { RemoteControlState } from '@canopy/desktop-shared/types/remote-control';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol/ui-labels';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import type { SendableBrowserWindow } from '../lib/window-send';
import {
  ApprovalRequestEndedError,
  requestApprovalDecision,
  type ApprovalBridgeResult,
} from '../approvals/prompt-bridge';
import { cancelApproval } from '../approvals/pending-approvals';
import { peekCanopyCloudAccountId } from '../lib/canopy-cloud-account-store';

export const INVENTORY_SYNC_TURN_OFF_TITLE = 'Stop syncing lists to the web?';
export const INVENTORY_SYNC_TURN_OFF_DESCRIPTION =
  "This computer's synced plugin, MCP server and pipeline lists are removed from the web. Turn it back on to sync them again.";

const TURN_OFF_TIMEOUT_MS = 120_000;
const TOOL_NAME = 'inventory_sync.set_enabled';

type RemoteControlServiceLike = {
  getState(request?: { discover?: boolean }): Promise<RemoteControlState>;
  setInventorySyncEnabled(enabled: boolean): Promise<RemoteControlState>;
};

export interface DesktopInventorySyncPortDeps {
  service: () => Promise<RemoteControlServiceLike | null>;
  accountId: () => string | null | undefined;
  requestApproval: typeof requestApprovalDecision;
  cancelApproval: (requestId: string, reason: string) => boolean;
}

export function projectInventorySyncState(
  state: RemoteControlState,
): AgentInventorySyncState {
  const enabled = state.inventorySyncEnabled ?? true;
  return {
    enabled,
    allowIncoming: state.allowIncoming,
    signedIn: state.signedIn,
    syncing: enabled && state.allowIncoming && state.signedIn,
    pausedReason: enabled && !state.allowIncoming ? 'allow_incoming_off' : null,
    deleteStatus: state.inventoryDeleteStatus ?? 'idle',
  };
}

function approvalWindow(
  call: AgentActionCall<CanopyInjectedToolRuntime>,
): SendableBrowserWindow | null {
  const window =
    call.host.worktreeActionRuntime?.getWindow() ??
    call.host.approvalWindow?.() ??
    null;
  return window && !window.isDestroyed() ? window : null;
}

async function askToTurnOff(
  deps: DesktopInventorySyncPortDeps,
  call: AgentActionCall<CanopyInjectedToolRuntime>,
): Promise<void> {
  const scope = call.scope;
  if (!scope)
    throw new AgentPortError(
      'surface_unavailable',
      'There is no chat to ask for approval in.',
    );
  if (!approvalWindow(call))
    throw new AgentPortError(
      'surface_unavailable',
      'There is no window to ask for approval in.',
    );
  const signal = call.signal;
  if (signal?.aborted)
    throw new AgentPortError(
      'authorization_conflict',
      'The request was cancelled before it was approved.',
    );
  let approvalId: string | undefined;
  const cancel = (): void => {
    if (approvalId)
      deps.cancelApproval(approvalId, 'inventory_sync_turn_off_cancelled');
  };
  signal?.addEventListener('abort', cancel, { once: true });
  let result: ApprovalBridgeResult;
  try {
    result = await deps.requestApproval({
      sessionKey: `${scope.workspaceId}/${scope.worktreeId}/${scope.chatId}`,
      getWindow: () => approvalWindow(call),
      timeoutMs: TURN_OFF_TIMEOUT_MS,
      event: {
        projectId: scope.workspaceId,
        worktreeId: scope.worktreeId,
        chatId: scope.chatId,
        provider: 'claude',
        ...(call.toolUseId ? { toolUseId: call.toolUseId } : {}),
        title: INVENTORY_SYNC_TURN_OFF_TITLE,
        description: INVENTORY_SYNC_TURN_OFF_DESCRIPTION,
        details: {
          kind: 'tool',
          toolName: TOOL_NAME,
          inputSummary: INVENTORY_SYNC_TURN_OFF_TITLE,
        },
      },
      revalidate: () => Promise.resolve('prompt'),
      onRegistered: (id) => {
        approvalId = id;
        if (signal?.aborted) cancel();
      },
    });
  } catch (error) {
    if (error instanceof ApprovalRequestEndedError) {
      if (error.message === 'approval_no_client')
        throw new AgentPortError(
          'surface_unavailable',
          'There is no window to ask for approval in.',
        );
      throw new AgentPortError(
        'authorization_conflict',
        'The person did not approve turning off syncing.',
      );
    }
    throw new AgentPortError(
      'execution_failed',
      'Could not ask for approval to turn off syncing.',
    );
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
  if (result.kind !== 'decision' || result.decision.behavior !== 'allow')
    throw new AgentPortError(
      'authorization_conflict',
      'The person declined turning off syncing.',
    );
}

export function createDesktopInventorySyncPort(
  deps: DesktopInventorySyncPortDeps,
): AgentInventorySyncPort<CanopyInjectedToolRuntime> {
  const requireService = async (): Promise<RemoteControlServiceLike> => {
    const service = await deps.service();
    if (!service)
      throw new AgentPortError(
        'surface_unavailable',
        `${REMOTE_CONTROL_LABEL} is not running.`,
      );
    return service;
  };
  let commits: Promise<unknown> = Promise.resolve();
  const serialized = <T>(run: () => Promise<T>): Promise<T> => {
    const next = commits.then(run, run);
    commits = next.catch((): void => undefined);
    return next;
  };
  return {
    getState: async (): Promise<AgentInventorySyncState> =>
      projectInventorySyncState(
        await (await requireService()).getState({ discover: false }),
      ),
    setEnabled: async (
      request,
      call,
    ): Promise<AgentInventorySyncWriteResult> => {
      const service = await requireService();
      const before = await service.getState({ discover: false });
      const state = projectInventorySyncState(before);
      if (!before.signedIn)
        throw new AgentPortError(
          'authentication_failed',
          'Sign in to change syncing.',
        );
      if (state.enabled === request.enabled)
        return { changed: false, stateAtCommit: state };
      if (request.enabled) {
        if (!before.allowIncoming)
          throw new AgentPortError(
            'validation_failed',
            `Turn on "Allow your other devices to control this computer" in Settings → ${REMOTE_CONTROL_LABEL} before syncing lists to the web.`,
          );
        return {
          changed: true,
          stateAtCommit: projectInventorySyncState(
            await service.setInventorySyncEnabled(true),
          ),
        };
      }
      const accountBefore = deps.accountId();
      if (!accountBefore)
        throw new AgentPortError(
          'authentication_failed',
          accountBefore === undefined
            ? "Couldn't confirm the signed-in account. Try again."
            : 'Sign in to change syncing.',
        );
      await askToTurnOff(deps, call);
      if (call.signal?.aborted)
        throw new AgentPortError(
          'authorization_conflict',
          'The request was cancelled.',
        );
      return serialized(async (): Promise<AgentInventorySyncWriteResult> => {
        const after = await service.getState({ discover: false });
        if (!after.signedIn || deps.accountId() !== accountBefore)
          throw new AgentPortError(
            'authentication_failed',
            'The signed-in account changed while waiting for approval.',
          );
        const current = projectInventorySyncState(after);
        if (!current.enabled) return { changed: false, stateAtCommit: current };
        return {
          changed: true,
          stateAtCommit: projectInventorySyncState(
            await service.setInventorySyncEnabled(false),
          ),
        };
      });
    },
  };
}

export const desktopInventorySyncPort = createDesktopInventorySyncPort({
  service: async () => {
    const { getRemoteControlRuntime } =
      await import('../remote-control/electron-remote-control');
    return getRemoteControlRuntime()?.service ?? null;
  },
  accountId: peekCanopyCloudAccountId,
  requestApproval: requestApprovalDecision,
  cancelApproval,
});
