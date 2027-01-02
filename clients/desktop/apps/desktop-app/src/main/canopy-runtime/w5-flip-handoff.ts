import { toCanopyClientError } from '@canopy/core-client';
import {
  canopyLaunchDetails,
  canopyDaemonRefusal,
  canopyPathSharedWithAnotherAccount,
  type CanopyDaemonRefusal,
  type CanopyLaunchDetails,
} from '@canopy/core-client/node';
import type { CanopyErrorKind } from '@canopy/protocol/canopy-core';
import { getDaemonStartDiagnostics } from './electron-daemon-host';
import { noteSecurityPolicyBlock } from './security-policy-block';
import { w5FailureDiagnostics } from '@canopy/core-runtime/node/w5/error-diagnostics';
import { W5AuthorityUnreachableError } from '@canopy/core-runtime/node/w5/file-store';
import type {
  BackgroundServiceHandoffFailure,
  BackgroundServiceLaunchFacts,
} from '@canopy/desktop-shared/lib/background-service-status';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { installDesktopW5FileStore } from '../lib/w5-commit-log-file-store';
import { isW5DaemonFlipCompiled } from '../lib/w5-flip-gate';
import {
  createW5HandoffStore,
  W5DaemonHandoffError,
  type W5HandoffFailure,
  type W5HandoffStage,
} from '../lib/w5-handoff-store';
import {
  setW5PreEffectAttempts,
  W5_DAEMON_PRE_EFFECT_ATTEMPTS,
} from '../lib/w5-pre-effect-retry';
import {
  disposeElectronDaemonConnections,
  noteElectronW5Handoff,
} from './electron-daemon-access';
import type { W5FlipHandoffInput } from './w5-flip-handoff-sequence';
import type { W5BackupRefusal } from '@canopy/core-runtime/node/w5/backup';

export type W5FlipHandoffStatus =
  | { readonly state: 'pending' | 'ready' }
  | {
      readonly state: 'degraded';
      readonly reason: W5HandoffFailure;
      readonly detail?: string;
    };

function handoffFailureCode(
  reason: Exclude<W5HandoffFailure, 'cancelled'>,
): BackgroundServiceHandoffFailure {
  return reason;
}

function handoffLaunchFacts(
  launch: CanopyLaunchDetails & {
    readonly stage?: W5HandoffStage;
    readonly errorKind: CanopyErrorKind;
    readonly refusal?: CanopyDaemonRefusal;
  },
): BackgroundServiceLaunchFacts {
  const { stage, refusal, errno, exitCode, signal, nativeStage } = launch;
  const { operation, privacy, portKind, win32Error, dataFolderEvidence } =
    launch;
  return {
    ...(stage && { stage }),
    errorKind: launch.errorKind,
    ...(refusal && { refusal }),
    ...(errno && { errno }),
    ...(exitCode !== undefined && { exitCode }),
    ...(signal && { signal }),
    ...(nativeStage && { nativeStage }),
    ...(win32Error !== undefined && { win32Error }),
    ...(operation && operation !== 'pre_spawn' && { operation }),
    ...(privacy && { privacy }),
    ...(portKind && { portKind }),
    ...(dataFolderEvidence && { dataFolderEvidence }),
  };
}

let status: W5FlipHandoffStatus | undefined;
let settled: Promise<void> | undefined;
const owner = new AbortController();

export function getW5FlipHandoffStatus(): W5FlipHandoffStatus | undefined {
  return status;
}

const BACKUP_REFUSAL_CODES: Record<W5BackupRefusal, true> = {
  'incomplete-backup': true,
  'corrupt-backup': true,
  'source-changed': true,
  'source-unreadable': true,
  'missing-source': true,
  'newer-writes': true,
  'schema-downgrade': true,
  'exclusive-required': true,
};

const W5_HANDOFF_DETAIL_CODES: ReadonlySet<string> = new Set([
  ...Object.keys(BACKUP_REFUSAL_CODES),
  'completion-invalid',
  'host-unavailable',
  'marker-unwritable',
  'host-stopped',
  'handoff-not-started',
]);

function w5HandoffDegradedReason(failure: W5DaemonHandoffError): string {
  const { detail } = failure;
  const code =
    detail === undefined
      ? ''
      : `: ${W5_HANDOFF_DETAIL_CODES.has(detail) ? detail : 'other'}`;
  return `${failure.stage ?? 'unknown'}: ${failure.reason}${code}`;
}

function recordW5HandoffDegraded(failure: W5DaemonHandoffError): void {
  void import('../observability')
    .then(({ getObservabilityService }) =>
      getObservabilityService().recordAppDiagnostic({
        version: 1,
        timestamp: new Date().toISOString(),
        kind: 'w5_handoff_degraded',
        reason: w5HandoffDegradedReason(failure),
        ...w5FailureDiagnostics(failure),
      }),
    )
    .catch(() => undefined);
}

export function startW5FlipHandoff(input: W5FlipHandoffInput): Promise<void> {
  if (!isW5DaemonFlipCompiled()) return Promise.resolve();
  if (settled) return settled;
  status = { state: 'pending' };
  noteElectronW5Handoff('pending');
  const outcome = import('./w5-flip-handoff-sequence')
    .then(({ runW5FlipHandoff }) =>
      runW5FlipHandoff({ ...input, signal: owner.signal }),
    )
    .then(
      (store) => {
        status = { state: 'ready' };
        noteElectronW5Handoff('ready');
        void import('./w5-read-cache')
          .then((readCache) =>
            readCache.isDesktopW5ReadCacheSelected()
              ? readCache.getDesktopW5ReadCache().activate(store)
              : undefined,
          )
          .catch((error: unknown) =>
            logMainProcessWarn('W5 read cache did not start', { error }),
          );
        return store;
      },
      (error: unknown) => {
        const failure =
          error instanceof W5DaemonHandoffError
            ? error
            : new W5DaemonHandoffError('daemon_unavailable', undefined, error);
        status = {
          state: 'degraded',
          reason: failure.reason,
          ...(failure.detail !== undefined && { detail: failure.detail }),
        };
        const launchError =
          failure.underlying instanceof W5AuthorityUnreachableError
            ? (failure.underlying.cause ?? failure.underlying)
            : (failure.underlying ?? failure);
        if (failure.reason === 'cancelled') noteElectronW5Handoff('cancelled');
        else {
          const launch = {
            stage: failure.stage,
            errorKind: toCanopyClientError(launchError).payload.kind,
            refusal: canopyDaemonRefusal(launchError) ?? undefined,
            ...canopyLaunchDetails(launchError),
          };
          noteElectronW5Handoff(
            'degraded',
            canopyPathSharedWithAnotherAccount(launchError)
              ? 'data_folder_shared'
              : noteSecurityPolicyBlock(launchError)
                ? 'security_policy_blocked'
                : handoffFailureCode(failure.reason),
            handoffLaunchFacts(launch),
          );
          const facts = getDaemonStartDiagnostics()?.handoff(launch);
          logMainProcessWarn(
            'W5 startup handoff failed; workspace records are read-only',
            {
              reason: failure.reason,
              detail: failure.detail,
              ...w5FailureDiagnostics(failure),
              ...(failure.underlying instanceof W5AuthorityUnreachableError && {
                unreachable: failure.underlying.reason,
                unreachableCertainty: failure.underlying.certainty,
              }),
              ...launch,
              ...facts,
            },
          );
          recordW5HandoffDegraded(failure);
        }
        throw failure;
      },
    );
  installDesktopW5FileStore(createW5HandoffStore(outcome));
  setW5PreEffectAttempts(W5_DAEMON_PRE_EFFECT_ATTEMPTS);
  settled = outcome.then(
    () => undefined,
    () => undefined,
  );
  return settled;
}

export function cancelPendingW5FlipHandoff(): void {
  if (status?.state === 'pending') owner.abort();
}

export async function disposeW5FlipHandoff(): Promise<void> {
  if (!isW5DaemonFlipCompiled()) return;
  owner.abort();
  if (status?.state === 'ready')
    (await import('./w5-read-cache')).disposeDesktopW5ReadCache();
  await disposeElectronDaemonConnections();
}
