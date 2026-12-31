import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  MANAGED_DELEGATION_GRANTS,
  WORKER_AGENT_SUBAGENT_CONTROL_GRANTS,
  type CanopyCallerDescriptor,
  type DelegationChatParams,
  type ManagedDelegationLifetimeExtendResult,
  type ManagedDelegationPolicyUpdateParams,
  type ManagedDelegationPolicyUpdateResult,
  type ManagedDelegationRevokeResult,
  type ManagedDelegationScopeCloseResult,
  type CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
  type ManagedDelegationListParamsSchema,
  type ManagedDelegationListResultSchema,
  type ManagedDelegationModelsListResultSchema,
  type ManagedDelegationSteeringRequestParamsSchema,
  type ManagedDelegationSteeringRequestResultSchema,
  type ManagedDelegationWorkspaceManageParamsSchema,
  type WorkerAgentSubagentInterruptResult,
} from '@canopy/protocol/canopy-core';
import type {
  AgentDelegationSnapshot,
  AgentDelegationSpawnRequest,
  GetDelegateOutputRequest,
} from '@canopy/protocol/delegation';
import type {
  ManagedDelegationExtendLifetimeLimitResult,
  ManagedDelegationMessageRequest,
  ManagedDelegationMessageResult,
  ManagedDelegationStopAllResult,
  ManagedDelegationStopResult,
  NativeSubagentInterruptRequest,
  NativeSubagentInterruptResult,
} from '@canopy/desktop-shared/types';
import {
  DaemonControlNotOfferedError,
  ensureDaemonDelegationControlOwnerSettlement,
  isDaemonControlFallback,
  isDelegationControlHarness,
  lacksDaemonControl,
  mapMessageOperationError,
  mapStopErrorMessage,
  normalizeDelegationWireSnapshot,
} from './core-managed-delegation-adapter';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';

export const DAEMON_DELEGATION_CONTROL_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export function selectDaemonDelegationControl(
  platform: PlatformOperatingSystem | null = hostPlatform(),
): boolean {
  return platform !== null && DAEMON_DELEGATION_CONTROL_PLATFORMS[platform];
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

const owner = new AbortController();

async function onDelegationControlSession<T>(
  run: (client: ElectronDaemonClient) => Promise<T>,
  options: { readonly ensureOwner?: boolean } = {},
): Promise<T> {
  getElectronDaemonHealth().setConsumerEnabled('delegation_control', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:delegation-control',
    authorityId,
    interfaceKind: 'desktop',
    grants: [
      MANAGED_DELEGATION_GRANTS.control,
      WORKER_AGENT_SUBAGENT_CONTROL_GRANTS.interact,
    ],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  if (lacksDaemonControl(session)) throw new DaemonControlNotOfferedError();
  if (options.ensureOwner !== false) {
    await ensureDaemonDelegationControlOwnerSettlement().catch(() => undefined);
  }
  try {
    return await run(session);
  } catch (error) {
    const unreachable =
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    const reason = daemonUnreachableReason(unreachable);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('delegation_control', reason);
    }
    throw unreachable;
  }
}

export async function messageDelegationInDaemon(
  request: ManagedDelegationMessageRequest,
): Promise<ManagedDelegationMessageResult> {
  try {
    const result = await onDelegationControlSession((client) =>
      client.instruction('core.managedDelegation.message', {
        scope: {
          workspaceId: request.projectId,
          worktreeId: request.worktreeId,
        },
        chatId: request.chatId,
        delegationId: request.delegationId,
        operation: request.operation,
        ...(request.operation === 'interrupt'
          ? {}
          : { message: request.message }),
        operationId: request.operationId,
        _meta: { idempotencyKey: request.operationId },
      }),
    );
    if (!result.snapshot) {
      return {
        ok: false,
        code: 'failed',
        error: "Couldn't send the delegate's message.",
      };
    }
    return {
      ok: true,
      snapshot: normalizeDelegationWireSnapshot(result.snapshot),
    };
  } catch (error) {
    if (isDaemonControlFallback(error)) throw error;
    return mapMessageOperationError(error);
  }
}

export async function stopDelegationInDaemon(
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  delegationId: string,
  expectedRunGeneration?: number,
): Promise<ManagedDelegationStopResult> {
  const failed = "Couldn't stop the delegation.";
  try {
    const result = await stopDelegationForDispatcher(
      target,
      delegationId,
      expectedRunGeneration,
    );
    return result.accepted ? { ok: true } : { ok: false, error: failed };
  } catch (error) {
    if (isDaemonControlFallback(error, { repeatable: true })) throw error;
    return { ok: false, error: mapStopErrorMessage(error, failed) };
  }
}

export async function stopAllDelegationsInDaemon(target: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): Promise<ManagedDelegationStopAllResult> {
  try {
    const result = await stopAllDelegationsForDispatcher(target);
    return { ok: true, stopped: result.stopped };
  } catch (error) {
    if (isDaemonControlFallback(error, { repeatable: true })) throw error;
    return {
      ok: false,
      error: mapStopErrorMessage(error, "Couldn't stop the delegation."),
    };
  }
}

export async function stopDelegationForDispatcher(
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  delegationId: string,
  expectedRunGeneration?: number,
  dispatchKey?: string,
): Promise<{ readonly accepted: boolean }> {
  return onDelegationControlSession((client) =>
    client.instruction('core.managedDelegation.stop', {
      scope: { workspaceId: target.projectId, worktreeId: target.worktreeId },
      chatId: target.chatId,
      delegationId,
      ...(expectedRunGeneration !== undefined ? { expectedRunGeneration } : {}),
      _meta: { idempotencyKey: `stop:${dispatchKey ?? randomUUID()}` },
    }),
  );
}

export async function stopAllDelegationsForDispatcher(
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  dispatchKey?: string,
): Promise<{ readonly stopped: number }> {
  return onDelegationControlSession((client) =>
    client.instruction('core.managedDelegation.stopAll', {
      scope: { workspaceId: target.projectId, worktreeId: target.worktreeId },
      chatId: target.chatId,
      _meta: { idempotencyKey: `stop-all:${dispatchKey ?? randomUUID()}` },
    }),
  );
}

export async function extendDelegationLifetimeLimitInDaemon(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): Promise<ManagedDelegationExtendLifetimeLimitResult> {
  try {
    const result: ManagedDelegationLifetimeExtendResult =
      await onDelegationControlSession((client) =>
        client.instruction('core.managedDelegation.lifetime.extend', {
          scope: {
            workspaceId: scope.projectId,
            worktreeId: scope.worktreeId,
          },
          _meta: { idempotencyKey: `lifetime-extend:${randomUUID()}` },
        }),
      );
    return result;
  } catch (error) {
    if (isDaemonControlFallback(error)) throw error;
    return { ok: false, reason: 'unavailable' };
  }
}

export async function interruptNativeSubagentInDaemon(
  request: NativeSubagentInterruptRequest,
): Promise<NativeSubagentInterruptResult> {
  try {
    const result: WorkerAgentSubagentInterruptResult =
      await onDelegationControlSession((client) =>
        client.instruction('worker.agent.subagent.interrupt', {
          scope: {
            workspaceId: request.projectId,
            worktreeId: request.worktreeId,
          },
          chatId: request.chatId,
          subagentKind: request.subagentKind,
          subagentId: request.subagentId,
          _meta: { idempotencyKey: `native-interrupt:${randomUUID()}` },
        }),
      );
    return result;
  } catch (error) {
    if (isDaemonControlFallback(error)) throw error;
    return {
      ok: false,
      code: 'failed',
      error:
        request.subagentKind === 'codex-native'
          ? "Couldn't interrupt this Codex subagent safely."
          : "Couldn't interrupt the Claude subagent.",
    };
  }
}

export async function updateDelegationPolicyInDaemon(
  update: Omit<ManagedDelegationPolicyUpdateParams, '_meta'>,
): Promise<ManagedDelegationPolicyUpdateResult> {
  return onDelegationControlSession((client) =>
    client.instruction('core.managedDelegation.policy.update', {
      ...update,
      _meta: { idempotencyKey: `policy-update:${randomUUID()}` },
    }),
  );
}

export async function revokeDelegationsInDaemon(
  harnessId?: string,
): Promise<ManagedDelegationRevokeResult> {
  if (harnessId !== undefined && !isDelegationControlHarness(harnessId)) {
    throw new Error(`Invalid delegation harness: ${harnessId}`);
  }
  return onDelegationControlSession((client) =>
    client.instruction('core.managedDelegation.revoke', {
      ...(harnessId !== undefined ? { harnessId } : {}),
      _meta: { idempotencyKey: `revoke:${randomUUID()}` },
    }),
  );
}

export async function closeDelegationScopeInDaemon(
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId?: string;
  },
  signal?: AbortSignal,
): Promise<ManagedDelegationScopeCloseResult> {
  const result = await onDelegationControlSession((client) => {
    signal?.throwIfAborted();
    return client.instruction(
      'core.managedDelegation.scope.close',
      {
        scope: {
          workspaceId: target.projectId,
          worktreeId: target.worktreeId,
        },
        ...(target.chatId !== undefined ? { chatId: target.chatId } : {}),
        _meta: { idempotencyKey: `scope-close:${randomUUID()}` },
      },
      { signal },
    );
  });
  return result;
}

type ManagedDelegationSnapshotResult = z.output<
  (typeof CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS)['core.managedDelegation.get']['result']
>;

function onDelegatingTurnSession<T>(
  run: (client: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  return onDelegationControlSession(run, { ensureOwner: false });
}

export async function spawnDelegationForTurn(
  chat: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
  task: AgentDelegationSpawnRequest,
  callId: string,
): Promise<AgentDelegationSnapshot> {
  return normalizeDelegationWireSnapshot(
    await onDelegatingTurnSession((client) =>
      client.instruction('core.managedDelegation.spawn', {
        ...task,
        scope: { workspaceId: chat.projectId, worktreeId: chat.worktreeId },
        chatId: chat.chatId,
        _meta: { idempotencyKey: callId },
      }),
    ),
  );
}

const turnChat = (
  chat: DelegationChatParams,
): Pick<
  z.input<typeof ManagedDelegationListParamsSchema>,
  'scope' | 'chatId'
> => ({
  scope: { workspaceId: chat.projectId, worktreeId: chat.worktreeId },
  chatId: chat.chatId,
});

export async function readDelegationForTurn(
  chat: DelegationChatParams,
  delegationId: string,
): Promise<AgentDelegationSnapshot> {
  return normalizeDelegationWireSnapshot(
    await onDelegatingTurnSession((client) =>
      client.query('core.managedDelegation.get', {
        ...turnChat(chat),
        delegationId,
      }),
    ),
  );
}

export async function listDelegationsForTurn(
  chat: DelegationChatParams,
  underDelegationId?: string,
): Promise<readonly AgentDelegationSnapshot[]> {
  return onDelegatingTurnSession(async (client) => {
    const found: AgentDelegationSnapshot[] = [];
    let cursor: string | null | undefined;
    do {
      const page: z.output<typeof ManagedDelegationListResultSchema> =
        await client.query('core.managedDelegation.list', {
          ...turnChat(chat),
          ...(underDelegationId !== undefined && { underDelegationId }),
          ...(cursor && { cursor }),
        });
      found.push(...page.items.map(normalizeDelegationWireSnapshot));
      cursor = page.nextCursor;
    } while (cursor);
    return found;
  });
}

export function listDelegationModelsForTurn(
  chat: DelegationChatParams,
): Promise<z.output<typeof ManagedDelegationModelsListResultSchema>> {
  return onDelegatingTurnSession((client) =>
    client.query('core.managedDelegation.models.list', turnChat(chat)),
  );
}

export function readDelegationOutputForTurn(
  chat: DelegationChatParams,
  request: GetDelegateOutputRequest,
): Promise<
  z.output<
    (typeof CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS)['core.managedDelegation.output.read']['result']
  >
> {
  return onDelegatingTurnSession((client) =>
    client.query('core.managedDelegation.output.read', {
      ...turnChat(chat),
      ...request,
    }),
  );
}

export async function requestDelegationSteeringForDispatcher(
  params: z.input<typeof ManagedDelegationSteeringRequestParamsSchema>,
): Promise<z.output<typeof ManagedDelegationSteeringRequestResultSchema>> {
  return onDelegationControlSession(
    (client) =>
      client.instruction('core.managedDelegation.steering.request', params),
    { ensureOwner: false },
  );
}

export async function manageDelegationWorkspaceForDispatcher(
  params: z.input<typeof ManagedDelegationWorkspaceManageParamsSchema>,
): Promise<ManagedDelegationSnapshotResult> {
  return onDelegationControlSession(
    (client) =>
      client.instruction('core.managedDelegation.workspace.manage', params),
    { ensureOwner: false },
  );
}
