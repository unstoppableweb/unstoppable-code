import { createHash, randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  PLAN_GRANTS,
  type CanopyCallerDescriptor,
  type PlanDiagramGenerateParams,
  type PlanDiagramGenerateResult,
  type PlanScope,
} from '@canopy/protocol/canopy-core';
import type { TrackedPlanData } from '@canopy/desktop-shared/types';
import {
  resolveReadRoutePlatform,
  type ReadRoutePlatform,
} from '../canopy-runtime/daemon-read-route-guard';
import { isDaemonRoutableWindowCaller } from '../canopy-runtime/daemon-routable-caller';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  isDaemonOwnerClaimUnsupported,
  isDaemonOwnerRefusedForGood,
} from '../canopy-runtime/electron-daemon-owner';
import type * as PlanDiagramHost from '../canopy-runtime/plan-diagram-host';
import {
  ensureDaemonPipelineOwnerSettlement,
  setDaemonPipelineOwnerScopeHandler,
} from '../pipelines/daemon-pipeline-owner';
import { logMainProcessWarn } from './main-process-logging';
import { getTrackedPlan } from './plan-persistence';

/**
 * Electron main's `core.plan.diagram.generate` daemon route (CAN-9910).
 *
 * Local desktop window diagram generation requests route to `core-daemon` on
 * macOS, Linux, and Windows (`win32: true`). The daemon owns request
 * validation, scope/writability admission, stored-plan lookup and revision CAS,
 * keyed idempotency replay, and person-caller attendedness derivation, then
 * dispatches `owner.plan.diagram.generate` back over `core:plan` so Electron
 * main's single plan diagram scheduler coordinates the run alongside debounced
 * content-change generations and window pushes.
 *
 * Non-window callers (Remote Control bridges, agent/pipeline principals) stay
 * on the in-process path so unattended callers never adopt main's window
 * principal. Selected window requests fail closed on daemon outages and fall
 * back only on exact `capability_unavailable`.
 */

/** Which hosts route window `core.plan.diagram.generate` calls to the daemon. */
export const DAEMON_PLAN_DIAGRAM_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const PLAN_DIAGRAM_CLIENT_INSTANCE_ID = 'electron-main:plan-diagram';
const MAX_OWNER_MESSAGE_CHARS = 1_024;

let controlLifetime = new AbortController();
let ownerHandlerInstalled = false;
let diagramHost: typeof PlanDiagramHost | undefined;

const loadDiagramHost = async (): Promise<typeof PlanDiagramHost> =>
  (diagramHost ??= await import('../canopy-runtime/plan-diagram-host'));

export interface PlanDiagramOwnerHandlers {
  getPlan(scope: PlanScope, planId: string): Promise<TrackedPlanData | null>;
  modelUnavailable(): Promise<string | null>;
  request(
    plan: TrackedPlanData,
    attended: boolean,
  ): Promise<'started' | 'queued'>;
}

const defaultOwnerHandlers: PlanDiagramOwnerHandlers = {
  getPlan: (scope, planId) =>
    getTrackedPlan(scope.projectId, scope.worktreeId, planId),
  modelUnavailable: async () =>
    (await loadDiagramHost()).planDiagramModelUnavailable(),
  request: async (plan, attended) =>
    (await loadDiagramHost()).requestPlanDiagramGeneration(plan, attended),
};

function isLapsedLease(error: unknown): boolean {
  return (
    (error instanceof CanopyClientError ||
      error instanceof CanopyOperationError) &&
    error.payload.kind === 'not_found'
  );
}

function isCapabilityUnavailable(error: unknown): boolean {
  return (
    (error instanceof CanopyClientError ||
      error instanceof CanopyOperationError) &&
    error.payload.kind === 'capability_unavailable'
  );
}

function isConfirmedOwnerCapabilityUnavailable(error: unknown): boolean {
  return (
    isCapabilityUnavailable(error) ||
    isDaemonOwnerRefusedForGood(error) ||
    isDaemonOwnerClaimUnsupported(error)
  );
}

function planDiagramUnavailable(
  retry: 'same_idempotency_key' | 'never',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "Couldn't start plan diagram generation because the app's background service is unavailable. Try again in a moment.",
    retry: { kind: retry },
  });
}

function logRouteFallback(reason: string): void {
  logMainProcessWarn('[plan-diagram] ran in process', {
    operation: 'core.plan.diagram.generate',
    reason,
  });
}

/**
 * Caller-scoped deterministic idempotency key for forwarded
 * `core.plan.diagram.generate` instructions, because main shares one proven
 * peer session across desktop windows.
 */
export function forwardedPlanDiagramKey(
  caller: CanopyCallerDescriptor,
  idempotencyKey: string,
): string {
  return createHash('sha256')
    .update('core.plan.diagram.generate\0')
    .update(caller.principalId)
    .update('\0')
    .update(caller.clientInstanceId)
    .update('\0')
    .update(idempotencyKey)
    .digest('hex');
}

export function selectDaemonPlanDiagramGenerate(
  caller: CanopyCallerDescriptor | undefined,
  platform: ReadRoutePlatform | null = resolveReadRoutePlatform(),
): boolean {
  if (platform === null || !DAEMON_PLAN_DIAGRAM_PLATFORMS[platform])
    return false;
  return isDaemonRoutableWindowCaller(caller);
}

async function connectPlanDiagramSession(): Promise<
  Awaited<
    ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
  >['client']
> {
  getElectronDaemonHealth().setConsumerEnabled('plan_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  return (
    await getElectronDaemonConnections().get(
      {
        principalId: 'local-desktop-user',
        clientInstanceId: PLAN_DIAGRAM_CLIENT_INSTANCE_ID,
        authorityId,
        interfaceKind: 'desktop',
        grants: [PLAN_GRANTS.write],
      },
      controlLifetime.signal,
    )
  ).client;
}

async function ensurePlanDiagramOwnerSettlement(): Promise<void> {
  try {
    await ensureDaemonPipelineOwnerSettlement();
  } catch (error) {
    if (isConfirmedOwnerCapabilityUnavailable(error)) {
      throw new CanopyOperationError(
        {
          kind: 'capability_unavailable',
          message: 'This process is not the background service owner.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
    throw markUnreachable(
      error,
      daemonUnreachableReason(error) ?? 'host_unavailable',
    );
  }
}

/**
 * Registers the `core:plan` owner scope handler on `daemon-pipeline-owner` so
 * core-daemon can dispatch `owner.plan.diagram.generate` to Electron main's
 * plan diagram scheduler.
 */
export function servePlanDiagramOwnerRequests(
  handlers: PlanDiagramOwnerHandlers = defaultOwnerHandlers,
): void {
  const BAD = { status: 'failure' as const, failureReason: null, outputs: {} };
  setDaemonPipelineOwnerScopeHandler(
    'core:plan',
    async ({ request }, signal) => {
      if (request.action !== 'owner.plan.diagram.generate') {
        return {
          result: {
            ...BAD,
            message: 'Unsupported plan owner request.',
          },
        };
      }
      if (signal.aborted) {
        return {
          result: {
            ...BAD,
            message: 'Plan diagram generation cancelled.',
          },
        };
      }
      try {
        const unavailable = await handlers.modelUnavailable();
        if (signal.aborted) {
          return {
            result: {
              ...BAD,
              message: 'Plan diagram generation cancelled.',
            },
          };
        }
        if (unavailable !== null) {
          return {
            result: {
              status: 'owner',
              value: {
                kind: 'plan.diagram.generate',
                outcome: 'refused',
                reason: 'DIAGRAM_MODEL_UNAVAILABLE',
                message: unavailable.slice(0, MAX_OWNER_MESSAGE_CHARS),
              },
            },
          };
        }
        const plan = await handlers.getPlan(request.scope, request.planId);
        if (signal.aborted) {
          return {
            result: {
              ...BAD,
              message: 'Plan diagram generation cancelled.',
            },
          };
        }
        if (!plan) {
          return {
            result: {
              status: 'owner',
              value: {
                kind: 'plan.diagram.generate',
                outcome: 'result',
                status: 'missing',
              },
            },
          };
        }
        const status = await handlers.request(plan, request.attended);
        return {
          result: {
            status: 'owner',
            value: {
              kind: 'plan.diagram.generate',
              outcome: 'result',
              status,
              revision: plan.latestRevisionNumber,
            },
          },
        };
      } catch (error) {
        if (signal.aborted) {
          return {
            result: {
              ...BAD,
              message: 'Plan diagram generation cancelled.',
            },
          };
        }
        logMainProcessWarn('[plan-diagram] owner generation request failed', {
          error: error instanceof Error ? error.name : 'unknown',
        });
        return {
          result: {
            status: 'owner',
            value: { kind: 'plan.diagram.generate', outcome: 'failed' },
          },
        };
      }
    },
  );
  ownerHandlerInstalled = true;
}

function ensureOwnerHandlerInstalled(): void {
  if (!ownerHandlerInstalled) servePlanDiagramOwnerRequests();
}

/**
 * Routes `core.plan.diagram.generate` for local desktop windows to core-daemon
 * on macOS, Linux, and Windows (CAN-9910).
 */
export async function generatePlanDiagramsInDaemon(
  params: PlanDiagramGenerateParams,
  context: CanopyHandlerContext,
  inProcess: () => Promise<PlanDiagramGenerateResult>,
): Promise<PlanDiagramGenerateResult> {
  if (!selectDaemonPlanDiagramGenerate(context.caller)) return inProcess();
  if (getElectronDaemonHealth().isLatched())
    throw planDiagramUnavailable('same_idempotency_key');
  ensureOwnerHandlerInstalled();
  const idempotencyKey = forwardedPlanDiagramKey(
    context.caller,
    context.metadata.idempotencyKey ?? randomUUID(),
  );
  const metadata = {
    idempotencyKey,
    ...(context.metadata.deadlineAt === undefined
      ? {}
      : { deadlineAt: context.metadata.deadlineAt }),
  };
  let sent = false;
  try {
    const session = await connectPlanDiagramSession();
    if (!session.manifest.has('operations', 'core.plan.diagram.generate')) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message:
          'The background service does not serve core.plan.diagram.generate.',
        retry: { kind: 'never' },
      });
    }
    await ensurePlanDiagramOwnerSettlement();
    try {
      sent = true;
      return await session.instruction('core.plan.diagram.generate', params, {
        metadata,
        signal: context.signal,
      });
    } catch (error) {
      throw session.signal.aborted && !controlLifetime.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    }
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('plan_reads', reason);
      throw planDiagramUnavailable(sent ? 'never' : 'same_idempotency_key');
    }
    if (isLapsedLease(error))
      throw planDiagramUnavailable(sent ? 'never' : 'same_idempotency_key');
    if (isCapabilityUnavailable(error)) {
      logRouteFallback('capability_unavailable');
      return inProcess();
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}

/** Resets module-level route state between isolated tests. */
export function resetDaemonPlanDiagramRouteForTests(): void {
  controlLifetime.abort();
  controlLifetime = new AbortController();
  ownerHandlerInstalled = false;
  setDaemonPipelineOwnerScopeHandler('core:plan', null);
}
