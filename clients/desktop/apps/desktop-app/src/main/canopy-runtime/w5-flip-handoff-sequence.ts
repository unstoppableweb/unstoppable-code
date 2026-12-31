import { setTimeout as sleep } from 'node:timers/promises';
import { app } from 'electron';
import { toCanopyClientError } from '@canopy/core-client';
import {
  canopyDaemonRefusal,
  canopyDaemonRefusalError,
} from '@canopy/core-client/node';
import { w5RootEvidenceScope } from '@canopy/core-runtime/node/w5/service-history';
import type { W5CommitLogFileStore } from '@canopy/core-runtime/node/w5/commit-log-file-store';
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
  isElectronDaemonStarting,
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

/*
 * TRANSITIONAL (CAN-5543, GB12): the flip launch's handoff sequence, loaded
 * only by a flip build. Remove at W15.
 */

const PROBE_TIMEOUT_MS = 30_000;
/** A refused daemon's 30 s idle grace, up to 5 s to stop, and slack. */
const W5_RELEASE_WAIT_MS = 45_000;
/**
 * CAN-9855: how long the handoff keeps attaching to a daemon it spawned that
 * is still starting, as after an unclean shutdown's one-time recovery.
 */
const STARTING_DAEMON_WAIT_MS = 180_000;
const STARTING_DAEMON_RETRY_MS = 1_000;

export interface W5FlipHandoffInput {
  /** Main's W11 startup admission; `refused` already stopped the app. */
  readonly admission: { readonly kind: 'admitted' | 'unregistered' | 'failed' };
}

const outlived = (refusal: 'peer_held' | 'version_skew'): Error =>
  canopyDaemonRefusalError(
    refusal,
    refusal === 'version_skew'
      ? 'The running core serves another version of the workspace records.'
      : 'Another core is still running and cannot serve this app.',
  );

/** Probes, waiting out refused daemons, until one serves W5 or none is live. */
async function awaitServableDaemon(
  signal: AbortSignal,
): Promise<'attach' | 'spawn'> {
  const bound = performance.now() + W5_RELEASE_WAIT_MS;
  // The last waited-out daemon, which decides what the bound does.
  let last: Extract<ElectronW5DaemonProbe, { kind: 'wait' }> | undefined;
  // Set once another build left just before its stop at the bound: one more
  // probe, past the bound, finds what replaced it.
  let pastBound = false;
  // The one bound decision, however the bound ran out; `undefined` asks for
  // that one more probe. Another build (CAN-8121), with or without the
  // preference document, gets only the bound branch: an older release's is
  // stopped and replaced (CAN-8314), anything else admitted so the attach is
  // not refused. A stop never asks for a probe, so the bound stops at most
  // one daemon.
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
      // A final shortened probe can exhaust the refused daemon's wait budget.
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
    // A skewed daemon, or another build's (CAN-8121), is waited out too:
    // after an update, the previous build's daemon idles out like any other;
    // an RC or prod peer does not. One serving W5 without the preference
    // document is attached after it.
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

/**
 * Attaches or starts, then checks the daemon's W5 capability and leases. A
 * daemon this launch spawned that was still starting when the setup timed out
 * keeps running; each new setup adopts it, until it serves or the bound. A
 * setup started just before the bound may finish up to two launch budgets,
 * plus a pre-spawn step, past it.
 */
async function attachOrStart(
  lease: ElectronW5RecordPortLease,
  signal: AbortSignal,
): Promise<void> {
  const bound = performance.now() + STARTING_DAEMON_WAIT_MS;
  // Once a kept child was seen, another session may commit it meanwhile;
  // keep re-attaching until the bound, and the re-attach finds it serving.
  let sawStarting = false;
  for (;;) {
    let failure: unknown;
    try {
      await lease.transport.recovery();
      return;
    } catch (error) {
      failure = error;
    }
    // A typed refusal (another build, a writer held elsewhere) is final.
    if (signal.aborted || canopyDaemonRefusal(failure) !== null) throw failure;
    // The launcher keeps a timed-out child in its own cleanup, which can
    // settle after this rejection: wait before asking whether one is kept.
    await sleep(STARTING_DAEMON_RETRY_MS, undefined, { signal });
    sawStarting ||= isElectronDaemonStarting();
    if (!sawStarting || performance.now() >= bound) throw failure;
    // The timeout latched the service; a new setup lifts it once it reaches.
    // Other failures reach health and the setup failure report themselves.
    const reattached = await lease.reattach().then(
      () => undefined,
      (error: unknown) => error,
    );
    if (canopyDaemonRefusal(reattached) !== null) throw reattached;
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

/**
 * Resolves the daemon-backed store once a daemon serving W5 holds the log,
 * or rejects typed. Any failure leaves the in-process host stopped.
 */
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
    // A daemon already holds the log, so the backup must wait (Q1(a)). Only
    // the later capture's label depends on this record, so it never fails
    // the handoff.
    stage = 'backup';
    if (path === 'attach')
      await deferW5FlipBackup(buildVersion).catch(() => undefined);
    stage = 'files_context';
    const { canonicalDataRoot } = await getElectronDaemonFilesContext();
    stage = 'root_scope';
    const servedScope = await w5RootEvidenceScope(canonicalDataRoot);
    stage = 'attach_or_start';
    await attachOrStart(lease, input.signal);
    // A lease-free probe alone must not authorize stopped-host crash respawns.
    input.signal.throwIfAborted();
    stage = 'note_served';
    await noteW5DaemonServed(servedScope);
    stage = 'backup';
    await deferW5FlipBackup(buildVersion).catch(() => undefined);
    // Fences in-process use where the launch attached instead of spawning.
    stage = 'stop_in_process';
    await stopInProcessW5Host();
    input.signal.throwIfAborted();
    return createW5DaemonRecordStore({
      transport: lease.transport,
      // Fed from the first decision; activated once the handoff is ready.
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
