import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  MANAGED_DELEGATION_GRANTS,
  WORKER_AGENT_SUBAGENT_CONTROL_GRANTS,
  type CanopyCallerDescriptor,
  type ManagedDelegationLifetimeExtendResult,
  type ManagedDelegationPolicyUpdateParams,
  type ManagedDelegationPolicyUpdateResult,
  type ManagedDelegationRevokeResult,
  type ManagedDelegationScopeCloseResult,
  type CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
  type ManagedDelegationSpawnParamsSchema,
  type ManagedDelegationSteeringRequestParamsSchema,
  type ManagedDelegationSteeringRequestResultSchema,
  type ManagedDelegationWorkspaceManageParamsSchema,
  type WorkerAgentSubagentInterruptResult,
} from '@canopy/protocol/canopy-core';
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

/**
 * Core-daemon route for managed delegation control & write operations and
 * worker-plane native subagent interruption (CAN-9909).
 *
 * Every operation here needs the launching desktop's proven peer
 * (`core.managedDelegation.control` / `worker.agent.interact`). Windows is
 * selected too: since CAN-5771 D19 (#13001) the Windows spawn carries an owner
 * credential and the pipe peer is captured at accept (CAN-6986), so Electron
 * main is a proven peer there as on macOS and Linux.
 */
export const DAEMON_DELEGATION_CONTROL_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/**
 * Whether delegation control goes to core-daemon on this host. Callers that
 * get `false` use the in-process delegation service, as before CAN-9909.
 */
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

/**
 * Worktree scopes this process sent daemon-stored work for (message receipts,
 * lifetime baselines). Teardown closes them through core-daemon even when the
 * in-process delegation service never loaded, so the daemon drains that work.
 */
const daemonDelegationScopes = new Set<string>();

function daemonScopeKey(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): string {
  return `${scope.projectId}\u0000${scope.worktreeId}`;
}

function noteDaemonDelegationScope(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): void {
  daemonDelegationScopes.add(daemonScopeKey(scope));
}

/** Whether teardown of this worktree scope must reach core-daemon. */
export function hasDaemonDelegationScope(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): boolean {
  return daemonDelegationScopes.has(daemonScopeKey(scope));
}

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
  // An attached, unproven desktop is offered no control: settle in process.
  if (lacksDaemonControl(session)) throw new DaemonControlNotOfferedError();
  if (options.ensureOwner !== false) {
    // Best-effort: ensures the proven owner stream is subscribed before the
    // daemon raises a live-runner host request, without blocking native ops
    // if this process did not spawn the daemon.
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

/** 1. `core.managedDelegation.message` */
export async function messageDelegationInDaemon(
  request: ManagedDelegationMessageRequest,
): Promise<ManagedDelegationMessageResult> {
  noteDaemonDelegationScope(request);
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

/** 2. `core.managedDelegation.stop` (IPC): refusals become a result. */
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

/** 3. `core.managedDelegation.stopAll` (IPC): refusals become a result. */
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

/**
 * Dispatcher-facing variants for the desktop `core.managedDelegation.*`
 * adapter: the daemon's typed refusal crosses back unchanged as a thrown
 * `CanopyClientError`, which the adapter re-raises with the same payload.
 * `dispatchKey` (derived from the dispatcher caller and idempotency key)
 * keeps a same-key retry the same daemon instruction, so a stop whose
 * answer was lost replays instead of running again.
 */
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
      // The dispatcher keeps its own per-caller replay; each settled call
      // (and each IPC stop) is one fresh daemon instruction.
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

/** 4. `core.managedDelegation.lifetime.extend` */
export async function extendDelegationLifetimeLimitInDaemon(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): Promise<ManagedDelegationExtendLifetimeLimitResult> {
  noteDaemonDelegationScope(scope);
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

/** 5. `worker.agent.subagent.interrupt` */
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

/** 6. `core.managedDelegation.policy.update` */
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

/** 7. `core.managedDelegation.revoke` */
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

/** 8. `core.managedDelegation.scope.close` */
export async function closeDelegationScopeInDaemon(target: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId?: string;
}): Promise<ManagedDelegationScopeCloseResult> {
  const result = await onDelegationControlSession((client) =>
    client.instruction('core.managedDelegation.scope.close', {
      scope: {
        workspaceId: target.projectId,
        worktreeId: target.worktreeId,
      },
      ...(target.chatId !== undefined ? { chatId: target.chatId } : {}),
      _meta: { idempotencyKey: `scope-close:${randomUUID()}` },
    }),
  );
  // A closed worktree (not one chat) has no daemon work left to drain. A
  // later message or extension for it records the scope again.
  if (target.chatId === undefined)
    daemonDelegationScopes.delete(daemonScopeKey(target));
  return result;
}

type ManagedDelegationSnapshotResult = z.output<
  (typeof CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS)['core.managedDelegation.get']['result']
>;

/** 9. `core.managedDelegation.spawn` */
export async function spawnDelegationForDispatcher(
  params: z.input<typeof ManagedDelegationSpawnParamsSchema>,
): Promise<ManagedDelegationSnapshotResult> {
  return onDelegationControlSession(
    (client) => client.instruction('core.managedDelegation.spawn', params),
    { ensureOwner: false },
  );
}

/** 10. `core.managedDelegation.steering.request` */
export async function requestDelegationSteeringForDispatcher(
  params: z.input<typeof ManagedDelegationSteeringRequestParamsSchema>,
): Promise<z.output<typeof ManagedDelegationSteeringRequestResultSchema>> {
  return onDelegationControlSession(
    (client) =>
      client.instruction('core.managedDelegation.steering.request', params),
    { ensureOwner: false },
  );
}

/** 11. `core.managedDelegation.workspace.manage` */
export async function manageDelegationWorkspaceForDispatcher(
  params: z.input<typeof ManagedDelegationWorkspaceManageParamsSchema>,
): Promise<ManagedDelegationSnapshotResult> {
  return onDelegationControlSession(
    (client) =>
      client.instruction('core.managedDelegation.workspace.manage', params),
    { ensureOwner: false },
  );
}
