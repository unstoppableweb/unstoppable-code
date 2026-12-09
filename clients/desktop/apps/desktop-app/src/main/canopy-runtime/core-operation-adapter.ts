import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

import {
  OperationLedgerError,
  OperationService,
  RemoteOperationService,
  createCoreOperationHandlers,
  createRemoteCoreOperationHandlers,
  type CoreOperationHandlers,
  type OperationLedger,
  type OperationLedgerTransport,
  type OperationServicePort,
  type OwnerLivenessSignal,
  type RemoteOperationServiceOptions,
} from '@canopy/core-runtime/node/operations';
import {
  assertRowWritable,
  StorageRowOwnerError,
} from '@canopy/core-runtime/node/pipeline/store';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { createOwnerLiveness } from './owner-liveness';
import type { ElectronDaemonHealth } from './electron-daemon-health';

/*
 * Registers `core.operation.*` on the desktop dispatcher (CAN-4130). The
 * operation service in `@canopy/core-runtime/node/operations` owns the
 * durable operation ledger; this adapter is its only owner in Electron main
 * and resolves the ledger with main's canonical path helper. The ledger and
 * `node:sqlite` load on the first operation call or domain admission, never
 * at startup. Domains (pipelines, scripts, hooks) register with `service`
 * as they adopt operation records.
 */

export interface CoreOperationAdapter extends CoreOperationHandlers {
  readonly service: OperationServicePort;
  close(): void;
}

async function assertLedgerWritable(ledgerFile: string): Promise<void> {
  try {
    // The owner record sits under the data root, beside operations/.
    await assertRowWritable(
      dirname(dirname(ledgerFile)),
      'operation_ledger',
      'electron_main',
    );
  } catch (error) {
    if (error instanceof StorageRowOwnerError)
      throw new OperationLedgerError(
        'WRITER_UNAVAILABLE',
        error.message,
        error,
      );
    throw error;
  }
}

export function createCoreOperationAdapter(options: {
  ledgerPath: () => string;
}): Omit<CoreOperationAdapter, 'service'> & {
  readonly service: OperationService;
} {
  const { ledgerPath } = options;
  const service = new OperationService({
    openLedger: async (): Promise<OperationLedger> => {
      const ledgerFile = ledgerPath();
      await assertLedgerWritable(ledgerFile);
      const { OperationLedger } =
        await import('@canopy/core-runtime/node/operations/ledger');
      return OperationLedger.open(ledgerFile, {
        onIdentityRetention: (result): void => {
          if (result.status === 'pruned')
            logMainProcessInfo(
              `[operations] deleted ${result.operations} settled helper-run operation rows past retention`,
            );
          else if (result.status === 'indexed')
            logMainProcessInfo(
              `[operations] built the identity retention index in ${result.durationMs} ms`,
            );
          else
            logMainProcessWarn(
              '[operations] identity retention batch failed; rows kept',
              result.error,
            );
        },
      });
    },
    onError: (error, context): void => {
      logMainProcessWarn(`[operations] ${context} failed`, error);
    },
  });
  const handlers = createCoreOperationHandlers(service);
  return {
    queries: {
      'core.operation.get': handlers.queries['core.operation.get'],
      'core.operation.list': handlers.queries['core.operation.list'],
    },
    instructions: {
      'core.operation.cancel': handlers.instructions['core.operation.cancel'],
    },
    streams: {
      'core.operation.events': handlers.streams['core.operation.events'],
    },
    service,
    close: (): void => {
      service.close();
    },
  };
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
