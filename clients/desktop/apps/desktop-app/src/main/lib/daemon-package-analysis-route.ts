import { createHash } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_CATALOG_PACKAGE_ANALYSIS_GRANT,
  type CanopyCallerDescriptor,
  type CatalogPackageAnalysisAnalyzeSubjectParams,
  type CatalogPackageAnalysisAnalyzeSubjectResult,
  type CatalogPackageAnalysisBindCloudCopyParams,
  type CatalogPackageAnalysisBindCloudCopyResult,
  type CatalogPackageAnalysisCancelParams,
  type CatalogPackageAnalysisCancelResult,
  type CatalogPackageAnalysisCommitParams,
  type CatalogPackageAnalysisCommitResult,
  type CatalogPackageAnalysisInspectParams,
  type CatalogPackageAnalysisInspectResult,
  type CatalogPackageAnalysisPrepareCommitParams,
  type CatalogPackageAnalysisPrepareCommitResult,
  type CatalogPackageAnalysisReadBlobParams,
  type CatalogPackageAnalysisRegisterParams,
  type CatalogPackageAnalysisRegisterResult,
} from '@canopy/protocol/canopy-core';
import { CanopyCloudClientError } from '../canopy-cloud/client';
import { noteCloudWriteSent } from '../canopy-cloud/cloud-write-tracking';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { ShareStageError } from '../sharing/share-operation-result';
import { peekCanopyCloudAccountIdentity } from './canopy-cloud-account-store';
import { mapPackageAnalysisCommitDaemonError } from './daemon-package-analysis-error';

export { mapPackageAnalysisCommitDaemonError };
import {
  daemonNotOfferedError,
  daemonUnavailableError,
  selectDaemonMcpCurated,
} from './daemon-mcp-curated-route';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir, isSameDataRoot } from './paths';

/**
 * Electron main's daemon route for `core.catalog.packageAnalysis.*` (CAN-9911).
 *
 * macOS, Linux, and Windows route every package analysis registry call over
 * Electron main's proven peer. `core-daemon` is the sole owner of live analysis
 * records, expiry, cancellation, staleness verification, manifest selection,
 * and verified blob bytes. An unreachable daemon or data-root mismatch fails
 * closed with `unavailable` (zero in-process fallback or dual registry).
 */
export const DAEMON_PACKAGE_ANALYSIS_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export function selectDaemonPackageAnalysis(): boolean {
  return selectDaemonMcpCurated(DAEMON_PACKAGE_ANALYSIS_PLATFORMS);
}

const owner = new AbortController();

const OP_REGISTER = 'core.catalog.packageAnalysis.register' as const;
const OP_CANCEL = 'core.catalog.packageAnalysis.cancel' as const;
const OP_BIND_CLOUD_COPY =
  'core.catalog.packageAnalysis.bindCloudCopy' as const;
const OP_INSPECT = 'core.catalog.packageAnalysis.inspect' as const;
const OP_PREPARE_COMMIT = 'core.catalog.packageAnalysis.prepareCommit' as const;
const OP_READ_BLOB = 'core.catalog.packageAnalysis.readBlob' as const;
const OP_COMMIT = 'core.catalog.packageAnalysis.commit' as const;
const OP_ANALYZE_SUBJECT =
  'core.catalog.packageAnalysis.analyzeSubject' as const;

function noteUnavailable(operation: string, reason: string): void {
  logMainProcessWarn('Package analysis daemon operation unavailable', {
    operation,
    reason,
  });
}

async function acquireSession(
  operation: string,
): Promise<ElectronDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('pipelines', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    noteUnavailable(operation, 'data_root_mismatch');
    throw daemonUnavailableError('same_request');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:package-analysis',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_CATALOG_PACKAGE_ANALYSIS_GRANT],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  if (!session.manifest.has('operations', operation)) {
    throw daemonNotOfferedError();
  }
  return session;
}

async function runOnDaemon<T>(
  operation: string,
  call: (session: ElectronDaemonClient) => Promise<T>,
  dispatched: () => boolean = () => false,
): Promise<T> {
  if (!selectDaemonPackageAnalysis()) {
    throw daemonUnavailableError('same_request');
  }
  let session: ElectronDaemonClient;
  try {
    session = await acquireSession(operation);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      if (reason !== 'connection_lost') {
        getElectronDaemonHealth().observe({ kind: 'unreachable', reason });
      }
      noteUnavailable(operation, reason);
      throw daemonUnavailableError('same_request');
    }
    throw error;
  }
  try {
    return await call(session);
  } catch (error) {
    const wrapped =
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    const reason = daemonUnreachableReason(wrapped);
    if (reason !== null) {
      if (reason !== 'connection_lost') {
        getElectronDaemonHealth().observe({ kind: 'unreachable', reason });
      }
      noteUnavailable(operation, reason);
      // A request the daemon may already have run is never offered for replay.
      throw daemonUnavailableError(dispatched() ? 'never' : 'same_request');
    }
    if (
      wrapped instanceof CanopyClientError ||
      wrapped instanceof CanopyOperationError
    ) {
      if (
        wrapped.payload.kind === 'not_found' &&
        !wrapped.payload.code?.startsWith('core.catalog.packageAnalysis.')
      ) {
        noteUnavailable(operation, 'lease_lapsed');
        throw daemonUnavailableError(dispatched() ? 'never' : 'same_request');
      }
      throw new CanopyOperationError(wrapped.payload);
    }
    throw wrapped;
  }
}

export function registerPackageAnalysisInDaemon(
  params: CatalogPackageAnalysisRegisterParams,
): Promise<CatalogPackageAnalysisRegisterResult> {
  return runOnDaemon(OP_REGISTER, (session) =>
    session.instruction(OP_REGISTER, params),
  );
}

/**
 * A Collection or shared plugin reference analysis, run and registered by
 * `core-daemon` (CAN-9911). Fails closed like every other registry call:
 * main keeps no analyzer of its own for these subjects.
 */
export function analyzeSubjectPackageInDaemon(
  params: CatalogPackageAnalysisAnalyzeSubjectParams,
): Promise<CatalogPackageAnalysisAnalyzeSubjectResult> {
  // It saves dismissals: once handed to the transport it may have run, so a
  // lost reply is reported as not retryable (the operation is idempotency
  // `none`).
  let dispatched = false;
  return runOnDaemon(
    OP_ANALYZE_SUBJECT,
    (session) =>
      session.instruction(OP_ANALYZE_SUBJECT, params, {
        markDispatched: () => {
          dispatched = true;
        },
      }),
    () => dispatched,
  );
}

export function cancelPackageAnalysisInDaemon(
  params: CatalogPackageAnalysisCancelParams,
): Promise<CatalogPackageAnalysisCancelResult> {
  return runOnDaemon(OP_CANCEL, (session) =>
    session.instruction(OP_CANCEL, params),
  );
}

export function bindCloudCopyAnalysisInDaemon(
  params: CatalogPackageAnalysisBindCloudCopyParams,
): Promise<CatalogPackageAnalysisBindCloudCopyResult> {
  return runOnDaemon(OP_BIND_CLOUD_COPY, (session) =>
    session.instruction(OP_BIND_CLOUD_COPY, params),
  );
}

export function inspectPackageAnalysisInDaemon(
  params: CatalogPackageAnalysisInspectParams,
): Promise<CatalogPackageAnalysisInspectResult> {
  return runOnDaemon(OP_INSPECT, (session) =>
    session.query(OP_INSPECT, params),
  );
}

export function prepareCommitPackageAnalysisInDaemon(
  params: CatalogPackageAnalysisPrepareCommitParams,
): Promise<CatalogPackageAnalysisPrepareCommitResult> {
  return runOnDaemon(OP_PREPARE_COMMIT, (session) =>
    session.instruction(OP_PREPARE_COMMIT, params),
  );
}

export async function readPackageAnalysisBlobInDaemon(
  params: CatalogPackageAnalysisReadBlobParams,
): Promise<Uint8Array> {
  const result = await runOnDaemon(OP_READ_BLOB, (session) =>
    session.query(OP_READ_BLOB, params),
  );
  const bytes = new Uint8Array(Buffer.from(result.dataBase64, 'base64'));
  const actualSha256 = createHash('sha256').update(bytes).digest('hex');
  if (actualSha256 !== params.sha256) {
    throw new CanopyOperationError({
      kind: 'internal',
      code: 'core.catalog.packageAnalysis.blobHashMismatch',
      message: `Analyzed package blob ${params.sha256} failed digest verification.`,
      retry: { kind: 'never' },
    });
  }
  return bytes;
}

export async function commitPackageAnalysisInDaemon(
  params: Omit<CatalogPackageAnalysisCommitParams, '_meta'>,
): Promise<CatalogPackageAnalysisCommitResult> {
  if (!selectDaemonPackageAnalysis()) {
    throw daemonNotOfferedError();
  }
  const identity = peekCanopyCloudAccountIdentity();
  const expectedCloudAccountId =
    typeof identity === 'string' ? identity.trim() : '';
  if (!expectedCloudAccountId) {
    throw new ShareStageError(
      'prepare',
      new CanopyCloudClientError(
        'missing-api-key',
        identity === null
          ? 'Cloud account sign-in is required.'
          : 'Cloud account identity could not be verified. Sign in again to share this package.',
      ),
    );
  }
  let session: ElectronDaemonClient;
  try {
    session = await acquireSession(OP_COMMIT);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      if (reason !== 'connection_lost') {
        getElectronDaemonHealth().observe({ kind: 'unreachable', reason });
      }
      noteUnavailable(OP_COMMIT, reason);
      throw daemonUnavailableError('same_request');
    }
    throw error;
  }
  const requestParams: CatalogPackageAnalysisCommitParams = {
    analysisId: params.analysisId,
    ...(params.selectedOptionalResourceIds !== undefined
      ? { selectedOptionalResourceIds: [...params.selectedOptionalResourceIds] }
      : {}),
    ...(params.requiredCapability !== undefined
      ? { requiredCapability: params.requiredCapability }
      : {}),
    _meta: { expectedCloudAccountId },
  };
  // Set at transport handoff, after the client's own schema and abort checks:
  // only a dispatched request can have reached Cloud.
  let dispatched = false;
  try {
    const result = await session.instruction(OP_COMMIT, requestParams, {
      markDispatched: () => {
        dispatched = true;
      },
    });
    noteCloudWriteSent();
    return result;
  } catch (error) {
    const wrapped =
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    const reason = daemonUnreachableReason(wrapped);
    if (reason !== null && !dispatched) {
      // The connection failed before handoff: nothing was sent.
      if (reason !== 'connection_lost') {
        getElectronDaemonHealth().observe({ kind: 'unreachable', reason });
      }
      noteUnavailable(OP_COMMIT, reason);
      throw daemonUnavailableError('same_request');
    }
    if (reason !== null) {
      // Sent, then the connection dropped: an upload may have started; never replay.
      noteCloudWriteSent();
      if (reason !== 'connection_lost') {
        getElectronDaemonHealth().observe({ kind: 'unreachable', reason });
      }
      noteUnavailable(OP_COMMIT, reason);
      throw new CanopyOperationError({
        kind: 'unavailable',
        message:
          "The app's background service disconnected while uploading the package. Check whether it already landed before trying again.",
        details: { writeSent: true },
        retry: { kind: 'never' },
      });
    }
    if (
      wrapped instanceof CanopyClientError ||
      wrapped instanceof CanopyOperationError
    ) {
      if (
        wrapped.payload.kind === 'not_found' &&
        !wrapped.payload.code?.startsWith('core.catalog.packageAnalysis.')
      ) {
        noteUnavailable(OP_COMMIT, 'lease_lapsed');
        throw daemonUnavailableError('same_request');
      }
      throw mapPackageAnalysisCommitDaemonError(
        new CanopyOperationError(wrapped.payload),
      );
    }
    throw wrapped;
  }
}
