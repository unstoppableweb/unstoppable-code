import { z } from 'zod';
import { CANOPY_ERROR_KINDS } from '../../canopy-core/errors';
import type { W5RecoveryStatus } from './w5-recovery';

/**
 * Health of a computer's connection to its local background service (the
 * core daemon), owned by Electron main (CAN-5541). Codes only: no message,
 * path or authority id ever crosses to a renderer or to Portal.
 */

/** Why the background service can't be reached. Additive. */
export const BACKGROUND_SERVICE_UNREACHABLE_REASONS = [
  'start_failed',
  // Only a typed offline-repair refusal, from the owned daemon or main's
  // pre-spawn endpoint check; never inferred from stderr.
  'endpoint_repair_required',
  'connect_timeout',
  'host_unavailable',
  'connection_lost',
  'reconnect_failed',
  // Another account can reach the data folder or a runtime file in it, so
  // no daemon starts until its access is removed (CAN-7917).
  'data_folder_shared',
  // The computer's security policy refused or killed the daemon at launch:
  // an exec denial, a kill before it was ready, or a Windows policy launch
  // error. Only IT can lift it.
  'security_policy_blocked',
  // The daemon refused the data folder's service history, as after a copy or
  // move from another install (CAN-10339). A restart refuses again.
  'data_folder_mismatch',
] as const;
export type BackgroundServiceUnreachableReason =
  (typeof BACKGROUND_SERVICE_UNREACHABLE_REASONS)[number];

/**
 * Why the W5 startup handoff settled degraded (CAN-7061): its typed failure
 * code, never its free-text detail. Additive, like the handoff's own codes.
 */
export const BACKGROUND_SERVICE_HANDOFF_FAILURES = [
  'writer_held',
  'peer_held',
  'version_skew',
  'exited_before_ready',
  'endpoint_repair_required',
  'daemon_unavailable',
  'backup_refused',
  'host_admission_failed',
  'in_process_host_running',
  // The handoff's daemon failed because the data folder is shared (CAN-7917).
  'data_folder_shared',
  // The handoff's daemon was refused or killed by a security policy.
  'security_policy_blocked',
  // The handoff's daemon refused the data folder (CAN-10339).
  'data_folder_mismatch',
] as const;
export type BackgroundServiceHandoffFailure =
  (typeof BACKGROUND_SERVICE_HANDOFF_FAILURES)[number];

/** Startup capture refusals; never host, root-change, claim or peer failures. */
export const BACKGROUND_SERVICE_BACKUP_WARNINGS = [
  'source-unreadable',
  'missing-source',
  'schema-downgrade',
  'incomplete-backup',
  'corrupt-backup',
] as const;
export type BackgroundServiceBackupWarning =
  (typeof BACKGROUND_SERVICE_BACKUP_WARNINGS)[number];

/**
 * Security software the computer found installed while a security policy
 * blocked the service: macOS system extensions and Santa's own verdict, or
 * the Windows policy a launch error names. Codes only; copy names them.
 * Additive.
 */
export const BACKGROUND_SERVICE_SECURITY_TOOLS = [
  'crowdstrike_falcon',
  'sentinelone',
  'jamf_protect',
  'santa',
  'carbon_black',
  'microsoft_defender',
  'sophos',
  'cortex_xdr',
  'elastic_defend',
  'cisco_secure_endpoint',
  'trend_micro',
  'eset',
  'bitdefender',
  'kaspersky',
  'malwarebytes',
  'huntress',
  'tanium',
  // AppLocker or Software Restriction Policies (Windows launch error 1260).
  'applocker',
  // App Control for Business, formerly WDAC (Windows launch error 4551).
  'app_control',
] as const;
export type BackgroundServiceSecurityTool =
  (typeof BACKGROUND_SERVICE_SECURITY_TOOLS)[number];
/** Each tool's product name, as its vendor writes it. */
const SECURITY_TOOL_NAMES: Record<BackgroundServiceSecurityTool, string> = {
  crowdstrike_falcon: 'CrowdStrike Falcon',
  sentinelone: 'SentinelOne',
  jamf_protect: 'Jamf Protect',
  santa: 'Santa',
  carbon_black: 'Carbon Black',
  microsoft_defender: 'Microsoft Defender',
  sophos: 'Sophos',
  cortex_xdr: 'Cortex XDR',
  elastic_defend: 'Elastic Defend',
  cisco_secure_endpoint: 'Cisco Secure Endpoint',
  trend_micro: 'Trend Micro',
  eset: 'ESET',
  bitdefender: 'Bitdefender',
  kaspersky: 'Kaspersky',
  malwarebytes: 'Malwarebytes',
  huntress: 'Huntress',
  tanium: 'Tanium',
  applocker: 'AppLocker',
  app_control: 'App Control for Business',
};

export function securityToolName(tool: BackgroundServiceSecurityTool): string {
  return SECURITY_TOOL_NAMES[tool];
}

/**
 * The support article that tells IT what to allow, on the brand's marketing
 * origin. Linked from the security policy notice and Copy details for IT.
 */
export const BACKGROUND_SERVICE_SECURITY_POLICY_HELP_PATH =
  '/support/troubleshooting/allow-the-app-on-a-managed-computer';

/** At most this many tools are named; more would not help IT. */
export const BACKGROUND_SERVICE_SECURITY_TOOLS_MAX = 3;

/*
 * The closed launch facts main logs for a degraded handoff (CAN-8317),
 * mirrored from core-client's `canopyLaunchDetails` allowlists and the W5
 * handoff stages, which this package can't import. Additive, never renamed:
 * main fails to compile when one of its values is missing here.
 */
export const BACKGROUND_SERVICE_HANDOFF_STAGES = [
  'admission',
  'probe',
  'files_context',
  'root_scope',
  'attach_or_start',
  'note_served',
  'backup',
  'stop_in_process',
] as const;
export const BACKGROUND_SERVICE_LAUNCH_REFUSALS = [
  'writer_held',
  'peer_held',
  'version_skew',
  'exited_before_ready',
  'endpoint_repair_required',
  'data_folder_mismatch',
] as const;
/** Why the daemon refused the data folder, mirrored from core-transport. */
export const BACKGROUND_SERVICE_LAUNCH_DATA_FOLDER_EVIDENCE = [
  'scope_mismatch',
  'invalid_evidence',
] as const;
export const BACKGROUND_SERVICE_LAUNCH_ERRNOS = [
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
export const BACKGROUND_SERVICE_LAUNCH_SIGNALS = [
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
/** CreateProcessW's refusals of the daemon's image, mirrored from core-client. */
export const BACKGROUND_SERVICE_LAUNCH_WIN32_ERRORS = [
  2, 3, 5, 193, 225, 226, 577, 1260, 4551,
] as const;
export const BACKGROUND_SERVICE_LAUNCH_NATIVE_STAGES = [
  'load_failed',
  'native_unknown',
] as const;
export const BACKGROUND_SERVICE_LAUNCH_OPERATIONS = [
  'read_descriptor',
  'inspect_process',
  'read_token',
  'prepare_runtime',
  'verify_private_file',
  'spawn',
] as const;
export const BACKGROUND_SERVICE_LAUNCH_PRIVACY_CAUSES = [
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

const BACKGROUND_SERVICE_LAUNCH_SHAPE = {
  /** The handoff step that failed. */
  stage: z.enum(BACKGROUND_SERVICE_HANDOFF_STAGES).optional(),
  /** The launch error's typed kind, such as `deadline_exceeded`. */
  errorKind: z.enum(CANOPY_ERROR_KINDS).optional(),
  refusal: z.enum(BACKGROUND_SERVICE_LAUNCH_REFUSALS).optional(),
  errno: z.enum(BACKGROUND_SERVICE_LAUNCH_ERRNOS).optional(),
  exitCode: z.number().int().min(0).max(255).optional(),
  signal: z.enum(BACKGROUND_SERVICE_LAUNCH_SIGNALS).optional(),
  nativeStage: z.enum(BACKGROUND_SERVICE_LAUNCH_NATIVE_STAGES).optional(),
  /** win32: CreateProcessW's refusal of the daemon's image. */
  win32Error: z
    .union(
      BACKGROUND_SERVICE_LAUNCH_WIN32_ERRORS.map((code) => z.literal(code)),
    )
    .optional(),
  /** The discovery step that failed. */
  operation: z.enum(BACKGROUND_SERVICE_LAUNCH_OPERATIONS).optional(),
  /** Why a path the host needs is not private. */
  privacy: z.enum(BACKGROUND_SERVICE_LAUNCH_PRIVACY_CAUSES).optional(),
  /** The typed kind a port failure carried before discovery replaced it. */
  portKind: z.enum(CANOPY_ERROR_KINDS).optional(),
  /** With refusal `data_folder_mismatch`: why the daemon refused the folder. */
  dataFolderEvidence: z
    .enum(BACKGROUND_SERVICE_LAUNCH_DATA_FOLDER_EVIDENCE)
    .optional(),
};
const BackgroundServiceLaunchFactsSchema = z.strictObject(
  BACKGROUND_SERVICE_LAUNCH_SHAPE,
);
export type BackgroundServiceLaunchFacts = z.infer<
  typeof BackgroundServiceLaunchFactsSchema
>;

const BACKGROUND_SERVICE_STATUS_SHAPE = {
  /**
   * `unavailable`: a start, attach or reconnect failed; shown.
   * `reconnecting`: a live connection dropped and the daemon is restarting;
   * hidden until that restart fails (CAN-5541).
   */
  state: z.enum(['ok', 'reconnecting', 'unavailable']),
  /** Present only while `state` is `unavailable`. */
  reason: z.enum(BACKGROUND_SERVICE_UNREACHABLE_REASONS).optional(),
  /** The latest Try again: `failed` until the service is reached again. */
  retry: z.enum(['idle', 'running', 'failed']),
  /**
   * A degraded startup handoff cannot be retried until the next launch.
   * Absent for `data_folder_mismatch`, which a restart can't fix.
   */
  recovery: z.literal('restart_app').optional(),
  /**
   * With `recovery`, or with `reason` `data_folder_mismatch` after a degraded
   * handoff: its failure code, for diagnostics.
   */
  handoff: z.enum(BACKGROUND_SERVICE_HANDOFF_FAILURES).optional(),
  /**
   * With `recovery`: the reachability reason shown before the restart hold
   * replaced it with its own (CAN-8317). `reason` alone reads `start_failed`
   * for a timeout or a host failure too.
   */
  firstReason: z.enum(BACKGROUND_SERVICE_UNREACHABLE_REASONS).optional(),
  /** With `handoff`: the degraded handoff's closed launch facts, for diagnostics. */
  launch: BackgroundServiceLaunchFactsSchema.optional(),
  /** Advisory only: does not change reachability, authority or save admission. */
  backupWarning: z.enum(BACKGROUND_SERVICE_BACKUP_WARNINGS).optional(),
  /**
   * Settings changes are kept until the service saves them (CAN-8237).
   * Advisory like `backupWarning`; with `state` `ok`, no action is needed.
   */
  settingsHeld: z.literal(true).optional(),
  operationTrackingLost: z.literal(true).optional(),
  /**
   * The service runs on its own and answers with that computer's own Claude
   * login, until it exits (CAN-10760). Advisory like `settingsHeld`.
   */
  ownLogin: z.literal(true).optional(),
  /** Random dismissal key, unrelated to the account or the machine. */
  chatNoticeId: z.string().uuid().optional(),
  /** Chats route to the service, but it cannot run Claude turns on this OS. */
  serviceChatsUnavailable: z.literal(true).optional(),
  /**
   * With `reason` `security_policy_blocked`: the security software found on
   * the computer, if any. Without `securityToolCertain`, it only appears to
   * be what blocked the service.
   */
  securityTools: z
    .array(z.enum(BACKGROUND_SERVICE_SECURITY_TOOLS))
    .min(1)
    .max(BACKGROUND_SERVICE_SECURITY_TOOLS_MAX)
    .optional(),
  /** The tool's own verdict, or the launch error, names what blocked it. */
  securityToolCertain: z.literal(true).optional(),
  /**
   * With `reason` `security_policy_blocked`: the only evidence is the
   * daemon being killed before it was ready, so a security policy is the
   * likely cause, not a certain one. Copy hedges while no tool is named.
   */
  securityPolicyLikely: z.literal(true).optional(),
  /** Increases with every change; a lower one is stale. */
  sequence: z.number().int().nonnegative(),
};

/** The preload contract between this computer's main and renderer. */
export const BackgroundServiceStatusSchema = z.strictObject(
  BACKGROUND_SERVICE_STATUS_SHAPE,
);
export type BackgroundServiceStatus = z.infer<
  typeof BackgroundServiceStatusSchema
>;

/**
 * Portal's reader: a newer computer may add fields, which are dropped, while
 * a malformed known field still drops the whole status. Reason, handoff and
 * backup warning codes are additive: an unknown string drops only its field.
 * An outage keeps its generic copy; an unknown advisory is not shown. Only a
 * literal `true` keeps `settingsHeld`. `firstReason` and `launch` are
 * diagnostics only, so they never hide the outage: any value other than a
 * known `firstReason` drops only that field, a non-object `launch` drops only
 * `launch`, each unknown or malformed fact drops only itself, and no known
 * fact leaves no `launch`.
 */
const RemoteBackgroundServiceStatusSchema = z.object({
  ...BACKGROUND_SERVICE_STATUS_SHAPE,
  reason: z.string().optional(),
  handoff: z.string().optional(),
  firstReason: z.unknown().optional(),
  launch: z.unknown().optional(),
  backupWarning: z.string().optional(),
  settingsHeld: z.unknown().optional(),
  operationTrackingLost: z.unknown().optional(),
  ownLogin: z.unknown().optional(),
  chatNoticeId: z.unknown().optional(),
  serviceChatsUnavailable: z.unknown().optional(),
  securityTools: z.unknown().optional(),
  securityToolCertain: z.unknown().optional(),
  securityPolicyLikely: z.unknown().optional(),
});
const RemoteLaunchFactsSchema = z.object({
  stage: BACKGROUND_SERVICE_LAUNCH_SHAPE.stage.catch(undefined),
  errorKind: BACKGROUND_SERVICE_LAUNCH_SHAPE.errorKind.catch(undefined),
  refusal: BACKGROUND_SERVICE_LAUNCH_SHAPE.refusal.catch(undefined),
  errno: BACKGROUND_SERVICE_LAUNCH_SHAPE.errno.catch(undefined),
  exitCode: BACKGROUND_SERVICE_LAUNCH_SHAPE.exitCode.catch(undefined),
  signal: BACKGROUND_SERVICE_LAUNCH_SHAPE.signal.catch(undefined),
  nativeStage: BACKGROUND_SERVICE_LAUNCH_SHAPE.nativeStage.catch(undefined),
  win32Error: BACKGROUND_SERVICE_LAUNCH_SHAPE.win32Error.catch(undefined),
  operation: BACKGROUND_SERVICE_LAUNCH_SHAPE.operation.catch(undefined),
  privacy: BACKGROUND_SERVICE_LAUNCH_SHAPE.privacy.catch(undefined),
  portKind: BACKGROUND_SERVICE_LAUNCH_SHAPE.portKind.catch(undefined),
  dataFolderEvidence:
    BACKGROUND_SERVICE_LAUNCH_SHAPE.dataFolderEvidence.catch(undefined),
});

function readRemoteLaunchFacts(
  value: unknown,
): BackgroundServiceLaunchFacts | undefined {
  const parsed = RemoteLaunchFactsSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const known = Object.entries(parsed.data).filter(
    ([, fact]) => fact !== undefined,
  );
  if (known.length === 0) return undefined;
  const facts = BackgroundServiceLaunchFactsSchema.safeParse(
    Object.fromEntries(known),
  );
  return facts.success ? facts.data : undefined;
}
const UnreachableReasonSchema = BACKGROUND_SERVICE_STATUS_SHAPE.reason;
const HandoffFailureSchema = BACKGROUND_SERVICE_STATUS_SHAPE.handoff;
const BackupWarningSchema = BACKGROUND_SERVICE_STATUS_SHAPE.backupWarning;
const SecurityToolSchema = z.enum(BACKGROUND_SERVICE_SECURITY_TOOLS);

/** Each unknown tool drops only itself; none known leaves no `securityTools`. */
function readRemoteSecurityTools(
  value: unknown,
): BackgroundServiceSecurityTool[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const known = value
    .flatMap((entry: unknown) => {
      const parsed = SecurityToolSchema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    })
    .slice(0, BACKGROUND_SERVICE_SECURITY_TOOLS_MAX);
  return known.length > 0 ? known : undefined;
}

export const INITIAL_BACKGROUND_SERVICE_STATUS: BackgroundServiceStatus =
  Object.freeze({ state: 'ok', retry: 'idle', sequence: 0 });

/**
 * Portal's copy of the paired computer's service notice (CAN-7061, CAN-7848,
 * CAN-8237): a shown failure, or any status carrying the startup backup
 * advisory or held settings changes, travels; anything else is absent, so the
 * notice clears. A `reconnecting` status with an advisory travels so the
 * notice stays mounted, and a dismissed advisory stays dismissed, across a
 * daemon restart, as on the computer itself.
 */
export function projectRemoteBackgroundService(
  status: BackgroundServiceStatus,
): BackgroundServiceStatus | undefined {
  return status.state === 'unavailable' ||
    status.backupWarning !== undefined ||
    status.settingsHeld === true ||
    status.operationTrackingLost === true ||
    status.ownLogin === true ||
    status.serviceChatsUnavailable === true
    ? status
    : undefined;
}

/**
 * Whether a computer's notices say why its rows are missing (CAN-7061): an
 * outage, or blocked changes. A `hidden` W5 recovery is its resting state,
 * which every overview carries. The startup backup advisory says the service
 * is reachable, so it never explains an empty computer, nor do held
 * settings changes.
 */
export function remoteNoticeExplainsMissingRows(notices: {
  readonly w5Recovery?: W5RecoveryStatus;
  readonly backgroundService?: BackgroundServiceStatus;
}): boolean {
  return (
    notices.backgroundService?.state === 'unavailable' ||
    (notices.w5Recovery !== undefined && notices.w5Recovery.state !== 'hidden')
  );
}

/** Reads a Portal payload's field; an unknown or malformed value shows nothing. */
export function readRemoteBackgroundService(
  value: unknown,
): BackgroundServiceStatus | undefined {
  const parsed = RemoteBackgroundServiceStatusSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const {
    reason,
    handoff,
    firstReason,
    launch,
    backupWarning,
    settingsHeld,
    operationTrackingLost,
    ownLogin,
    chatNoticeId,
    serviceChatsUnavailable,
    securityTools,
    securityToolCertain,
    securityPolicyLikely,
    ...status
  } = parsed.data;
  const noticeId = z.string().uuid().safeParse(chatNoticeId);
  const knownSecurityTools = readRemoteSecurityTools(securityTools);
  const knownLaunch = readRemoteLaunchFacts(launch);
  const knownReason = UnreachableReasonSchema.safeParse(reason);
  const knownHandoff = HandoffFailureSchema.safeParse(handoff);
  const knownFirstReason = UnreachableReasonSchema.safeParse(firstReason);
  const knownBackupWarning = BackupWarningSchema.safeParse(backupWarning);
  return projectRemoteBackgroundService({
    ...status,
    ...(knownReason.success &&
      knownReason.data !== undefined && { reason: knownReason.data }),
    ...(knownHandoff.success &&
      knownHandoff.data !== undefined && { handoff: knownHandoff.data }),
    ...(knownFirstReason.success &&
      knownFirstReason.data !== undefined && {
        firstReason: knownFirstReason.data,
      }),
    ...(knownLaunch !== undefined && { launch: knownLaunch }),
    ...(knownBackupWarning.success &&
      knownBackupWarning.data !== undefined && {
        backupWarning: knownBackupWarning.data,
      }),
    ...(settingsHeld === true && { settingsHeld }),
    ...(operationTrackingLost === true && { operationTrackingLost }),
    ...((ownLogin === true || serviceChatsUnavailable === true) &&
      noticeId.success && { chatNoticeId: noticeId.data }),
    ...(serviceChatsUnavailable === true
      ? { serviceChatsUnavailable }
      : ownLogin === true && { ownLogin }),
    ...(knownSecurityTools !== undefined && {
      securityTools: knownSecurityTools,
    }),
    ...(knownSecurityTools !== undefined &&
      securityToolCertain === true && { securityToolCertain }),
    ...(securityPolicyLikely === true && { securityPolicyLikely }),
  });
}
