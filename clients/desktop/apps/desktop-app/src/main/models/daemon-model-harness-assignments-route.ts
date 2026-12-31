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

export const DAEMON_MODEL_HARNESS_ASSIGNMENTS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

const OP_SET = 'core.model.harnessAssignments.set' as const;
const OP_RESET = 'core.model.harnessAssignments.reset' as const;
const OP_PUBLISH = 'core.model.catalog.hostFacts.publish' as const;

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

export class ModelHarnessOverridesDaemonUnavailableError extends Error {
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

export function publishModelHarnessCatalogOnDaemon(
  params: CoreModelHarnessCatalogHostFactsPublishParams,
): Promise<CoreModelHarnessAssignmentsReadyState> {
  return runOnDaemon(OP_PUBLISH, deadlines.readMs, (session, signal) =>
    session.instruction(OP_PUBLISH, params, { signal }),
  );
}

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

export function isModelHarnessCatalogPending(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === 'core.model.harnessAssignments.catalogPending'
  );
}
