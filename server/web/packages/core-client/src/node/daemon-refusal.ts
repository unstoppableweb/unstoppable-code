import {
  CANOPY_ERROR_KINDS,
  type CanopyErrorKind,
} from '@canopy/protocol/canopy-core';
import {
  CANOPY_DATA_FOLDER_EVIDENCE,
  type CanopyDataFolderEvidence,
} from '@canopy/core-transport';
import { CanopyClientError, toCanopyClientError } from '../errors';
import { canopyConnectError } from './endpoint';

export const CANOPY_DAEMON_REFUSALS = [
  'writer_held',
  'peer_held',
  'version_skew',
  'exited_before_ready',
  'endpoint_repair_required',
  'data_folder_mismatch',
] as const;

export type CanopyDaemonRefusal = (typeof CANOPY_DAEMON_REFUSALS)[number];

const isRefusal = (value: unknown): value is CanopyDaemonRefusal =>
  CANOPY_DAEMON_REFUSALS.some((refusal) => refusal === value);

const LAUNCH_ERRNOS = [
  'ENOENT',
  'ENOTDIR',
  'EACCES',
  'EPERM',
  'ENOEXEC',
  'ELOOP',
  'ENAMETOOLONG',
  'EMFILE',
  'ENFILE',
  'ENOMEM',
  'EAGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'EIO',
  'ENOSPC',
  'EROFS',
  'EBUSY',
  'EEXIST',
  'ETIMEDOUT',
  'EINVAL',
] as const;
const LAUNCH_SIGNALS = [
  'SIGABRT',
  'SIGALRM',
  'SIGBUS',
  'SIGFPE',
  'SIGHUP',
  'SIGILL',
  'SIGINT',
  'SIGKILL',
  'SIGPIPE',
  'SIGQUIT',
  'SIGSEGV',
  'SIGSYS',
  'SIGTERM',
  'SIGTRAP',
  'SIGXCPU',
  'SIGXFSZ',
] as const;
export const CANOPY_LAUNCH_WIN32_ERRORS = [
  2, 3, 5, 193, 225, 226, 577, 1260, 4551,
] as const;
export type CanopyLaunchWin32Error =
  (typeof CANOPY_LAUNCH_WIN32_ERRORS)[number];
const LAUNCH_NATIVE_STAGES = ['load_failed', 'native_unknown'] as const;
const CLAIM_CAUSES = ['stale_guard', 'guard_io', 'record_io'] as const;
export type CanopyClaimCause = (typeof CLAIM_CAUSES)[number];
const GUARD_HOLDERS = [
  'live',
  'unknown',
  'legacy',
  'unreadable',
  'unchecked',
] as const;
export type CanopyGuardHolder = (typeof GUARD_HOLDERS)[number];
const LAUNCH_OPERATIONS = [
  'read_descriptor',
  'inspect_process',
  'read_token',
  'prepare_runtime',
  'verify_private_file',
  'spawn',
  'pre_spawn',
] as const;
export type CanopyLaunchOperation = (typeof LAUNCH_OPERATIONS)[number];
const RECOVERY_REFUSALS = [
  'data_root_not_canonical',
  'foreign_runtime_directory',
  'foreign_claim',
  'runtime_not_private',
  'endpoint_live',
  'endpoint_ambiguous',
  'endpoint_unverified',
  'endpoint_changed',
] as const;
const PRIVACY_CAUSES = [
  'foreign_trustee',
  'foreign_owner',
  'elevated_default_owner',
  'null_dacl',
  'broad_mode',
  'extended_acl',
  'reparse_point',
  'symlink',
  'wrong_kind',
  'hard_link',
  'path_changed',
  'unverifiable',
] as const;
export type CanopyPrivacyCause = (typeof PRIVACY_CAUSES)[number];
const SHARED_PRIVACY_CAUSES: ReadonlySet<CanopyPrivacyCause> = new Set([
  'foreign_trustee',
  'foreign_owner',
  'null_dacl',
  'broad_mode',
]);

export type CanopyLaunchDetails = {
  readonly errno?: (typeof LAUNCH_ERRNOS)[number];
  readonly exitCode?: number;
  readonly signal?: (typeof LAUNCH_SIGNALS)[number];
  readonly nativeStage?: (typeof LAUNCH_NATIVE_STAGES)[number];
  readonly win32Error?: CanopyLaunchWin32Error;
  readonly cause?: CanopyClaimCause;
  readonly guardHolder?: CanopyGuardHolder;
  readonly operation?: CanopyLaunchOperation;
  readonly recovery?: (typeof RECOVERY_REFUSALS)[number];
  readonly privacy?: CanopyPrivacyCause;
  readonly portKind?: CanopyErrorKind;
  readonly dataFolderEvidence?: CanopyDataFolderEvidence;
};

const own = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null
    ? Object.getOwnPropertyDescriptor(value, key)?.value
    : undefined;

const allowed = <T extends string>(
  list: readonly T[],
  value: unknown,
): T | undefined => list.find((item) => item === value);

export function canopyLaunchDetails(value: unknown): CanopyLaunchDetails {
  const source = own(own(value, 'payload'), 'details') ?? value;
  const errno =
    allowed(LAUNCH_ERRNOS, own(source, 'errno')) ??
    allowed(LAUNCH_ERRNOS, own(value, 'code'));
  const exitCode = own(source, 'exitCode');
  const signal = allowed(LAUNCH_SIGNALS, own(source, 'signal'));
  const nativeStage = allowed(LAUNCH_NATIVE_STAGES, own(source, 'nativeStage'));
  const win32Error = CANOPY_LAUNCH_WIN32_ERRORS.find(
    (code) => code === own(source, 'win32Error'),
  );
  const cause = allowed(CLAIM_CAUSES, own(source, 'cause'));
  const guardHolder = allowed(GUARD_HOLDERS, own(source, 'guardHolder'));
  const operation = allowed(LAUNCH_OPERATIONS, own(source, 'operation'));
  const privacy = allowed(PRIVACY_CAUSES, own(source, 'privacy'));
  const recovery = allowed(RECOVERY_REFUSALS, own(source, 'recovery'));
  const portKind = allowed(CANOPY_ERROR_KINDS, own(source, 'portKind'));
  const dataFolderEvidence = allowed(
    CANOPY_DATA_FOLDER_EVIDENCE,
    own(source, 'dataFolderEvidence'),
  );
  return {
    ...(errno ? { errno } : {}),
    ...(typeof exitCode === 'number' &&
    Number.isSafeInteger(exitCode) &&
    exitCode >= 0 &&
    exitCode <= 255
      ? { exitCode }
      : {}),
    ...(signal ? { signal } : {}),
    ...(nativeStage ? { nativeStage } : {}),
    ...(win32Error !== undefined ? { win32Error } : {}),
    ...(cause ? { cause } : {}),
    ...(guardHolder ? { guardHolder } : {}),
    ...(operation ? { operation } : {}),
    ...(privacy ? { privacy } : {}),
    ...(recovery ? { recovery } : {}),
    ...(portKind ? { portKind } : {}),
    ...(dataFolderEvidence ? { dataFolderEvidence } : {}),
  };
}

export const canopyLaunchStep = (
  inner: CanopyLaunchDetails,
  operation: CanopyLaunchOperation,
): CanopyLaunchOperation =>
  inner.privacy !== undefined && inner.operation !== undefined
    ? inner.operation
    : operation;

export function canopyPathSharedWithAnotherAccount(error: unknown): boolean {
  const { privacy } = canopyLaunchDetails(error);
  return privacy !== undefined && SHARED_PRIVACY_CAUSES.has(privacy);
}

export const canopyLaunchStepDetails =
  (operation: CanopyLaunchOperation) =>
  (error: unknown): CanopyLaunchDetails => {
    const inner = canopyLaunchDetails(error);
    return { ...inner, operation: canopyLaunchStep(inner, operation) };
  };

export function canopyDaemonRefusalError(
  refusal: CanopyDaemonRefusal,
  message: string,
  kind: CanopyErrorKind = 'failed_precondition',
  extra: CanopyLaunchDetails = {},
): CanopyClientError {
  const { payload } = canopyConnectError(kind, message);
  return new CanopyClientError({ ...payload, details: { ...extra, refusal } });
}

export const canopyEndpointRepairRequiredError = (): CanopyClientError =>
  canopyDaemonRefusalError(
    'endpoint_repair_required',
    'Core found connection files from an earlier run that it could not prove unused.',
    'unavailable',
  );

export function canopyDaemonRefusal(
  error: unknown,
): CanopyDaemonRefusal | null {
  const { details } = toCanopyClientError(error).payload;
  if (typeof details !== 'object' || details === null || Array.isArray(details))
    return null;
  const refusal: unknown = Object.getOwnPropertyDescriptor(
    details,
    'refusal',
  )?.value;
  return isRefusal(refusal) ? refusal : null;
}
