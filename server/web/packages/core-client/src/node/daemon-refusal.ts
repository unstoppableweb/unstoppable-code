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

/**
 * Why a host refuses the daemon it found or started, carried in the error's
 * `details.refusal` so the protocol error schema stays unchanged. Additive:
 * later lanes append reasons, never rename one.
 */
export const CANOPY_DAEMON_REFUSALS = [
  /** A peer holds the W5 commit log's writer lock; waiting would not help. */
  'writer_held',
  /** A daemon without the needed operations outlived the wait. */
  'peer_held',
  /** The daemon serves the needed operations at other versions. */
  'version_skew',
  /** The daemon this launch spawned exited before it was ready. */
  'exited_before_ready',
  /** The owned daemon or the host's pre-spawn check refused connection files that need offline repair. */
  'endpoint_repair_required',
  /**
   * The daemon this launch spawned refused its data folder's service history,
   * as after a copy or move from another install; a restart refuses again.
   */
  'data_folder_mismatch',
] as const;

export type CanopyDaemonRefusal = (typeof CANOPY_DAEMON_REFUSALS)[number];

const isRefusal = (value: unknown): value is CanopyDaemonRefusal =>
  CANOPY_DAEMON_REFUSALS.some((refusal) => refusal === value);

/** Closed facts a launch or connect failure may carry; never copied from messages or paths. */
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
/**
 * Windows launch errors CreateProcessW returns for the daemon's image: not
 * found (2, 3), access denied (5), not an executable (193), Defender (225,
 * 226), an invalid image hash (577), AppLocker or Software Restriction
 * Policies (1260) and App Control for Business (4551). Additive.
 */
export const CANOPY_LAUNCH_WIN32_ERRORS = [
  2, 3, 5, 193, 225, 226, 577, 1260, 4551,
] as const;
export type CanopyLaunchWin32Error =
  (typeof CANOPY_LAUNCH_WIN32_ERRORS)[number];
const LAUNCH_NATIVE_STAGES = ['load_failed', 'native_unknown'] as const;
/** Why a startup claim was ambiguous, carried beside `details.claim`. */
const CLAIM_CAUSES = ['stale_guard', 'guard_io', 'record_io'] as const;
export type CanopyClaimCause = (typeof CLAIM_CAUSES)[number];
/** What held the startup guard when a `stale_guard` wait ran out (CAN-8679). */
const GUARD_HOLDERS = ['live', 'unknown', 'legacy', 'unreadable'] as const;
export type CanopyGuardHolder = (typeof GUARD_HOLDERS)[number];
/**
 * Which discovery step failed. Closed and content-free; a wrapper sets its
 * own operation after spreading the inner details, so the outer step wins.
 */
const LAUNCH_OPERATIONS = [
  'read_descriptor',
  'inspect_process',
  'read_token',
  'prepare_runtime',
  'verify_private_file',
  /** Starting the daemon's process itself (CAN-10181). */
  'spawn',
  /** The host's own step before the spawn, such as stale-endpoint recovery (CAN-10181). */
  'pre_spawn',
] as const;
export type CanopyLaunchOperation = (typeof LAUNCH_OPERATIONS)[number];
/**
 * Which check of the host's stale-endpoint recovery refused before the spawn:
 * core-runtime's closed `CanopyEndpointRecoveryRefusal` (CAN-10181). Additive.
 */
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
/**
 * Why a path the host needs is not private: core-runtime's closed
 * `PlatformPermissionCause`, never the check's reason text, which can name a
 * path or SID. Additive.
 */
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
/** The causes that mean another account can reach the path. */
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
  /** win32: CreateProcessW's refusal of the daemon's image. */
  readonly win32Error?: CanopyLaunchWin32Error;
  readonly cause?: CanopyClaimCause;
  readonly guardHolder?: CanopyGuardHolder;
  readonly operation?: CanopyLaunchOperation;
  /** Set only by the pre-spawn stale-endpoint recovery. */
  readonly recovery?: (typeof RECOVERY_REFUSALS)[number];
  /** Set only by a private-path check; its own step then wins over a wrapper's. */
  readonly privacy?: CanopyPrivacyCause;
  /** The typed kind a port failure carried before discovery replaced it. */
  readonly portKind?: CanopyErrorKind;
  /** Set only with `data_folder_mismatch`: why the daemon refused the folder. */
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

/**
 * Reads only the allowlisted launch facts from a details-like object, a typed
 * client error's details, or a raw error's `code`. Everything else (messages,
 * paths, native diagnostics) is dropped.
 */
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

/**
 * The step a wrapper reports: its own, except that a private-path refusal
 * keeps the check that refused. Every port read prepares the runtime first,
 * so the wrapper's step would hide which folder or file is not private.
 */
export const canopyLaunchStep = (
  inner: CanopyLaunchDetails,
  operation: CanopyLaunchOperation,
): CanopyLaunchOperation =>
  inner.privacy !== undefined && inner.operation !== undefined
    ? inner.operation
    : operation;

/** Whether a failure says another account can reach a path the host needs. */
export function canopyPathSharedWithAnotherAccount(error: unknown): boolean {
  const { privacy } = canopyLaunchDetails(error);
  return privacy !== undefined && SHARED_PRIVACY_CAUSES.has(privacy);
}

/**
 * Details for a wrapper that names its own step: the inner launch facts first,
 * then the wrapper's operation, so the outer step wins over an inner one
 * (except a private-path refusal's; see `canopyLaunchStep`).
 */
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

/** Fixed text only: the refusing check's own message never crosses. */
export const canopyEndpointRepairRequiredError = (): CanopyClientError =>
  canopyDaemonRefusalError(
    'endpoint_repair_required',
    'Core found connection files from an earlier run that it could not prove unused.',
    'unavailable',
  );

/** The typed refusal an error carries, or `null`; reads any schema-valid payload. */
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
