import { createHash } from 'node:crypto';
import type { z } from 'zod';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import { type CanopyHandlerContext } from '@canopy/core-runtime';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations/keyed-outcomes';
import { CanopyClientError } from '@canopy/core-client';
import {
  MANAGED_DELEGATION_LIST_PAGE_MAX,
  managedDelegationErrorPayload,
  type CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
  type ManagedDelegationGetParamsSchema,
  type ManagedDelegationLifetimeGetParamsSchema,
  type ManagedDelegationLifetimeGetResultSchema,
  type ManagedDelegationListParamsSchema,
  type ManagedDelegationListResultSchema,
  type ManagedDelegationModelsListParamsSchema,
  type ManagedDelegationModelsListResultSchema,
  type ManagedDelegationOutputReadParamsSchema,
  type ManagedDelegationSpawnParamsSchema,
  type ManagedDelegationSteeringRequestParamsSchema,
  type ManagedDelegationSteeringRequestResultSchema,
  type ManagedDelegationWorkspaceManageParamsSchema,
} from '@canopy/protocol/canopy-core';
import type {
  AgentDelegationError,
  AgentDelegationResult,
  AgentDelegationSnapshot,
  ManagedDelegationLifetimeStatus,
  ManagedDelegationTreeEntry,
} from '@canopy/protocol/delegation';
import type {
  ManagedDelegationMessageRequest,
  ManagedDelegationMessageResult,
} from '@canopy/desktop-shared/types';
import type { ManagedDelegationChatTarget } from '../agents/delegation/service';
import { validateId } from '../lib/validation';
import { daemonUnreachableReason } from './electron-daemon-connection';
import type { DesktopDomainAdapter } from './desktop-runtime';
import type { CanopyClientStreamHandle } from '@canopy/core-client';
import { boundManagedMessageSnapshot } from '@canopy/desktop-shared/node/delegation/managed-message-receipt-v2';
import {
  MANAGED_DELEGATION_LEGACY_SNAPSHOT_MAX_BYTES,
  type ManagedDelegationHostRequestItem,
  type ManagedDelegationHostRequestPayload,
  type ManagedDelegationHostResponsePayload,
} from '@canopy/protocol/canopy-core';
import { logMainProcessError } from '../lib/main-process-logging';
import {
  daemonOwnerLifetime,
  getDaemonPipelineOwnerClient,
  type ElectronDaemonOwnerClient,
} from './electron-daemon-owner';
import type {
  NativeSubagentInterruptRequest,
  NativeSubagentInterruptResult,
} from '@canopy/desktop-shared/types';
import {
  readChatInputDeliveryFailure,
  readChatInputRefusal,
  type ChatInputAdmission,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import {
  MANAGED_DELEGATION_CONTROL_HARNESSES,
  type ManagedDelegationMessageResultSchema,
} from '@canopy/protocol/canopy-core';

/**
 * The delegation broker's user reads and controls behind
 * `core.managedDelegation.*`; Electron main's delegation service by default,
 * tests inject one. The same functions back the delegation viewer's IPC.
 */
export interface CoreManagedDelegationHost {
  inspect(
    target: ManagedDelegationChatTarget,
    delegationId: string,
  ): Promise<AgentDelegationResult<AgentDelegationSnapshot | null>>;
  tree(
    target: ManagedDelegationChatTarget,
  ): Promise<readonly ManagedDelegationTreeEntry[]>;
  /** Stops only while the delegate is on `expectedRunGeneration`, when set. */
  stop(
    target: ManagedDelegationChatTarget,
    delegationId: string,
    expectedRunGeneration?: number,
    dispatchKey?: string,
  ): Promise<AgentDelegationResult<unknown>>;
  stopAll(
    target: ManagedDelegationChatTarget,
    dispatchKey?: string,
  ): Promise<AgentDelegationResult<{ readonly stopped: number }>>;
  message(
    request: ManagedDelegationMessageRequest,
  ): Promise<ManagedDelegationMessageResult>;
  lifetime(scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }): Promise<ManagedDelegationLifetimeStatus>;
  get?(
    params: z.input<typeof ManagedDelegationGetParamsSchema>,
    inProcess: () => Promise<
      z.output<
        (typeof CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS)['core.managedDelegation.get']['result']
      >
    >,
  ): Promise<
    z.output<
      (typeof CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS)['core.managedDelegation.get']['result']
    >
  >;
  list?(
    params: z.input<typeof ManagedDelegationListParamsSchema>,
    inProcess: () => Promise<
      z.output<typeof ManagedDelegationListResultSchema>
    >,
  ): Promise<z.output<typeof ManagedDelegationListResultSchema>>;
  lifetimeGet?(
    params: z.input<typeof ManagedDelegationLifetimeGetParamsSchema>,
    inProcess: () => Promise<
      z.output<typeof ManagedDelegationLifetimeGetResultSchema>
    >,
  ): Promise<z.output<typeof ManagedDelegationLifetimeGetResultSchema>>;
  modelsList?(
    params: z.input<typeof ManagedDelegationModelsListParamsSchema>,
    inProcess: () => Promise<
      z.output<typeof ManagedDelegationModelsListResultSchema>
    >,
  ): Promise<z.output<typeof ManagedDelegationModelsListResultSchema>>;
  outputRead?(
    params: z.input<typeof ManagedDelegationOutputReadParamsSchema>,
    inProcess: () => Promise<
      z.output<
        (typeof CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS)['core.managedDelegation.output.read']['result']
      >
    >,
  ): Promise<
    z.output<
      (typeof CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS)['core.managedDelegation.output.read']['result']
    >
  >;
  spawn?(
    params: z.input<typeof ManagedDelegationSpawnParamsSchema>,
    inProcess: () => Promise<
      z.output<
        (typeof CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS)['core.managedDelegation.get']['result']
      >
    >,
  ): Promise<
    z.output<
      (typeof CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS)['core.managedDelegation.get']['result']
    >
  >;
  steeringRequest?(
    params: z.input<typeof ManagedDelegationSteeringRequestParamsSchema>,
    inProcess: () => Promise<
      z.output<typeof ManagedDelegationSteeringRequestResultSchema>
    >,
  ): Promise<z.output<typeof ManagedDelegationSteeringRequestResultSchema>>;
  workspaceManage?(
    params: z.input<typeof ManagedDelegationWorkspaceManageParamsSchema>,
    inProcess: () => Promise<
      z.output<
        (typeof CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS)['core.managedDelegation.get']['result']
      >
    >,
  ): Promise<
    z.output<
      (typeof CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS)['core.managedDelegation.get']['result']
    >
  >;
}

/**
 * Daemon control that settles in process instead (CAN-9909): the daemon is
 * unreachable, or no desktop owner is attached to reach the live runner.
 * Live delegates still run in Electron main, so stops, the Off revocation
 * and teardown stay available when the daemon does not.
 */
export function isDaemonControlFallback(
  error: unknown,
  options: DaemonControlFallbackOptions = {},
): boolean {
  // Refused before anything was sent: always safe to settle in process.
  if (error instanceof DaemonControlNotOfferedError) return true;
  const unreachable = daemonUnreachableReason(error);
  // A lost connection may come after the daemon applied the control. Only a
  // control that is safe to settle twice (stop, stopAll, revoke, scope close,
  // policy) repeats in process then; an extension, message or interrupt does
  // not.
  if (unreachable !== null)
    return unreachable !== 'connection_lost' || options.repeatable === true;
  return (
    error instanceof CanopyClientError &&
    (error.payload.code === 'core.managedDelegation.ownerUnavailable' ||
      error.payload.code === 'worker.agent.ownerUnavailable')
  );
}

/**
 * The connected daemon offers this desktop no delegation control, so nothing
 * was sent (CAN-9909). A desktop that only attached is not the daemon's
 * proven peer: on Windows that is the usual state after a reopen until the
 * CAN-6986 owner handover (as in #12960). Its controls settle in process, as
 * before this slice, so stop, stopAll, interrupt and the Off revocation keep
 * working there.
 */
export class DaemonControlNotOfferedError extends Error {
  constructor() {
    super('The background service does not offer delegation control here.');
    this.name = 'DaemonControlNotOfferedError';
  }
}

/** Operations only the proven peer's manifest offers (one per grant). */
const DAEMON_CONTROL_MARKERS = [
  'core.managedDelegation.stop',
  'worker.agent.subagent.interrupt',
] as const;

/** Whether a daemon session's manifest lacks delegation control (pre-send). */
export function lacksDaemonControl(client: {
  readonly manifest?: {
    has(kind: 'operations', name: string): boolean;
  };
}): boolean {
  const { manifest } = client;
  return (
    manifest !== undefined &&
    DAEMON_CONTROL_MARKERS.some((name) => !manifest.has('operations', name))
  );
}

export interface DaemonControlFallbackOptions {
  /** The control is safe to settle twice, so a lost connection falls back too. */
  readonly repeatable?: boolean;
}

/** Runs a daemon control call; `null` means settle it in process instead. */
export async function tryDaemonControl<T>(
  call: () => Promise<T>,
  options: DaemonControlFallbackOptions = {},
): Promise<{ readonly value: T } | null> {
  try {
    return { value: await call() };
  } catch (error) {
    if (isDaemonControlFallback(error, options)) return null;
    throw error;
  }
}

const REPEATABLE: DaemonControlFallbackOptions = { repeatable: true };

// Lazy: keeps the delegation service's graph off startup.
const desktopManagedDelegationHost: CoreManagedDelegationHost = {
  inspect: async (target, delegationId) =>
    (
      await import('../agents/delegation/service')
    ).inspectManagedDelegationForUser(target, delegationId),
  tree: async (target) =>
    (
      await import('../agents/delegation/service')
    ).readManagedDelegationTreeForUser(target),
  // Where selected, stops settle through core-daemon like messages: the daemon
  // admits the control and asks the live runner's owner to apply it (CAN-9909).
  stop: async (target, delegationId, expectedRunGeneration, dispatchKey) => {
    const route = await import('./daemon-delegation-control-route');
    if (route.selectDaemonDelegationControl()) {
      const daemon = await daemonDispatch(() =>
        tryDaemonControl(
          () =>
            route.stopDelegationForDispatcher(
              target,
              delegationId,
              expectedRunGeneration,
              dispatchKey,
            ),
          REPEATABLE,
        ),
      );
      if (daemon) return { ok: true, value: daemon.value };
    }
    // Not selected, or no daemon/owner to reach the runner: stop in process.
    return (
      await import('../agents/delegation/service')
    ).stopManagedDelegationForUser(target, delegationId, expectedRunGeneration);
  },
  stopAll: async (target, dispatchKey) => {
    const route = await import('./daemon-delegation-control-route');
    if (route.selectDaemonDelegationControl()) {
      const daemon = await daemonDispatch(() =>
        tryDaemonControl(
          () => route.stopAllDelegationsForDispatcher(target, dispatchKey),
          REPEATABLE,
        ),
      );
      if (daemon) return { ok: true, value: daemon.value };
    }
    return (
      await import('../agents/delegation/service')
    ).stopAllManagedDelegationsForUser(target);
  },
  message: async (request) => {
    const route = await import('./daemon-delegation-control-route');
    if (route.selectDaemonDelegationControl()) {
      const daemon = await tryDaemonControl(() =>
        route.messageDelegationInDaemon(request),
      );
      if (daemon) return daemon.value;
    }
    return (
      await import('../agents/delegation/service')
    ).messageManagedDelegationForUser(request);
  },
  lifetime: async (scope) =>
    (
      await import('../agents/delegation/service')
    ).getManagedDelegationLifetimeStatus(scope),
  get: async (params, inProcess) =>
    (
      await import('./daemon-delegation-route')
    ).readManagedDelegationGetInDaemon(params, inProcess),
  list: async (params, inProcess) =>
    (
      await import('./daemon-delegation-route')
    ).readManagedDelegationListInDaemon(params, inProcess),
  lifetimeGet: async (params, inProcess) =>
    (
      await import('./daemon-delegation-route')
    ).readManagedDelegationLifetimeGetInDaemon(params, inProcess),
  modelsList: async (params, inProcess) =>
    (
      await import('./daemon-delegation-route')
    ).readDelegationModelsListInDaemon(params, inProcess),
  outputRead: async (params, inProcess) =>
    (await import('./daemon-delegation-route')).readDelegationOutputInDaemon(
      params,
      inProcess,
    ),
  spawn: async (params, inProcess) => {
    const route = await import('./daemon-delegation-control-route');
    if (route.selectDaemonDelegationControl()) {
      const daemon = await daemonDispatch(() =>
        tryDaemonControl(
          () => route.spawnDelegationForDispatcher(params),
          REPEATABLE,
        ),
      );
      if (daemon) return daemon.value;
    }
    return inProcess();
  },
  steeringRequest: async (params, inProcess) => {
    const route = await import('./daemon-delegation-control-route');
    if (route.selectDaemonDelegationControl()) {
      const daemon = await daemonDispatch(() =>
        tryDaemonControl(
          () => route.requestDelegationSteeringForDispatcher(params),
          REPEATABLE,
        ),
      );
      if (daemon) return daemon.value;
    }
    return inProcess();
  },
  workspaceManage: async (params, inProcess) => {
    const route = await import('./daemon-delegation-control-route');
    if (route.selectDaemonDelegationControl()) {
      const daemon = await daemonDispatch(() =>
        tryDaemonControl(
          () => route.manageDelegationWorkspaceForDispatcher(params),
          REPEATABLE,
        ),
      );
      if (daemon) return daemon.value;
    }
    return inProcess();
  },
};

/** A stable daemon identity for one dispatcher caller's keyed control. */
function dispatchKeyOf(context: CanopyHandlerContext): string | undefined {
  const key = context.metadata.idempotencyKey;
  if (key === undefined) return undefined;
  return createHash('sha256')
    .update(`${context.caller.principalId}\u0000${key}`)
    .digest('hex')
    .slice(0, 48);
}

/** Re-raises a daemon refusal with its payload so callers see the same error. */
async function daemonDispatch<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof CanopyClientError)
      throw new CanopyOperationError(error.payload);
    throw error;
  }
}

function failure(
  error: AgentDelegationError,
  kind: 'query' | 'instruction',
): CanopyOperationError {
  return new CanopyOperationError(managedDelegationErrorPayload(error, kind));
}

function notFound(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'core.managedDelegation.notFound',
    message: 'The delegation was not found in this chat.',
    retry: { kind: 'never' },
  });
}

function invalidArgument(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'core.managedDelegation.invalidRequest',
    message,
    retry: { kind: 'never' },
  });
}

/**
 * The user's authority over a chat's whole delegation tree, as the
 * delegation viewer has it. Agents get none of it here: their delegation
 * tools scope them to their own subtree.
 */
function chatTarget(
  params: {
    readonly scope: {
      readonly workspaceId: string;
      readonly worktreeId: string;
    };
    readonly chatId: string;
  },
  context: CanopyHandlerContext,
): ManagedDelegationChatTarget {
  if (context.caller.interfaceKind === 'mcp')
    throw canopyCapabilityUnavailableError(
      'Agents manage their delegates with their delegation tools.',
    );
  try {
    validateId(params.scope.workspaceId, 'workspaceId');
    validateId(params.scope.worktreeId, 'worktreeId');
    validateId(params.chatId, 'chatId');
  } catch {
    throw invalidArgument('Invalid chat.');
  }
  return {
    projectId: params.scope.workspaceId,
    worktreeId: params.scope.worktreeId,
    chatId: params.chatId,
  };
}

function snapshotOf(
  result: AgentDelegationResult<AgentDelegationSnapshot | null>,
  kind: 'query' | 'instruction',
): AgentDelegationSnapshot {
  if (!result.ok) throw failure(result.error, kind);
  if (result.value === null) throw notFound();
  return result.value;
}

/** Whether `snapshot` sits below `ancestorId`, by its recorded parents. */
function descends(
  snapshot: AgentDelegationSnapshot,
  ancestorId: string,
  byId: ReadonlyMap<string, AgentDelegationSnapshot>,
): boolean {
  const seen = new Set<string>();
  let parentId = snapshot.parentDelegationId;
  while (parentId !== undefined && !seen.has(parentId)) {
    if (parentId === ancestorId) return true;
    seen.add(parentId);
    parentId = byId.get(parentId)?.parentDelegationId;
  }
  return false;
}

function pageStart(cursor: string | undefined, total: number): number {
  if (cursor === undefined) return 0;
  const start = /^(0|[1-9]\d{0,8})$/.test(cursor) ? Number(cursor) : -1;
  if (start < 0 || start > total)
    throw invalidArgument('The cursor is not one this list returned.');
  return start;
}

function lifetimeOf(status: ManagedDelegationLifetimeStatus): {
  used: number;
  limit: number;
} {
  switch (status.kind) {
    case 'available':
      return { used: status.occupied, limit: status.limit };
    case 'unsupported':
      throw canopyCapabilityUnavailableError(
        'This worktree has no delegation limit.',
      );
    case 'error':
      if (status.reason === 'invalid_request')
        throw invalidArgument('Invalid worktree.');
      if (status.reason === 'scope_unavailable')
        throw new CanopyOperationError({
          kind: 'not_found',
          message: 'The worktree is not available.',
          retry: { kind: 'never' },
        });
      break;
    case 'unavailable':
      break;
  }
  throw new CanopyOperationError({
    kind: 'unavailable',
    message: 'The delegation limit cannot be read right now.',
    retry: { kind: 'same_request', delayMs: 1000 },
  });
}

function messageFailure(
  result: Extract<ManagedDelegationMessageResult, { ok: false }>,
): CanopyOperationError {
  switch (result.code) {
    case 'invalid_request':
      return invalidArgument(result.error);
    case 'not_found':
      return notFound();
    case 'parent_unavailable':
      return failure(
        { code: 'parent_unavailable', message: result.error, retryable: false },
        'instruction',
      );
    // The broker records a busy or failed outcome as this operation's
    // receipt and answers it to every retry, so none is offered: sending the
    // message again takes a new operationId.
    case 'busy':
      return new CanopyOperationError({
        kind: 'failed_precondition',
        message: result.error,
        retry: { kind: 'never' },
      });
    case 'discarded':
      return new CanopyOperationError({
        kind: 'failed_precondition',
        message: result.error,
        retry: { kind: 'never' },
      });
    case 'failed':
      return new CanopyOperationError({
        kind: 'unavailable',
        message: result.error,
        retry: { kind: 'never' },
      });
  }
}

/**
 * What a keyed replay compares: the params without their request metadata,
 * so a retry with a fresh deadline or trace still replays its outcome.
 */
function replayed(params: { readonly _meta: unknown }): unknown {
  const { _meta: metadata, ...rest } = params;
  void metadata;
  return rest;
}

const agentTurnOnly = (what: string) => (): Promise<never> =>
  Promise.reject(
    canopyCapabilityUnavailableError(
      `${what} is made from an agent's own turn; desktop agents use their delegation tools.`,
    ),
  );

/**
 * `core.managedDelegation.*` on the desktop dispatcher (CAN-6291). The user
 * reads and controls map onto the delegation broker's user functions, which
 * apply their own policy; the operations only a calling agent's turn can
 * make answer `capability_unavailable`, since the dispatcher's binding
 * carries no agent turn, tool call or delegation record.
 */
export function createCoreManagedDelegationAdapter(
  host: CoreManagedDelegationHost = desktopManagedDelegationHost,
): DesktopDomainAdapter {
  const reusedError = (): CanopyOperationError =>
    invalidArgument('This idempotency key was used with other parameters.');
  // A failure that offers a retry is not kept, so the retry reaches the
  // broker; the broker's own receipts keep a control from running twice.
  const forget = (error: unknown): boolean =>
    error instanceof CanopyOperationError &&
    error.payload.retry.kind !== 'never';
  const messages = new KeyedOutcomes<{
    runGeneration: number;
    phase?: AgentDelegationSnapshot['phase'];
  }>({ reusedError, forget });
  const stops = new KeyedOutcomes<{ accepted: boolean }>({
    reusedError,
    forget,
  });
  const stopAlls = new KeyedOutcomes<{ stopped: number }>({
    reusedError,
    forget,
  });
  return {
    queries: {
      'core.managedDelegation.get': async (params, context) => {
        const target = chatTarget(params, context);
        const inProcess = async (): Promise<AgentDelegationSnapshot> =>
          snapshotOf(await host.inspect(target, params.delegationId), 'query');
        return host.get ? host.get(params, inProcess) : inProcess();
      },
      'core.managedDelegation.list': async (params, context) => {
        const target = chatTarget(params, context);
        const inProcess = async (): Promise<
          z.output<typeof ManagedDelegationListResultSchema>
        > => {
          // The tree has a row per run; a delegation lists once, as its
          // latest run.
          const latest = new Map<string, ManagedDelegationTreeEntry>();
          for (const entry of await host.tree(target)) {
            const id = entry.snapshot.delegationId;
            const kept = latest.get(id);
            if (!kept || entry.runGeneration > kept.runGeneration)
              latest.set(id, entry);
          }
          const entries = [...latest.values()]
            .sort(
              (left, right) =>
                left.createdAt - right.createdAt ||
                left.snapshot.delegationId.localeCompare(
                  right.snapshot.delegationId,
                ),
            )
            .map((entry) => entry.snapshot);
          const under = params.underDelegationId;
          const byId = new Map(
            entries.map((snapshot) => [snapshot.delegationId, snapshot]),
          );
          const reached =
            under === undefined
              ? entries
              : entries.filter((snapshot) => descends(snapshot, under, byId));
          const start = pageStart(params.cursor, reached.length);
          const end = start + MANAGED_DELEGATION_LIST_PAGE_MAX;
          return {
            items: reached.slice(start, end),
            nextCursor: end < reached.length ? String(end) : null,
          };
        };
        return host.list ? host.list(params, inProcess) : inProcess();
      },
      'core.managedDelegation.lifetime.get': async (params, context) => {
        const target = chatTarget(params, context);
        const inProcess = async (): Promise<
          z.output<typeof ManagedDelegationLifetimeGetResultSchema>
        > =>
          lifetimeOf(
            await host.lifetime({
              projectId: target.projectId,
              worktreeId: target.worktreeId,
            }),
          );
        return host.lifetimeGet
          ? host.lifetimeGet(params, inProcess)
          : inProcess();
      },
      'core.managedDelegation.models.list': (params) => {
        const fallback = agentTurnOnly('Model discovery');
        return host.modelsList ? host.modelsList(params, fallback) : fallback();
      },
      'core.managedDelegation.output.read': (params) => {
        const fallback = agentTurnOnly('A result read');
        return host.outputRead ? host.outputRead(params, fallback) : fallback();
      },
    },
    instructions: {
      'core.managedDelegation.message': (params, context) =>
        messages.run(context, replayed(params), async () => {
          const target = chatTarget(params, context);
          // A user message queues behind a busy delegate; it cannot be
          // refused instead.
          if (params.ifBusy === 'reject')
            throw canopyCapabilityUnavailableError(
              'A delegate message on this desktop waits for a free slot; it cannot be refused instead.',
            );
          const result = await host.message({
            ...target,
            delegationId: params.delegationId,
            operation: params.operation,
            ...(params.message !== undefined
              ? { message: params.message }
              : {}),
            operationId: params.operationId,
          });
          if (!result.ok) throw messageFailure(result);
          const { runGeneration, phase } = result.snapshot;
          if (runGeneration === undefined)
            throw new CanopyOperationError({
              kind: 'internal',
              message: 'The delegate reported no run.',
              retry: { kind: 'never' },
            });
          return { runGeneration, ...(phase ? { phase } : {}) };
        }),
      'core.managedDelegation.stop': (params, context) =>
        stops.run(context, replayed(params), async () => {
          const result = await host.stop(
            chatTarget(params, context),
            params.delegationId,
            params.expectedRunGeneration,
            dispatchKeyOf(context),
          );
          if (!result.ok) throw failure(result.error, 'instruction');
          return { accepted: true };
        }),
      'core.managedDelegation.stopAll': (params, context) =>
        stopAlls.run(context, replayed(params), async () => {
          const result = await host.stopAll(
            chatTarget(params, context),
            dispatchKeyOf(context),
          );
          if (!result.ok) throw failure(result.error, 'instruction');
          return { stopped: result.value.stopped };
        }),
      'core.managedDelegation.spawn': (params) => {
        const fallback = agentTurnOnly('A spawn');
        return host.spawn ? host.spawn(params, fallback) : fallback();
      },
      'core.managedDelegation.steering.request': (params) => {
        const fallback = agentTurnOnly('A steering request');
        return host.steeringRequest
          ? host.steeringRequest(params, fallback)
          : fallback();
      },
      'core.managedDelegation.workspace.manage': (params) => {
        const fallback = agentTurnOnly('An apply or discard');
        return host.workspaceManage
          ? host.workspaceManage(params, fallback)
          : fallback();
      },
    },
  };
}

/*
 * Daemon control wire mapping (CAN-9909): shared by the thin
 * `daemon-delegation-control-route.ts` forwarder.
 */

export function isDelegationControlHarness(
  value: string,
): value is (typeof MANAGED_DELEGATION_CONTROL_HARNESSES)[number] {
  return MANAGED_DELEGATION_CONTROL_HARNESSES.some(
    (harness) => harness === value,
  );
}

function normalizeSteeringDelivery(raw: {
  readonly kind: 'accepted' | 'rejected' | 'unknown';
  readonly attemptId: string;
  readonly [key: string]: unknown;
}): ChatInputAdmission | undefined {
  if (raw.kind === 'accepted') {
    return {
      kind: 'accepted',
      attemptId: raw.attemptId,
      ...(typeof raw.providerTurnId === 'string'
        ? { providerTurnId: raw.providerTurnId }
        : {}),
    };
  }
  if (typeof raw.reason !== 'string') return undefined;
  const refusal = readChatInputRefusal(raw.refusal);
  const failure = readChatInputDeliveryFailure(raw.failure);
  return {
    kind: raw.kind,
    attemptId: raw.attemptId,
    reason: raw.reason,
    ...(raw.fallback === 'ordinary' ? { fallback: 'ordinary' as const } : {}),
    ...(refusal !== undefined ? { refusal } : {}),
    ...(failure !== undefined ? { failure } : {}),
  };
}

export function normalizeDelegationWireSnapshot(
  parsed: NonNullable<
    ReturnType<typeof ManagedDelegationMessageResultSchema.parse>['snapshot']
  >,
): AgentDelegationSnapshot {
  if (!parsed.control?.steeringDelivery) {
    const { control, ...rest } = parsed;
    if (!control) return rest;
    const { steeringDelivery: ignored, ...controlRest } = control;
    void ignored;
    return { ...rest, control: controlRest };
  }
  const normalizedDelivery = normalizeSteeringDelivery(
    parsed.control.steeringDelivery,
  );
  const { steeringDelivery: ignored, ...controlRest } = parsed.control;
  void ignored;
  return {
    ...parsed,
    control: {
      ...controlRest,
      ...(normalizedDelivery !== undefined
        ? { steeringDelivery: normalizedDelivery }
        : {}),
    },
  };
}

export function mapMessageOperationError(
  error: unknown,
): Extract<ManagedDelegationMessageResult, { readonly ok: false }> {
  if (error instanceof CanopyClientError) {
    const { code, kind, message } = error.payload;
    if (code === 'core.managedDelegation.invalidRequest') {
      return { ok: false, code: 'invalid_request', error: message };
    }
    if (code === 'core.managedDelegation.notFound') {
      return { ok: false, code: 'not_found', error: message };
    }
    if (code === 'core.managedDelegation.parentUnavailable') {
      return { ok: false, code: 'parent_unavailable', error: message };
    }
    if (code === 'core.managedDelegation.busy') {
      return { ok: false, code: 'busy', error: message };
    }
    if (code === 'core.managedDelegation.discarded') {
      return { ok: false, code: 'discarded', error: message };
    }
    if (kind === 'invalid_argument') {
      return { ok: false, code: 'invalid_request', error: message };
    }
    if (kind === 'not_found') {
      return { ok: false, code: 'not_found', error: message };
    }
    if (message.trim().length > 0) {
      return { ok: false, code: 'failed', error: message };
    }
  }
  return {
    ok: false,
    code: 'failed',
    error: "Couldn't send the delegate's message.",
  };
}

export function mapStopErrorMessage(error: unknown, fallback: string): string {
  if (
    error instanceof CanopyClientError &&
    error.payload.message.trim().length > 0 &&
    error.payload.kind !== 'internal'
  ) {
    return error.payload.message;
  }
  return fallback;
}

/*
 * Proven owner settlement for `core.managedDelegation.hostRequests` (CAN-9909).
 *
 * Subscribes over Electron main's proven daemon owner session (`owning-core`)
 * and settles admitted live-runner delegation control host requests while
 * provider agent sessions still live in Electron main. Never exposes secrets,
 * tokens, raw internal errors, or arbitrary host paths; every action is
 * strictly typed in `ManagedDelegationHostRequestPayloadSchema`.
 */

const MAX_IN_FLIGHT_HOST_REQUESTS = 128;
const MAX_RETAINED_HOST_REQUESTS = 256;
/** Safety expiry for unacknowledged entries (well above daemon host-request timeout). */
const UNACKNOWLEDGED_RETENTION_TTL_MS = 10 * 60_000;
const RECONNECT_INITIAL_DELAY_MS = 250;
const RECONNECT_MAX_DELAY_MS = 5_000;
const MAX_ERROR_MESSAGE_LENGTH = 4_096;

interface ActiveSubscription {
  readonly client: ElectronDaemonOwnerClient;
  readonly onClientAbort: () => void;
  stream?: CanopyClientStreamHandle<ManagedDelegationHostRequestItem, object>;
}

interface HostRequestEntry {
  readonly abort: AbortController;
  readonly promise: Promise<ManagedDelegationHostResponsePayload | null>;
  settled: boolean;
  acknowledged: boolean;
  settledAt: number | null;
}

const entries = new Map<string, HostRequestEntry>();
let inFlightCount = 0;
let subscription: ActiveSubscription | null = null;
let opening: Promise<void> | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelayMs = RECONNECT_INITIAL_DELAY_MS;
let disposed = false;
let lifetimeWired = false;

function clearReconnectTimer(): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect(): void {
  if (disposed || reconnectTimer !== null || subscription !== null) return;
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, RECONNECT_MAX_DELAY_MS);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (disposed || subscription !== null) return;
    void ensureDaemonDelegationControlOwnerSettlement().catch(() => {
      scheduleReconnect();
    });
  }, delay);
  reconnectTimer.unref?.();
}

function trimRetainedEntries(limit = MAX_RETAINED_HOST_REQUESTS): void {
  if (entries.size <= limit) return;
  const now = Date.now();
  // Evict acknowledged settled entries first; keep unacknowledged entries
  // protected against reconnect replay until the daemon confirms receipt,
  // withdraws the request, or the safety TTL expires.
  for (const [requestId, entry] of entries) {
    if (entries.size <= limit) break;
    if (entry.settled && entry.acknowledged) {
      entries.delete(requestId);
    }
  }
  if (entries.size <= limit) return;
  for (const [requestId, entry] of entries) {
    if (entries.size <= limit) break;
    if (
      entry.settled &&
      entry.settledAt !== null &&
      now - entry.settledAt >= UNACKNOWLEDGED_RETENTION_TTL_MS
    ) {
      entries.delete(requestId);
    }
  }
}

/** Opens the owner host-request stream once; resolves once subscribed. */
export function ensureDaemonDelegationControlOwnerSettlement(): Promise<void> {
  if (!lifetimeWired) {
    lifetimeWired = true;
    const lifetime = daemonOwnerLifetime();
    if (lifetime.aborted) {
      dispose();
    } else {
      lifetime.addEventListener('abort', () => dispose(), { once: true });
    }
  }
  if (disposed) {
    return Promise.reject(new Error('Delegation control owner is closed.'));
  }
  if (subscription?.stream) return Promise.resolve();
  opening ??= open()
    .catch((error: unknown) => {
      // A failed first attach (owner client or stream) retries on bounded
      // backoff, so settlement and pending lifetime syncs recover on their own.
      scheduleReconnect();
      throw error;
    })
    .finally(() => {
      opening = undefined;
    });
  return opening;
}

async function open(): Promise<void> {
  clearReconnectTimer();
  const client = await getDaemonPipelineOwnerClient();
  if (disposed) throw new Error('Delegation control owner is closed.');
  const opened: ActiveSubscription = {
    client,
    onClientAbort: () => closed(opened),
  };
  subscription = opened;
  try {
    opened.stream = await client.openStream(
      'core.managedDelegation.hostRequests',
      { cursor: null },
      {
        onFrame: (frame) => {
          if (subscription !== opened) return;
          if (frame.kind === 'end') {
            closed(opened);
            return;
          }
          receive(opened.client, frame.item);
        },
      },
    );
  } catch (error) {
    if (subscription === opened) subscription = null;
    throw error;
  }
  if (subscription !== opened) {
    opened.stream.close();
    return;
  }
  reconnectDelayMs = RECONNECT_INITIAL_DELAY_MS;
  client.signal.addEventListener('abort', opened.onClientAbort, { once: true });
  if (client.signal.aborted) closed(opened);
}

function closed(ended: ActiveSubscription): void {
  ended.client.signal.removeEventListener('abort', ended.onClientAbort);
  if (subscription !== ended) return;
  subscription = null;
  ended.stream?.close();
  // A withdrawal sent while the stream is down never arrives, so work that
  // has not reached its admission checkpoint is aborted now (it resolves to
  // no result and runs again only if the daemon replays it). Work already
  // applied keeps its result for replay. Replays waiting on a prior attempt
  // belong to the closed stream and never restart it.
  for (const entry of entries.values()) {
    if (!entry.settled) entry.abort.abort();
  }
  abortReplayWaiters();
  if (!disposed) {
    scheduleReconnect();
  }
}

async function sendResponse(
  requestId: string,
  response: ManagedDelegationHostResponsePayload,
  fallbackClient: ElectronDaemonOwnerClient,
  entry?: HostRequestEntry,
): Promise<void> {
  const client = subscription?.client ?? fallbackClient;
  try {
    const settlement = await client.instruction(
      'core.managedDelegation.hostRequest.respond',
      { requestId, response },
    );
    // Only a confirmed settlement releases replay protection; `settled: false`
    // (the daemon no longer holds the request) keeps the result retained until
    // withdrawal or the retention expiry.
    if (entry && settlement.settled) {
      entry.acknowledged = true;
      // An acknowledged failure is not kept for replay: the daemon forgets a
      // retryable failure, and its same-key retry must run again.
      if (isFailureResponse(response) && entries.get(requestId) === entry)
        entries.delete(requestId);
      trimRetainedEntries();
    }
  } catch {
    /* Unacknowledged entries remain retained for reconnect replay until ack/withdrawal/TTL. */
  }
}

function isFailureResponse(
  response: ManagedDelegationHostResponsePayload,
): boolean {
  if ('result' in response) return !response.result.ok;
  if ('ok' in response) return !response.ok;
  return response.outcome.kind === 'result' && !response.outcome.result.ok;
}

/** Replays waiting on a prior attempt that never ran; a withdrawal cancels them. */
const replayWaiters = new Map<string, AbortController>();

function abortReplayWaiters(): void {
  for (const waiter of replayWaiters.values()) waiter.abort();
  replayWaiters.clear();
}

function receive(
  client: ElectronDaemonOwnerClient,
  item: ManagedDelegationHostRequestItem,
): void {
  if (item.kind === 'withdrawal') {
    replayWaiters.get(item.requestId)?.abort();
    replayWaiters.delete(item.requestId);
    const withdrawn = entries.get(item.requestId);
    if (withdrawn) {
      withdrawn.acknowledged = true;
      withdrawn.abort.abort();
      if (withdrawn.settled) {
        trimRetainedEntries();
      }
    }
    return;
  }

  const existing = entries.get(item.requestId);
  if (existing) {
    // Replay (reconnect, or a same-key retry after a lost response): join the
    // single execution and deliver its response without re-running side
    // effects. A result is reported even if the request was withdrawn after it
    // applied; work that never ran (withdrawn first) runs on this request.
    const waiter = new AbortController();
    replayWaiters.get(item.requestId)?.abort();
    replayWaiters.set(item.requestId, waiter);
    void existing.promise.then((response) => {
      if (replayWaiters.get(item.requestId) === waiter)
        replayWaiters.delete(item.requestId);
      if (response === null) {
        // Withdrawn while it waited: it never runs.
        if (waiter.signal.aborted) return;
        if (entries.get(item.requestId) === existing) {
          entries.delete(item.requestId);
          receive(client, item);
        }
        return;
      }
      existing.acknowledged = false;
      return sendResponse(item.requestId, response, client, existing);
    });
    return;
  }

  // Unacknowledged results stay retained for replay protection, so admission
  // stops once retention is full: the daemon sees a failure (nothing ran) and
  // the map never grows past its bound.
  trimRetainedEntries(MAX_RETAINED_HOST_REQUESTS - 1);
  if (
    inFlightCount >= MAX_IN_FLIGHT_HOST_REQUESTS ||
    entries.size >= MAX_RETAINED_HOST_REQUESTS
  ) {
    void sendResponse(item.requestId, failureResponseFor(item.payload), client);
    return;
  }

  const abort = new AbortController();
  inFlightCount += 1;
  const promise = executeSettledPayload(item.payload, abort.signal);
  const entry: HostRequestEntry = {
    abort,
    settled: false,
    acknowledged: false,
    settledAt: null,
    promise,
  };
  entries.set(item.requestId, entry);
  void promise.finally(() => {
    entry.settled = true;
    entry.settledAt = Date.now();
    inFlightCount = Math.max(0, inFlightCount - 1);
    trimRetainedEntries();
  });
  void promise.then((response) => {
    // Nothing ran: nothing to protect from replay.
    if (response === null) {
      entry.acknowledged = true;
      trimRetainedEntries();
      return;
    }
    // A control that applied keeps replay protection until the daemon
    // confirms its settlement, even if it finished after a withdrawal or a
    // disconnect; a failed send leaves it retained for reconnect replay.
    return sendResponse(item.requestId, response, client, entry);
  });
}

async function executeSettledPayload(
  payload: ManagedDelegationHostRequestPayload,
  signal: AbortSignal,
): Promise<ManagedDelegationHostResponsePayload | null> {
  if (signal.aborted) return null;
  try {
    return await executeHostPayload(payload, signal);
  } catch (error) {
    logMainProcessError(
      '[delegation-control-owner] host request failed',
      error,
    );
    return signal.aborted ? null : failureResponseFor(payload);
  }
}

function boundErrorMessage(message: string, fallback: string): string {
  const trimmed = message.trim();
  if (trimmed.length === 0) return fallback;
  return trimmed.slice(0, MAX_ERROR_MESSAGE_LENGTH);
}

async function executeHostPayload(
  payload: ManagedDelegationHostRequestPayload,
  signal: AbortSignal,
): Promise<ManagedDelegationHostResponsePayload | null> {
  if (signal.aborted) return null;
  switch (payload.action) {
    case 'delegation.message': {
      const { deliverLiveManagedDelegationMessageForHost } =
        await import('../agents/delegation/service');
      if (signal.aborted) return null;
      const outcome = await deliverLiveManagedDelegationMessageForHost(
        {
          projectId: payload.projectId,
          worktreeId: payload.worktreeId,
          chatId: payload.chatId,
          delegationId: payload.delegationId,
          operation: payload.operation,
          ...(payload.message !== undefined
            ? { message: payload.message }
            : {}),
          operationId: payload.operationId,
        },
        payload.expectedStore,
        signal,
      );
      if (outcome.kind === 'withdrawn') return null;
      if (outcome.kind === 'no_live_broker') {
        return {
          action: 'delegation.message',
          outcome: { kind: 'no_live_broker' },
        };
      }
      if (!outcome.result.ok) {
        return {
          action: 'delegation.message',
          outcome: { kind: 'result', result: outcome.result },
        };
      }
      if (payload.expectedStore === 'legacy') {
        // Never silently downgrade a legacy v1 receipt to v2 bounded
        // projection: preserve full snapshot fidelity up to the 4 MiB wire cap
        // and fail explicitly if exceeded.
        const snapshotJson = JSON.stringify(outcome.result.snapshot);
        if (
          Buffer.byteLength(snapshotJson, 'utf8') <=
          MANAGED_DELEGATION_LEGACY_SNAPSHOT_MAX_BYTES
        ) {
          return {
            action: 'delegation.message',
            outcome: { kind: 'legacy_result', snapshotJson },
          };
        }
        return {
          action: 'delegation.message',
          outcome: {
            kind: 'result',
            result: {
              ok: false,
              code: 'failed',
              error: "Couldn't send the delegate's message.",
            },
          },
        };
      }
      return {
        action: 'delegation.message',
        outcome: {
          kind: 'result',
          result: boundManagedMessageSnapshot(outcome.result.snapshot),
        },
      };
    }

    case 'delegation.stop': {
      const { stopManagedDelegationForUser } =
        await import('../agents/delegation/service');
      if (signal.aborted) return null;
      const result = await stopManagedDelegationForUser(
        {
          projectId: payload.projectId,
          worktreeId: payload.worktreeId,
          chatId: payload.chatId,
        },
        payload.delegationId,
        payload.expectedRunGeneration,
      );
      return {
        action: 'delegation.stop',
        result: result.ok
          ? { ok: true }
          : {
              ok: false,
              error: boundErrorMessage(
                result.error.message,
                "Couldn't stop the delegation.",
              ),
              errorCode: result.error.code,
              retryable: result.error.retryable,
            },
      };
    }

    case 'delegation.stopAll': {
      const { stopAllManagedDelegationsForUser } =
        await import('../agents/delegation/service');
      if (signal.aborted) return null;
      const result = await stopAllManagedDelegationsForUser({
        projectId: payload.projectId,
        worktreeId: payload.worktreeId,
        chatId: payload.chatId,
      });
      return {
        action: 'delegation.stopAll',
        result: result.ok
          ? {
              ok: true,
              stopped: result.value.stopped,
              delegationIds: [...result.value.delegationIds],
            }
          : {
              ok: false,
              error: boundErrorMessage(
                result.error.message,
                "Couldn't stop the delegation.",
              ),
              errorCode: result.error.code,
              retryable: result.error.retryable,
            },
      };
    }

    case 'delegation.nativeSubagent.interrupt': {
      const result = await interruptNativeSubagentInProcess(
        {
          projectId: payload.projectId,
          worktreeId: payload.worktreeId,
          chatId: payload.chatId,
          subagentKind: payload.subagentKind,
          subagentId: payload.subagentId,
        },
        signal,
      );
      if (result === null) return null;
      return { action: 'delegation.nativeSubagent.interrupt', result };
    }

    case 'delegation.policy.update': {
      try {
        const { settleManagedDelegationPolicyUpdate } =
          await import('../agents/delegation/service');
        if (signal.aborted) return null;
        // Settles against the newest committed preference, never the request's
        // own values when a newer commit exists: a delayed or replayed update
        // cannot reopen admission after Off or restore an older limit.
        const applied = await settleManagedDelegationPolicyUpdate({
          ...(payload.mode !== undefined ? { mode: payload.mode } : {}),
          ...(payload.maxDepth !== undefined
            ? { maxDepth: payload.maxDepth }
            : {}),
          ...(payload.maxConcurrent !== undefined
            ? { maxConcurrent: payload.maxConcurrent }
            : {}),
          ...(payload.lifetimeLimit !== undefined
            ? { lifetimeLimit: payload.lifetimeLimit }
            : {}),
        });
        return { action: 'delegation.policy.update', ok: true, applied };
      } catch (error) {
        logMainProcessError(
          '[delegation-control-owner] policy update failed',
          error,
        );
        return {
          action: 'delegation.policy.update',
          ok: false,
          error: 'Delegation policy update failed.',
        };
      }
    }

    case 'delegation.revoke': {
      try {
        const { revokeManagedDelegations } =
          await import('../agents/delegation/service');
        if (signal.aborted) return null;
        await revokeManagedDelegations(payload.harnessId);
        return { action: 'delegation.revoke', ok: true };
      } catch (error) {
        logMainProcessError('[delegation-control-owner] revoke failed', error);
        return {
          action: 'delegation.revoke',
          ok: false,
          error: 'Delegation revocation was incomplete.',
        };
      }
    }

    case 'delegation.scope.close': {
      try {
        const { closeManagedDelegationScopeForLifecycle } =
          await import('../agents/delegation/service');
        if (signal.aborted) return null;
        await closeManagedDelegationScopeForLifecycle({
          projectId: payload.projectId,
          worktreeId: payload.worktreeId,
          ...(payload.chatId !== undefined ? { chatId: payload.chatId } : {}),
        });
        return { action: 'delegation.scope.close', ok: true };
      } catch (error) {
        logMainProcessError(
          '[delegation-control-owner] scope close failed',
          error,
        );
        return {
          action: 'delegation.scope.close',
          ok: false,
          error: 'Delegation scope cleanup was incomplete.',
        };
      }
    }

    case 'delegation.lifetime.sync': {
      const { syncManagedDelegationLifetimeBaselineForHost } =
        await import('../agents/delegation/service');
      if (signal.aborted) return null;
      await syncManagedDelegationLifetimeBaselineForHost(
        {
          projectId: payload.projectId,
          worktreeId: payload.worktreeId,
        },
        payload.uncertain ? { uncertain: true } : undefined,
      );
      return { action: 'delegation.lifetime.sync', ok: true };
    }
  }
}

function failureResponseFor(
  payload: ManagedDelegationHostRequestPayload,
): ManagedDelegationHostResponsePayload {
  switch (payload.action) {
    case 'delegation.message':
      return {
        action: 'delegation.message',
        outcome: {
          kind: 'result',
          result: {
            ok: false,
            code: 'failed',
            error: "Couldn't send the delegate's message.",
          },
        },
      };
    // Refused before it ran (owner at capacity): a same-key retry must run.
    case 'delegation.stop':
      return {
        action: 'delegation.stop',
        result: {
          ok: false,
          error: "Couldn't stop the delegation.",
          errorCode: 'capacity_exceeded',
          retryable: true,
        },
      };
    case 'delegation.stopAll':
      return {
        action: 'delegation.stopAll',
        result: {
          ok: false,
          error: "Couldn't stop the delegation.",
          errorCode: 'capacity_exceeded',
          retryable: true,
        },
      };
    case 'delegation.nativeSubagent.interrupt':
      return {
        action: 'delegation.nativeSubagent.interrupt',
        result: {
          ok: false,
          code: 'failed',
          error: "Couldn't interrupt the native subagent.",
        },
      };
    case 'delegation.policy.update':
      return {
        action: 'delegation.policy.update',
        ok: false,
        error: 'Delegation policy update failed.',
      };
    case 'delegation.revoke':
      return {
        action: 'delegation.revoke',
        ok: false,
        error: 'Delegation revocation failed.',
      };
    case 'delegation.scope.close':
      return {
        action: 'delegation.scope.close',
        ok: false,
        error: 'Delegation scope cleanup failed.',
      };
    case 'delegation.lifetime.sync':
      return { action: 'delegation.lifetime.sync', ok: false };
  }
}

function dispose(): void {
  disposed = true;
  clearReconnectTimer();
  abortReplayWaiters();
  for (const entry of entries.values()) {
    entry.acknowledged = true;
    entry.abort.abort();
  }
  entries.clear();
  inFlightCount = 0;
  const current = subscription;
  subscription = null;
  if (current) {
    current.client.signal.removeEventListener('abort', current.onClientAbort);
    current.stream?.close();
  }
}

function interruptFailure(
  code: Extract<NativeSubagentInterruptResult, { ok: false }>['code'],
  error: string,
): NativeSubagentInterruptResult {
  return { ok: false, code, error };
}

/**
 * Interrupts a provider-native child in this process without widening the
 * request to its root chat. The core-daemon owner settles
 * `worker.agent.subagent.interrupt` through it, and a host where daemon
 * control is not selected calls it directly.
 * `signal` stops the attempt before any interrupt is issued.
 */
export async function interruptNativeSubagentInProcess(
  request: NativeSubagentInterruptRequest,
  signal?: AbortSignal,
): Promise<NativeSubagentInterruptResult | null> {
  const { agentSessionRuntime } =
    await import('@canopy/core-runtime/node/agent/session');
  const {
    getClaudeNativeSubagentTaskForSession,
    getCodexNativeSubagentInterruptState,
  } = agentSessionRuntime();
  if (signal?.aborted) return null;

  if (request.subagentKind === 'codex-native') {
    const state = getCodexNativeSubagentInterruptState(
      request.projectId,
      request.worktreeId,
      request.chatId,
      request.subagentId,
    );
    if (state === 'not_found') {
      return interruptFailure(
        'not_found',
        'Native subagent was not found in this chat.',
      );
    }
    if (state === 'not_running') {
      return interruptFailure(
        'not_running',
        'Native subagent is no longer running.',
      );
    }
    // CodexRuntimeService exposes only root-turn interruption, which also
    // invalidates root approvals and questions. Never use it for a child.
    return interruptFailure(
      'unsupported',
      "Couldn't interrupt this Codex subagent safely.",
    );
  }

  const task = getClaudeNativeSubagentTaskForSession(
    request.projectId,
    request.worktreeId,
    request.chatId,
    request.subagentId,
  );
  if (!task) {
    return interruptFailure(
      'not_found',
      'Native subagent was not found in this chat.',
    );
  }

  try {
    const { stopNativeSubagentForClaudeSession } = (
      await import('@canopy/core-runtime/node/agent/providers/claude')
    ).claudeRuntime();
    if (signal?.aborted) return null;
    const outcome = await stopNativeSubagentForClaudeSession(
      request.projectId,
      request.worktreeId,
      request.chatId,
      request.subagentId,
      task.taskId,
      task.backgrounded,
    );
    if (outcome === 'stopped') return { ok: true };
    if (outcome === 'unsupported')
      return interruptFailure(
        'unsupported',
        "Couldn't safely background this Claude subagent.",
      );
    if (outcome === 'not_running') {
      return interruptFailure(
        'not_running',
        'Native subagent is no longer running.',
      );
    }
    return interruptFailure(
      'failed',
      "Couldn't interrupt the Claude subagent.",
    );
  } catch {
    return interruptFailure(
      'failed',
      "Couldn't interrupt the Claude subagent.",
    );
  }
}
