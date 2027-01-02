import { z } from 'zod';
import { CANOPY_ERROR_KINDS } from '../../canopy-core/errors';
import type { W5RecoveryStatus } from './w5-recovery';

export const BACKGROUND_SERVICE_UNREACHABLE_REASONS = [
  'start_failed',
  'endpoint_repair_required',
  'connect_timeout',
  'host_unavailable',
  'connection_lost',
  'reconnect_failed',
  'data_folder_shared',
  'security_policy_blocked',
  'data_folder_mismatch',
] as const;
export type BackgroundServiceUnreachableReason =
  (typeof BACKGROUND_SERVICE_UNREACHABLE_REASONS)[number];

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
  'data_folder_shared',
  'security_policy_blocked',
  'data_folder_mismatch',
] as const;
export type BackgroundServiceHandoffFailure =
  (typeof BACKGROUND_SERVICE_HANDOFF_FAILURES)[number];

export const BACKGROUND_SERVICE_BACKUP_WARNINGS = [
  'source-unreadable',
  'missing-source',
  'schema-downgrade',
  'incomplete-backup',
  'corrupt-backup',
] as const;
export type BackgroundServiceBackupWarning =
  (typeof BACKGROUND_SERVICE_BACKUP_WARNINGS)[number];

export const BACKGROUND_SERVICE_OWNER_REFUSALS = [
  'another_app',
  'not_offered',
  'not_confirmed',
] as const;
export type BackgroundServiceOwnerRefusal =
  (typeof BACKGROUND_SERVICE_OWNER_REFUSALS)[number];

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
  'applocker',
  'app_control',
] as const;
export type BackgroundServiceSecurityTool =
  (typeof BACKGROUND_SERVICE_SECURITY_TOOLS)[number];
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

export const BACKGROUND_SERVICE_SECURITY_POLICY_HELP_PATH =
  '/support/troubleshooting/allow-the-app-on-a-managed-computer';

export const BACKGROUND_SERVICE_SECURITY_TOOLS_MAX = 3;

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
  stage: z.enum(BACKGROUND_SERVICE_HANDOFF_STAGES).optional(),
  errorKind: z.enum(CANOPY_ERROR_KINDS).optional(),
  refusal: z.enum(BACKGROUND_SERVICE_LAUNCH_REFUSALS).optional(),
  errno: z.enum(BACKGROUND_SERVICE_LAUNCH_ERRNOS).optional(),
  exitCode: z.number().int().min(0).max(255).optional(),
  signal: z.enum(BACKGROUND_SERVICE_LAUNCH_SIGNALS).optional(),
  nativeStage: z.enum(BACKGROUND_SERVICE_LAUNCH_NATIVE_STAGES).optional(),
  win32Error: z
    .union(
      BACKGROUND_SERVICE_LAUNCH_WIN32_ERRORS.map((code) => z.literal(code)),
    )
    .optional(),
  operation: z.enum(BACKGROUND_SERVICE_LAUNCH_OPERATIONS).optional(),
  privacy: z.enum(BACKGROUND_SERVICE_LAUNCH_PRIVACY_CAUSES).optional(),
  portKind: z.enum(CANOPY_ERROR_KINDS).optional(),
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

const START_REASON_EXITS = [
  { reason: 'bad_arguments', exitCode: 64 },
  { reason: 'endpoint_repair_required', exitCode: 69 },
  { reason: 'data_folder_scope_mismatch', exitCode: 71 },
  { reason: 'data_folder_invalid_evidence', exitCode: 72 },
  { reason: 'app_setup_required', exitCode: 73 },
  { reason: 'records_backup_failed', exitCode: 74 },
  { reason: 'commit_log_timeout', exitCode: 75 },
  { reason: 'build_storage_refused', exitCode: 76 },
  { reason: 'local_identity_error', exitCode: 77 },
  { reason: 'recovery_platform_unsupported', exitCode: 80 },
  { reason: 'recovery_invalid_request', exitCode: 81 },
  { reason: 'recovery_runtime_unavailable', exitCode: 82 },
  { reason: 'recovery_identity_unprovable', exitCode: 83 },
  { reason: 'recovery_claim_held', exitCode: 84 },
  { reason: 'recovery_claim_ambiguous', exitCode: 85 },
  { reason: 'recovery_endpoint_unavailable', exitCode: 86 },
  { reason: 'recovery_claim_lost', exitCode: 87 },
  { reason: 'recovery_release_uncertain', exitCode: 88 },
  { reason: 'recovery_writer_exit_unconfirmed', exitCode: 89 },
] as const;
export type BackgroundServiceStartReason =
  | (typeof START_REASON_EXITS)[number]['reason']
  | 'unknown';

export const BACKGROUND_SERVICE_START_REASONS: readonly BackgroundServiceStartReason[] =
  [...START_REASON_EXITS.map(({ reason }) => reason), 'unknown'];

export function backgroundServiceStartReason(
  launch:
    | Pick<BackgroundServiceLaunchFacts, 'exitCode' | 'refusal'>
    | undefined,
): BackgroundServiceStartReason {
  if (launch?.refusal === 'endpoint_repair_required')
    return 'endpoint_repair_required';
  return (
    START_REASON_EXITS.find(({ exitCode }) => exitCode === launch?.exitCode)
      ?.reason ?? 'unknown'
  );
}

const BACKGROUND_SERVICE_STATUS_SHAPE = {
  state: z.enum(['ok', 'reconnecting', 'unavailable']),
  reason: z.enum(BACKGROUND_SERVICE_UNREACHABLE_REASONS).optional(),
  retry: z.enum(['idle', 'running', 'failed']),
  recovery: z.literal('restart_app').optional(),
  handoff: z.enum(BACKGROUND_SERVICE_HANDOFF_FAILURES).optional(),
  firstReason: z.enum(BACKGROUND_SERVICE_UNREACHABLE_REASONS).optional(),
  launch: BackgroundServiceLaunchFactsSchema.optional(),
  backupWarning: z.enum(BACKGROUND_SERVICE_BACKUP_WARNINGS).optional(),
  settingsHeld: z.literal(true).optional(),
  operationTrackingLost: z.literal(true).optional(),
  ownerRefusal: z.enum(BACKGROUND_SERVICE_OWNER_REFUSALS).optional(),
  ownLogin: z.literal(true).optional(),
  chatNoticeId: z.string().uuid().optional(),
  serviceChatsUnavailable: z.literal(true).optional(),
  securityTools: z
    .array(z.enum(BACKGROUND_SERVICE_SECURITY_TOOLS))
    .min(1)
    .max(BACKGROUND_SERVICE_SECURITY_TOOLS_MAX)
    .optional(),
  securityToolCertain: z.literal(true).optional(),
  securityPolicyLikely: z.literal(true).optional(),
  sequence: z.number().int().nonnegative(),
};

export const BackgroundServiceStatusSchema = z.strictObject(
  BACKGROUND_SERVICE_STATUS_SHAPE,
);
export type BackgroundServiceStatus = z.infer<
  typeof BackgroundServiceStatusSchema
>;

export const SharedBackgroundServiceStatusSchema =
  BackgroundServiceStatusSchema.omit({ ownerRefusal: true });
export type SharedBackgroundServiceStatus = z.infer<
  typeof SharedBackgroundServiceStatusSchema
>;

const RemoteBackgroundServiceStatusSchema = z
  .object({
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
  })
  .omit({ ownerRefusal: true });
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

export function projectRemoteBackgroundService(
  status: BackgroundServiceStatus,
): SharedBackgroundServiceStatus | undefined {
  const shared = { ...status };
  delete shared.ownerRefusal;
  return status.state === 'unavailable' ||
    status.backupWarning !== undefined ||
    status.settingsHeld === true ||
    status.operationTrackingLost === true ||
    status.ownLogin === true ||
    status.serviceChatsUnavailable === true
    ? shared
    : undefined;
}

export function remoteNoticeExplainsMissingRows(notices: {
  readonly w5Recovery?: W5RecoveryStatus;
  readonly backgroundService?: BackgroundServiceStatus;
}): boolean {
  return (
    notices.backgroundService?.state === 'unavailable' ||
    (notices.w5Recovery !== undefined && notices.w5Recovery.state !== 'hidden')
  );
}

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
