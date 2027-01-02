import { setTimeout as sleep } from 'node:timers/promises';
import { app } from 'electron';
import {
  classifyCanopyDescriptor,
  probeCanopyDaemon,
  type CanopyRuntimeDescriptor,
} from '@canopy/core-client/node';
import type { CopilotServiceRepair } from '@canopy/desktop-shared/types/copilot-connection';
import {
  CORE_RUNTIME_STOP_GRANT,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { isOwnerStillRunning } from '../canopy-runtime/daemon-owner-refusal';
import { resolveReadRoutePlatform } from '../canopy-runtime/daemon-read-route-guard';
import {
  areElectronDaemonStartsAllowed,
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  getElectronDaemonHost,
  waitForElectronDaemonRelease,
} from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonSession } from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import {
  ELECTRON_DAEMON_DEFINITIONS,
  type ElectronDaemonClient,
} from '../canopy-runtime/electron-daemon-host';
import {
  daemonOwnerClaims,
  daemonOwnerLifetime,
  getDaemonOwnerSession,
  isDaemonOwnerQuitting,
  onDaemonOwnerQuit,
  otherDaemonOwner,
  OWNER_CLAIM_RETRY,
  ownerRefusalFor,
} from '../canopy-runtime/electron-daemon-owner';
import {
  retryPastEndedElectronDaemonLease,
  waitForElectronDaemonRetryLease,
} from '../canopy-runtime/electron-daemon-retry-lease';
import { getErrorCode } from '../lib/error-properties';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { isProcessRunning } from '../lib/process-running';
import { allowlistedErrorCode } from '../observability/telemetry-error-details';
import { CopilotVaultUnavailableError } from './connection-proxy';
import { getCopilotConnectionDaemonRoute } from './daemon-copilot-connection-access';
import { payloadOf } from './daemon-copilot-connection-route';
import { getCopilotVaultDaemonPort } from './daemon-copilot-vault-access';
import { copilotVaultConnectionSelected } from './daemon-copilot-vault-route';
import {
  createCopilotServiceRepairs,
  type CopilotReadiness,
  type CopilotServiceRepairPorts,
  type CopilotServiceRepairs,
} from './service-repair';

const STOP = 'core.runtime.stop' as const;
const ADMIT = 'worker.agent.copilotConnection.admit' as const;
const STATUS = 'core.vault.copilot.connection.status' as const;
const STOP_CALL_MS = 10_000;
const SERVES_READ_MS = 10_000;
const RELEASE_WAIT_MS = 60_000;
const CLAIM_WAIT_MS = 12_500;
const CLAIM_POLL_MS = 100;
const ATTACH_TRIES = 3;

const vaultSelected = (): boolean =>
  copilotVaultConnectionSelected(resolveReadRoutePlatform());

async function withOwnSession<T>(
  signal: AbortSignal,
  use: (session: ElectronDaemonSession<ElectronDaemonClient>) => Promise<T>,
): Promise<T> {
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:copilot-service-repair',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_RUNTIME_STOP_GRANT],
  };
  const session = await getElectronDaemonConnections().get(caller, signal, {
    reprobe: true,
  });
  try {
    await waitForElectronDaemonRetryLease(session);
    return await use(session);
  } finally {
    await session.close().catch(() => undefined);
  }
}

async function published(
  signal: AbortSignal,
): Promise<CanopyRuntimeDescriptor | null> {
  const { descriptor, supervisor } = (await getElectronDaemonHost()).launch
    .ports;
  const state = await classifyCanopyDescriptor({
    source: descriptor,
    supervisor,
    protocolVersions: [],
    signal,
  });
  return state.kind === 'live' || state.kind === 'incompatible'
    ? state.descriptor
    : null;
}

async function owned(signal: AbortSignal): Promise<boolean> {
  return (await getElectronDaemonHost()).owner.isSpawnedDaemon(signal);
}

async function serves(
  repair: CopilotServiceRepair,
  signal: AbortSignal,
): Promise<boolean> {
  if (getElectronDaemonHealth().isLatched()) return false;
  const { connect, launch } = await getElectronDaemonHost();
  const found = await probeCanopyDaemon({
    dataRootHash: launch.dataRootHash,
    ports: launch.ports,
    timeoutMs: SERVES_READ_MS,
    signal,
    connect: (endpoint, setup) =>
      connect({
        endpoint,
        ...setup,
        clientName: 'desktop',
        clientVersion: app.getVersion(),
        definitions: ELECTRON_DAEMON_DEFINITIONS,
      }),
    dispose: (late) => late.close(),
  });
  if (found.kind !== 'live') return false;
  const client = found.value;
  try {
    if (!client.manifest.has('operations', ADMIT)) return false;
    if (!vaultSelected()) return true;
    if (!client.manifest.has('operations', STATUS)) return false;
    return (
      repair !== 'restart-background-service' ||
      (client.serverProven === true && client.sealForProvenServer !== undefined)
    );
  } finally {
    await client.close().catch(() => undefined);
  }
}

function otherOwner(
  service: CanopyRuntimeDescriptor,
): 'none' | 'running' | 'unconfirmed' {
  const refusal = ownerRefusalFor(service);
  if (!refusal) return 'none';
  return refusal.pid !== null && isProcessRunning(refusal.pid)
    ? 'running'
    : 'unconfirmed';
}

async function refusedUntil(
  service: CanopyRuntimeDescriptor,
  until: number,
  signal: AbortSignal,
): Promise<{ readonly stillRunning: true }> {
  for (;;) {
    const refusal = ownerRefusalFor(service);
    if (refusal && refusal.at + OWNER_CLAIM_RETRY.delayMs > until)
      return { stillRunning: true };
    await sleep(CLAIM_POLL_MS, undefined, { signal });
  }
}

async function claim(
  service: CanopyRuntimeDescriptor,
  signal: AbortSignal,
  failed: (error: unknown) => void,
): Promise<'claimed' | 'another_app_owns' | 'claim_unavailable'> {
  const until = performance.now() + CLAIM_WAIT_MS;
  for (;;) {
    signal.throwIfAborted();
    const answered = new AbortController();
    const refusal = await Promise.race([
      getDaemonOwnerSession({ reprobe: true }).then(
        () => null,
        (error: unknown) => ({
          stillRunning:
            isOwnerStillRunning(error) || otherOwner(service) !== 'none',
          error,
        }),
      ),
      refusedUntil(service, until, AbortSignal.any([signal, answered.signal])),
    ]).finally(() => answered.abort());
    signal.throwIfAborted();
    if (otherOwner(service) === 'none' && (await owned(signal)))
      return 'claimed';
    if (refusal?.stillRunning === false) {
      failed(refusal.error);
      return 'claim_unavailable';
    }
    if (performance.now() + OWNER_CLAIM_RETRY.delayMs > until)
      return refusal ? 'another_app_owns' : 'claim_unavailable';
    await sleep(OWNER_CLAIM_RETRY.delayMs, undefined, { signal });
  }
}

async function claimedByAnotherApp(
  failed: (error: unknown) => void,
): Promise<boolean> {
  const asked = performance.now();
  await getDaemonOwnerSession({ reprobe: true }).catch(failed);
  return otherDaemonOwner(asked) !== undefined;
}

type StopRequest = Awaited<
  ReturnType<CopilotServiceRepairPorts<CanopyRuntimeDescriptor>['requestStop']>
>;

async function requestStop(
  service: CanopyRuntimeDescriptor,
  signal: AbortSignal,
  failed: (error: unknown) => void,
): Promise<StopRequest> {
  let request: StopRequest = 'not_sent';
  try {
    await withOwnSession(signal, async ({ client }) => {
      const current = await published(signal);
      if (
        current?.pid !== service.pid ||
        current.startIdentity !== service.startIdentity
      ) {
        request = 'gone';
        return;
      }
      if (!client.manifest.has('operations', STOP)) return;
      request = 'sent';
      await client.instruction(
        STOP,
        {},
        {
          signal: AbortSignal.any([signal, AbortSignal.timeout(STOP_CALL_MS)]),
        },
      );
    });
  } catch (error) {
    failed(error);
  }
  return request === 'not_sent' && (await claimedByAnotherApp(failed))
    ? 'another_app_owns'
    : request;
}

async function attach(signal: AbortSignal): Promise<void> {
  const health = getElectronDaemonHealth();
  health.setConsumerEnabled('provider_auth', true);
  let ran = false;
  let failure: { readonly error: unknown } | undefined;
  for (let tries = 0; tries < ATTACH_TRIES && !ran; tries += 1) {
    signal.throwIfAborted();
    await health.retry(async () => {
      ran = true;
      try {
        await retryPastEndedElectronDaemonLease(() =>
          withOwnSession(signal, () => Promise.resolve()),
        );
      } catch (error) {
        failure = { error };
        throw error;
      }
      return true;
    });
  }
  if (failure) throw failure.error;
}

function failureFacts(error: unknown): {
  readonly error?: string;
  readonly kind?: string;
  readonly code?: string;
} {
  if (!(error instanceof Error)) return {};
  const payload = payloadOf(error);
  const code = payload?.code ?? allowlistedErrorCode(getErrorCode(error));
  return {
    error: error.name,
    ...(payload?.kind !== undefined && { kind: payload.kind }),
    ...(code !== undefined && { code }),
  };
}

const PORTS: CopilotServiceRepairPorts<CanopyRuntimeDescriptor> = {
  allowed: () =>
    !isDaemonOwnerQuitting() &&
    areElectronDaemonStartsAllowed() &&
    getElectronDaemonHealth().getHold() === 'none',
  setupRunning: () => getCopilotConnectionDaemonRoute().setupRunning(),
  holdSetups: () => getCopilotConnectionDaemonRoute().holdSetups(),
  needsServiceOfThisApp: vaultSelected,
  async readiness(repair, failed): Promise<CopilotReadiness> {
    try {
      await getCopilotConnectionDaemonRoute().probe();
      if (!vaultSelected()) return 'ready';
      const port = getCopilotVaultDaemonPort();
      if (repair === 'restart-background-service') await port.admitSetup();
      else await port.status();
      return 'ready';
    } catch (error) {
      failed(error);
      if (!(error instanceof CopilotVaultUnavailableError))
        return 'unavailable';
      switch (error.repair) {
        case 'restart-background-service':
          return 'unproven';
        case 'take-over-background-service':
          return 'held_elsewhere';
        case undefined:
          return 'unavailable';
      }
    }
  },
  serves,
  published,
  owned,
  otherOwner,
  claim,
  claims: daemonOwnerClaims,
  requestStop,
  released: (service, signal, failed) =>
    waitForElectronDaemonRelease(service, RELEASE_WAIT_MS, signal).then(
      () => true,
      (error: unknown) => {
        failed(error);
        return false;
      },
    ),
  attach,
  report(repair, outcome, error): void {
    const facts = {
      repair,
      outcome,
      ...failureFacts(error),
    };
    if (outcome === 'done')
      logMainProcessInfo('[copilot] background service repaired', facts);
    else
      logMainProcessWarn('[copilot] background service repair failed', facts);
  },
  reportCheck(repair, error): void {
    logMainProcessWarn('[copilot] background service repair check failed', {
      repair,
      ...failureFacts(error),
    });
  },
};

let repairs: CopilotServiceRepairs | undefined;

export function getCopilotServiceRepairs(
  ended: AbortSignal,
): CopilotServiceRepairs {
  if (!repairs) {
    const quitting = new AbortController();
    onDaemonOwnerQuit(() => quitting.abort());
    repairs = createCopilotServiceRepairs(
      PORTS,
      AbortSignal.any([ended, quitting.signal, daemonOwnerLifetime()]),
    );
  }
  return repairs;
}
