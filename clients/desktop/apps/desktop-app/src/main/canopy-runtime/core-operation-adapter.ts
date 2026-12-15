import { randomUUID } from 'node:crypto';

import { RemoteOperationService } from '@canopy/core-runtime/node/operations/remote';
import { createRemoteCoreOperationHandlers } from '@canopy/core-runtime/node/operations/handlers';
import {
  type CoreOperationHandlers,
  type OperationLedgerTransport,
  type OperationServicePort,
  type OwnerLivenessSignal,
  type RemoteOperationServiceOptions,
} from '@canopy/core-runtime/node/operations';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { onDaemonOwnerQuit } from './electron-daemon-owner';
import { createOwnerLiveness } from './owner-liveness';
import type { ElectronDaemonHealth } from './electron-daemon-health';

/*
 * Registers `core.operation.*` on the desktop dispatcher (CAN-4130). The core
 * daemon owns the durable operation ledger on every platform (CAN-9905);
 * Electron main opens no local ledger and reaches it through the remote
 * service below. Domains (pipelines, scripts, hooks) register with `service`
 * as they adopt operation records.
 */

export interface CoreOperationAdapter extends CoreOperationHandlers {
  readonly service: OperationServicePort;
  close(): void;
}

/**
 * This process's run as the ledger owner, minted by its first adapter rather
 * than at module load: its owner sessions resume it, so a reconnect or a
 * daemon restart leaves the work running here as it is.
 */
let processOwnerRun: string | undefined;

/** The daemon-held ledger's service, while one is open in this process. */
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

/**
 * Whether a turn's admission would get its session in time where the daemon
 * holds the operation ledger (CAN-6986); nothing to wait for where the ledger
 * is in this process. Sends no admission and records nothing.
 */
export async function daemonOperationServiceAdmitting(options?: {
  readonly live?: boolean;
}): Promise<void> {
  await daemonOperationService?.admitting(options);
}

/** The daemon-owned ledger; Electron main retains cancellation and domain recovery. */
export function createDaemonCoreOperationAdapter(options: {
  /** The owner connection's client; read at each call. */
  readonly ownerClient: () => Promise<OperationLedgerTransport>;
  readonly replaceConnection?: RemoteOperationServiceOptions['replaceConnection'];
  /** Whether the background service runs; main's health and daemon by default. */
  readonly liveness?: OwnerLivenessSignal;
}): CoreOperationAdapter & { readonly service: RemoteOperationService } {
  processOwnerRun ??= randomUUID();
  const generation = ++trackingGeneration;
  projectTracking(generation, false);
  const service = new RemoteOperationService({
    transport: options.ownerClient,
    replaceConnection: options.replaceConnection,
    ownerRun: processOwnerRun,
    liveness: options.liveness ?? createOwnerLiveness(),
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
  });
  // A quit's ledger calls end within its budget; the next launch reconciles.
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
