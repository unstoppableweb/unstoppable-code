import { setTimeout as sleep } from 'node:timers/promises';
import { app } from 'electron';
import { toCanopyClientError } from '@canopy/core-client';
import {
  canopyDaemonRefusal,
  canopyDaemonRefusalError,
  canopyLaunchDetails,
} from '@canopy/core-client/node';
import { CANOPY_DAEMON_EXIT_STARTUP_TIMED_OUT } from '@canopy/core-transport/node';
import { w5RootEvidenceScope } from '@canopy/core-runtime/node/w5/service-history';
import type { W5CommitLogFileStore } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import { W5AuthorityUnreachableError } from '@canopy/core-runtime/node/w5/file-store';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { createW5DaemonRecordStore } from '../lib/w5-daemon-record-store';
import {
  deferW5FlipBackup,
  noteW5DaemonServed,
  stopInProcessW5Host,
  w5FlipStepFailure,
} from '../lib/w5-flip-backup';
import {
  W5DaemonHandoffError,
  type W5HandoffStage,
} from '../lib/w5-handoff-store';
import {
  getElectronDaemonFilesContext,
  isElectronDaemonLaunchPending,
  probeElectronDaemonW5,
  type ElectronW5DaemonProbe,
} from './electron-daemon-access';
import {
  leaseElectronW5RecordPort,
  type ElectronW5RecordPortLease,
} from './electron-w5-record-port';
import {
  getDesktopW5ReadCache,
  isDesktopW5ReadCacheSelected,
} from './w5-read-cache';
import { settleRefusedW5Daemon } from './w5-refused-daemon';

const PROBE_TIMEOUT_MS = 30_000;
const W5_RELEASE_WAIT_MS = 45_000;
const STARTING_DAEMON_WAIT_MS = 180_000;
const STARTING_DAEMON_RETRY_MS = 1_000;
const HELD_RECHECK_WAIT_MS = 10_000;
const TIMED_OUT_START_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];

export interface W5FlipHandoffInput {
  readonly admission: { readonly kind: 'admitted' | 'unregistered' | 'failed' };
}

const outlived = (refusal: 'peer_held' | 'version_skew'): Error =>
  canopyDaemonRefusalError(
    refusal,
    refusal === 'version_skew'
      ? 'The running core serves another version of the workspace records.'
      : 'Another core is still running and cannot serve this app.',
  );

async function awaitServableDaemon(
  signal: AbortSignal,
): Promise<'attach' | 'spawn'> {
  const bound = performance.now() + W5_RELEASE_WAIT_MS;
  let last: Extract<ElectronW5DaemonProbe, { kind: 'wait' }> | undefined;
  let pastBound = false;
  const expire = async (): Promise<'attach' | 'spawn' | undefined> => {
    const at = last;
    if (at?.anotherBuild) {
      const settled = await settleRefusedW5Daemon(at, 0, signal);
      if (settled === 'admitted') return 'attach';
      if (settled === 'replaced' || pastBound) return 'spawn';
      pastBound = true;
      last = undefined;
      return undefined;
    }
    if (at?.afterWait === 'attach') return 'attach';
    throw outlived(at?.refusal ?? 'peer_held');
  };
  for (;;) {
    signal.throwIfAborted();
    const probeRemaining = pastBound
      ? PROBE_TIMEOUT_MS
      : Math.ceil(bound - performance.now());
    if (probeRemaining <= 0) {
      const decided = await expire();
      if (decided) return decided;
      continue;
    }
    let found: Awaited<ReturnType<typeof probeElectronDaemonW5>>;
    try {
      found = await probeElectronDaemonW5(
        Math.min(PROBE_TIMEOUT_MS, probeRemaining),
        signal,
      );
    } catch (error) {
      if (
        last &&
        performance.now() >= bound &&
        toCanopyClientError(error).payload.kind === 'deadline_exceeded'
      ) {
        const decided = await expire();
        if (decided) return decided;
        continue;
      }
      throw error;
    }
    if (found.kind === 'absent') return 'spawn';
    if (found.kind === 'accept') return 'attach';
    if (found.kind === 'refuse')
      throw canopyDaemonRefusalError(
        found.refusal,
        'Another app holds the workspace records.',
      );
    last = found;
    const remaining = Math.ceil(bound - performance.now());
    let settled: Awaited<ReturnType<typeof settleRefusedW5Daemon>> | 'bound';
    if (remaining <= 0) settled = 'bound';
    else
      try {
        settled = await settleRefusedW5Daemon(found, remaining, signal);
      } catch (error) {
        if (canopyDaemonRefusal(error) !== 'peer_held') throw error;
        settled = 'bound';
      }
    if (settled === 'admitted') return 'attach';
    if (settled === 'replaced') return 'spawn';
    if (settled === 'bound') {
      const decided = await expire();
      if (decided) return decided;
    }
  }
}

const exitedOnStartTimeout = (error: unknown): boolean =>
  canopyDaemonRefusal(error) === 'exited_before_ready' &&
  canopyLaunchDetails(error).exitCode === CANOPY_DAEMON_EXIT_STARTUP_TIMED_OUT;

async function attachOrStart(
  lease: ElectronW5RecordPortLease,
  signal: AbortSignal,
): Promise<void> {
  const bound = performance.now() + STARTING_DAEMON_WAIT_MS;
  let sawStarting = false;
  let triedHeld = false;
  let heldUntil: number | undefined;
  let startRetries = 0;
  const startAgain = async (refused: unknown): Promise<void> => {
    let refusal = refused;
    for (;;) {
      const delayMs = TIMED_OUT_START_RETRY_DELAYS_MS[startRetries];
      if (
        delayMs === undefined ||
        !exitedOnStartTimeout(refusal) ||
        performance.now() + delayMs >= bound
      )
        throw refusal;
      startRetries += 1;
      logMainProcessWarn('Background service start timed out; trying again', {
        retry: startRetries,
        delayMs,
      });
      await sleep(delayMs, undefined, { signal });
      try {
        await lease.reattach();
        return;
      } catch (error) {
        signal.throwIfAborted();
        if (canopyDaemonRefusal(error) === null) return;
        refusal = error;
      }
    }
  };
  for (;;) {
    let failure: unknown;
    try {
      await lease.transport.recovery();
      return;
    } catch (error) {
      failure = error;
    }
    if (signal.aborted) throw failure;
    if (canopyDaemonRefusal(failure) !== null) {
      await startAgain(failure);
      continue;
    }
    const held =
      failure instanceof W5AuthorityUnreachableError &&
      failure.reason === 'held';
    if (held && !triedHeld) {
      triedHeld = true;
      const reopened = await lease.reattach().then(
        () => undefined,
        (error: unknown) => error,
      );
      if (signal.aborted) throw failure;
      if (canopyDaemonRefusal(reopened) !== null) {
        await startAgain(reopened);
        continue;
      }
      if (reopened === undefined) {
        heldUntil = Math.min(bound, performance.now() + HELD_RECHECK_WAIT_MS);
        continue;
      }
      failure = reopened;
    }
    if (held && heldUntil !== undefined) {
      const remaining = Math.ceil(heldUntil - performance.now());
      if (remaining <= 0) throw failure;
      await sleep(Math.min(STARTING_DAEMON_RETRY_MS, remaining), undefined, {
        signal,
      });
      continue;
    }
    await sleep(STARTING_DAEMON_RETRY_MS, undefined, { signal });
    sawStarting ||= isElectronDaemonLaunchPending();
    if (!sawStarting || performance.now() >= bound) throw failure;
    const reattached = await lease.reattach().then(
      () => undefined,
      (error: unknown) => error,
    );
    if (canopyDaemonRefusal(reattached) !== null) await startAgain(reattached);
  }
}

function handoffFailureOf(
  error: unknown,
  signal: AbortSignal,
  stage: W5HandoffStage,
): W5DaemonHandoffError {
  if (signal.aborted)
    return new W5DaemonHandoffError('cancelled', undefined, undefined, stage);
  if (error instanceof W5DaemonHandoffError)
    return error.stage
      ? error
      : new W5DaemonHandoffError(
          error.reason,
          error.detail,
          error.underlying,
          stage,
        );
  const refusal = canopyDaemonRefusal(error);
  if (refusal)
    return new W5DaemonHandoffError(refusal, undefined, error, stage);
  const step = w5FlipStepFailure(error);
  if (step)
    return new W5DaemonHandoffError(step.failure, step.detail, error, stage);
  return new W5DaemonHandoffError(
    'daemon_unavailable',
    undefined,
    error,
    stage,
  );
}

export async function runW5FlipHandoff(
  input: W5FlipHandoffInput & { readonly signal: AbortSignal },
): Promise<W5CommitLogFileStore> {
  const lease = leaseElectronW5RecordPort();
  input.signal.addEventListener('abort', () => lease.close(), { once: true });
  let stage: W5HandoffStage = 'admission';
  try {
    if (input.admission.kind === 'failed')
      throw new W5DaemonHandoffError('host_admission_failed');
    stage = 'probe';
    const path = await awaitServableDaemon(input.signal);
    const buildVersion = app.getVersion();
    stage = 'backup';
    if (path === 'attach')
      await deferW5FlipBackup(buildVersion).catch(() => undefined);
    stage = 'files_context';
    const { canonicalDataRoot } = await getElectronDaemonFilesContext();
    stage = 'root_scope';
    const servedScope = await w5RootEvidenceScope(canonicalDataRoot);
    stage = 'attach_or_start';
    await attachOrStart(lease, input.signal);
    input.signal.throwIfAborted();
    stage = 'note_served';
    await noteW5DaemonServed(servedScope);
    stage = 'backup';
    await deferW5FlipBackup(buildVersion).catch(() => undefined);
    stage = 'stop_in_process';
    await stopInProcessW5Host();
    input.signal.throwIfAborted();
    return createW5DaemonRecordStore({
      transport: lease.transport,
      ...(isDesktopW5ReadCacheSelected() && {
        projection: getDesktopW5ReadCache(),
      }),
    });
  } catch (error) {
    lease.close();
    await stopInProcessW5Host().catch(() => undefined);
    throw handoffFailureOf(error, input.signal, stage);
  }
}
