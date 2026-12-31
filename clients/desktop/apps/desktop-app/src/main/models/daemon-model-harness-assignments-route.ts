import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_MODEL_HARNESS_OVERRIDES_GRANT,
  type CanopyCallerDescriptor,
  type CoreModelHarness,
  type CoreModelHarnessAssignmentsReadyState,
  type CoreModelHarnessCatalogHostFactsPublishParams,
} from '@canopy/protocol/canopy-core';
import { ModelHarnessPolicyError } from '@canopy/desktop-shared/types';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDataDir, isSameDataRoot } from '../lib/paths';

/**
 * Electron main's model harness assignments on the daemon (CAN-9905, model
 * catalog CAN-5092). The daemon runs the assignment policy over the overrides
 * file it writes and the catalog main publishes; main follows its snapshots.
 * macOS, Linux and Windows route every operation over main's proven peer. An
 * unreachable or latched daemon throws
 * {@link ModelHarnessOverridesDaemonUnavailableError} with nothing written in
 * process, as does a read or publish whose connection drops; a change already
 * sent is unconfirmed and never replayed.
 */
export const DAEMON_MODEL_HARNESS_ASSIGNMENTS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const OP_SET = 'core.model.harnessAssignments.set' as const;
const OP_RESET = 'core.model.harnessAssignments.reset' as const;
const OP_PUBLISH = 'core.model.catalog.hostFacts.publish' as const;

/**
 * How long main waits for each operation, setup included (CAN-9909). A
 * daemon that keeps its lease but never answers must not hold startup or
 * main's change queue: a read past its deadline is unavailable (nothing was
 * written), a change past its deadline is unconfirmed, and the call is
 * dropped on the wire.
 */
const DEFAULT_DEADLINES = { readMs: 3_000, replaceMs: 15_000 } as const;
let deadlines: { readMs: number; replaceMs: number } = DEFAULT_DEADLINES;

export function setModelHarnessOverridesDeadlinesForTests(
  next: { readMs: number; replaceMs: number } | undefined,
): void {
  deadlines = next ?? DEFAULT_DEADLINES;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonModelHarnessAssignments(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_MODEL_HARNESS_ASSIGNMENTS_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

/** The daemon could not take the call; nothing was sent or written. */
export class ModelHarnessOverridesDaemonUnavailableError extends Error {
  /**
   * Retrying won't help until the daemon changes: it is latched, too old to
   * offer the operation, or serves another data folder (CAN-4706).
   */
  readonly persistent: boolean;

  constructor(operation: string, options: { persistent?: boolean } = {}) {
    super(
      operation === OP_PUBLISH
        ? "Couldn't load your model harness settings because the app's background service is unavailable. Try again in a moment."
        : "The app's background service is unavailable, so the model harness change was not saved. Try again in a moment.",
    );
    this.name = 'ModelHarnessOverridesDaemonUnavailableError';
    this.persistent = options.persistent === true;
  }
}

/** The daemon connection dropped after the call was sent. */
export class ModelHarnessOverridesUnconfirmedError extends Error {
  constructor() {
    super(
      "The app's background service stopped before it confirmed this change. Try again.",
    );
    this.name = 'ModelHarnessOverridesUnconfirmedError';
  }
}

function noteUnavailable(operation: string, reason: string): void {
  logMainProcessWarn('Model harness assignments operation unavailable', {
    operation,
    reason,
  });
}

const owner = new AbortController();

/** The setup stage: nothing has been sent when this resolves or throws. */
async function acquireSession(
  operation: string,
): Promise<ElectronDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('model_harness_overrides', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    noteUnavailable(operation, 'another data root spelling');
    throw new ModelHarnessOverridesDaemonUnavailableError(operation, {
      persistent: true,
    });
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:model-harness-overrides',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_MODEL_HARNESS_OVERRIDES_GRANT],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  if (!session.manifest.has('operations', operation)) {
    noteUnavailable(operation, 'operation not advertised');
    throw new ModelHarnessOverridesDaemonUnavailableError(operation, {
      persistent: true,
    });
  }
  return session;
}

/** A selected, reachable session, or the unavailable error. */
async function connect(operation: string): Promise<ElectronDaemonClient> {
  if (!selectDaemonModelHarnessAssignments()) {
    noteUnavailable(operation, 'not selected');
    throw new ModelHarnessOverridesDaemonUnavailableError(operation, {
      persistent: true,
    });
  }
  try {
    return await acquireSession(operation);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('model_harness_overrides', reason);
      noteUnavailable(operation, reason);
      throw new ModelHarnessOverridesDaemonUnavailableError(operation);
    }
    throw error;
  }
}

/** The policy's refusals keep the policy error main always threw. */
const POLICY_CODES: Readonly<
  Record<string, ConstructorParameters<typeof ModelHarnessPolicyError>[0]>
> = {
  'core.model.harnessAssignments.invalidModelId': 'INVALID_MODEL_ID',
  'core.model.harnessAssignments.unknownModel': 'UNKNOWN_MODEL',
  'core.model.harnessAssignments.notConfigurable': 'NOT_CONFIGURABLE',
  'core.model.harnessAssignments.invalidHarness': 'INVALID_HARNESS',
};

async function runOnDaemon<T>(
  operation: string,
  deadlineMs: number,
  call: (session: ElectronDaemonClient, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  // Enabled before the latch check, so a latched service shows its Try
  // again for this consumer too; main's retries read once it is lifted.
  getElectronDaemonHealth().setConsumerEnabled('model_harness_overrides', true);
  const expiry = new AbortController();
  let sent = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      noteUnavailable(operation, 'deadline');
      reject(
        sent && operation !== OP_PUBLISH
          ? new ModelHarnessOverridesUnconfirmedError()
          : new ModelHarnessOverridesDaemonUnavailableError(operation),
      );
      expiry.abort();
    }, deadlineMs);
  });
  const running = runOnDaemonUntil(operation, expiry.signal, (session) => {
    sent = true;
    return call(session, expiry.signal);
  });
  // The losing side settles later with nothing waiting on it.
  void running.catch(() => undefined);
  try {
    return await Promise.race([running, expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function runOnDaemonUntil<T>(
  operation: string,
  expiry: AbortSignal,
  call: (session: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  const session = await connect(operation);
  // Past the deadline: send nothing.
  if (expiry.aborted)
    throw new ModelHarnessOverridesDaemonUnavailableError(operation);
  try {
    return await call(session);
  } catch (error) {
    const wrapped =
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    const reason = daemonUnreachableReason(wrapped);
    if (reason !== null) {
      // A publish writes nothing: a connection lost mid-call is the daemon
      // being unavailable, and main reads again later.
      if (operation === OP_PUBLISH) {
        getElectronDaemonHealth().noteFallback(
          'model_harness_overrides',
          reason,
        );
        noteUnavailable(operation, reason);
        throw new ModelHarnessOverridesDaemonUnavailableError(operation);
      }
      throw new ModelHarnessOverridesUnconfirmedError();
    }
    if (
      wrapped instanceof CanopyClientError ||
      wrapped instanceof CanopyOperationError
    ) {
      const policy = POLICY_CODES[wrapped.payload.code ?? ''];
      if (policy)
        throw new ModelHarnessPolicyError(policy, wrapped.payload.message);
      throw new CanopyOperationError(wrapped.payload);
    }
    throw wrapped;
  }
}

/** Publishes main's live catalog; answers the snapshot over it. */
export function publishModelHarnessCatalogOnDaemon(
  params: CoreModelHarnessCatalogHostFactsPublishParams,
): Promise<CoreModelHarnessAssignmentsReadyState> {
  return runOnDaemon(OP_PUBLISH, deadlines.readMs, (session, signal) =>
    session.instruction(OP_PUBLISH, params, { signal }),
  );
}

/** One change: the daemon runs the policy and writes the overrides. */
export function changeModelHarnessAssignmentOnDaemon(input: {
  modelId: string;
  harness?: CoreModelHarness;
  reset: boolean;
}): Promise<CoreModelHarnessAssignmentsReadyState> {
  return runOnDaemon(
    input.reset ? OP_RESET : OP_SET,
    deadlines.replaceMs,
    (session, signal) =>
      input.reset || input.harness === undefined
        ? session.instruction(OP_RESET, { modelId: input.modelId }, { signal })
        : session.instruction(
            OP_SET,
            { modelId: input.modelId, harness: input.harness },
            { signal },
          ),
  );
}

/** The daemon restarted, or never had main's catalog: publish it again. */
export function isModelHarnessCatalogPending(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === 'core.model.harnessAssignments.catalogPending'
  );
}
