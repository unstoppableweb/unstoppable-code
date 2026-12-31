import { randomUUID } from 'node:crypto';

import { RemoteOperationService } from '@canopy/core-runtime/node/operations/remote';
import { createRemoteCoreOperationHandlers } from '@canopy/core-runtime/node/operations/handlers';
import { CORE_SUMMARY_REGENERATE_KIND } from '@canopy/core-runtime/node/summary/core-summary-schedule';
import {
  type CoreOperationHandlers,
  type OperationLedgerTransport,
  type OperationServicePort,
  type RemoteOperationServiceOptions,
} from '@canopy/core-runtime/node/operations';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { toCanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_INITIATED_WORK_DAEMON_HOOK_RUN_KIND,
  CORE_INITIATED_WORK_HOOK_CHAT_KIND,
  CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND,
  CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND,
  type CoreOperationCancelResult,
} from '@canopy/protocol/canopy-core';
import { onDaemonOwnerQuit } from './electron-daemon-owner';
import { createOwnerLiveness } from './owner-liveness';
import type { ElectronDaemonHealth } from './electron-daemon-health';

export interface CoreOperationAdapter extends CoreOperationHandlers {
  readonly service: OperationServicePort;
  close(): void;
}

let processOwnerRun: string | undefined;

let daemonOperationService: RemoteOperationService | undefined;
let trackingGeneration = 0;
let trackingHealth: Promise<ElectronDaemonHealth> | undefined;

function projectTracking(generation: number, lost: boolean): void {
  if (!lost && !trackingHealth) return;
  trackingHealth ??= import('./electron-daemon-health').then(
    ({ getElectronDaemonHealth }) => getElectronDaemonHealth(),
  );
  const pending = trackingHealth;
  void pending
    .then((health) => {
      if (generation === trackingGeneration)
        health.noteOperationTrackingLost(lost);
    })
    .catch((error: unknown) => {
      if (trackingHealth === pending) {
        trackingHealth = undefined;
        logMainProcessWarn(
          '[operations] tracking status projection failed',
          error,
        );
      }
    });
}

export async function daemonOperationServiceAdmitting(options?: {
  readonly live?: boolean;
}): Promise<void> {
  await daemonOperationService?.admitting(options);
}

const DAEMON_DOMAIN_KINDS = [
  CORE_INITIATED_WORK_DAEMON_HOOK_RUN_KIND,
  CORE_INITIATED_WORK_HOOK_CHAT_KIND,
  CORE_INITIATED_WORK_QUEUED_HOOK_CHAT_KIND,
  CORE_INITIATED_WORK_QUEUED_HOOK_PIPELINE_KIND,
  CORE_SUMMARY_REGENERATE_KIND,
] as const;

type LocalSummaryOperationCanceller = (
  operationId: string,
) => Promise<'cancelled' | 'requested' | null>;

let localSummaryOperationCanceller: LocalSummaryOperationCanceller | null =
  null;

export function setLocalSummaryOperationCanceller(
  canceller: LocalSummaryOperationCanceller | null,
): void {
  localSummaryOperationCanceller = canceller;
}

export async function cancelLocalSummaryOperation(
  operationId: string,
): Promise<CoreOperationCancelResult | null> {
  if (!localSummaryOperationCanceller) return null;
  const localOutcome = await localSummaryOperationCanceller(operationId);
  if (localOutcome === null) return null;
  const operation = await daemonOperationService?.get(operationId);
  if (!operation) return null;
  return {
    operation,
    outcome:
      operation.status === 'completed' || operation.status === 'failed'
        ? 'already-terminal'
        : localOutcome,
  };
}

async function deliverCancelInDaemon(
  operationId: string,
  request: { reason: string },
): Promise<CoreOperationCancelResult> {
  const local = await cancelLocalSummaryOperation(operationId);
  if (local) return local;
  const { daemonOperationCancelClient } =
    await import('../lib/daemon-operation-cancel-route');
  const client = await daemonOperationCancelClient();
  try {
    return await client.instruction('core.operation.cancel', {
      operationId,
      ...request,
    });
  } catch (error) {
    throw new CanopyOperationError(toCanopyClientError(error).payload);
  }
}

export function createDaemonCoreOperationAdapter(options: {
  readonly ownerClient: () => Promise<OperationLedgerTransport>;
  readonly replaceConnection: RemoteOperationServiceOptions['replaceConnection'];
}): CoreOperationAdapter & { readonly service: RemoteOperationService } {
  processOwnerRun ??= randomUUID();
  const generation = ++trackingGeneration;
  projectTracking(generation, false);
  const service = new RemoteOperationService({
    transport: options.ownerClient,
    replaceConnection: options.replaceConnection,
    ownerRun: processOwnerRun,
    liveness: createOwnerLiveness(),
    onError: (error, context): void => {
      logMainProcessWarn(`[operations] ${context} failed`, error);
    },
    onEventsTracking: (state): void => {
      if (daemonOperationService === service)
        projectTracking(generation, state === 'lost');
    },
    onEventRecoveryDiagnostic: (message): void => {
      logMainProcessInfo(`[operations] ${message}`);
    },
    ledgerDomainCancel: {
      kinds: DAEMON_DOMAIN_KINDS,
      deliver: deliverCancelInDaemon,
    },
  });
  onDaemonOwnerQuit(() => service.beginShutdown());
  const handlers = createRemoteCoreOperationHandlers(service);
  daemonOperationService = service;
  return {
    ...handlers,
    service,
    close: (): void => {
      if (daemonOperationService === service) {
        daemonOperationService = undefined;
        projectTracking(++trackingGeneration, false);
      }
      service.close();
    },
  };
}
