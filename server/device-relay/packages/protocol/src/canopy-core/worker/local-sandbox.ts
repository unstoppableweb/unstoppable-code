import type {
  LocalSandboxOwnerKind,
  LocalSandboxReadiness,
} from '../core/localSandbox/schemas';

export type LocalSandboxPlatform = 'linux' | 'macos';
export type JobClass =
  | 'agent'
  | 'agent-readonly'
  | 'setup'
  | 'git'
  | 'git-remote'
  | 'cowork'
  | 'gui'
  | 'terminal';

type HostPath = string;

export interface CredentialRouteRef {
  routeId: string;
}

export interface LaunchCredential {
  fd: number;
  route: string;
  secret: Uint8Array;
}

const FIRST_CREDENTIAL_FD = 10;
const MAX_LAUNCH_CREDENTIALS = 32;
const MAX_CREDENTIAL_BYTES = 4096;

export function parseLaunchCredentials(
  value: unknown,
): LaunchCredential[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries: unknown[] = value;
  if (entries.length > MAX_LAUNCH_CREDENTIALS) return undefined;
  const fds = new Set<number>();
  const parsed: LaunchCredential[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) return undefined;
    const fd: unknown = Reflect.get(entry, 'fd');
    const route: unknown = Reflect.get(entry, 'route');
    const secret: unknown = Reflect.get(entry, 'secret');
    if (
      Object.keys(entry).length !== 3 ||
      typeof fd !== 'number' ||
      !Number.isInteger(fd) ||
      fd < FIRST_CREDENTIAL_FD ||
      fd >= FIRST_CREDENTIAL_FD + MAX_LAUNCH_CREDENTIALS ||
      fds.has(fd) ||
      typeof route !== 'string' ||
      !/^[a-z0-9-]{1,64}$/.test(route) ||
      !(secret instanceof Uint8Array) ||
      secret.length === 0 ||
      secret.length > MAX_CREDENTIAL_BYTES
    )
      return undefined;
    fds.add(fd);
    parsed.push({ fd, route, secret });
  }
  return parsed;
}

type LocalSandboxRoot = {
  path: HostPath;
  access: 'rw' | 'ro';
  git?: 'admin-ro';
};

interface LocalSandboxEnvironmentBase {
  id: string;
  revision: number;
  extraHosts: { setup: string[]; agent: string[] };
}

export type LocalSandboxEnvironment = LocalSandboxEnvironmentBase &
  (
    | { worktreeIds: [string]; roots: LocalSandboxRoot[] }
    | {
        worktreeIds: [];
        roots: [
          { path: HostPath; access: 'rw' },
          ...(LocalSandboxRoot & { access: 'ro' })[],
        ];
      }
  );

export interface LocalSandboxJob {
  environmentId: string;
  revision: number;
  jobId: string;
  jobClass: JobClass;
  owner: { kind: LocalSandboxOwnerKind; id: string };
  executable: string;
  args: string[];
  cwd: string;
  environment: Record<string, string>;
  credentialRoutes: CredentialRouteRef[];
}

export type ProbeResult = LocalSandboxReadiness;

export interface PreparedEnvironment {
  readonly platform: LocalSandboxPlatform;
  readonly environmentId: string;
  readonly revision: number;
  readonly profilePaths: Readonly<Record<JobClass, HostPath>>;
}

export interface PreparedJob {
  readonly profilePath: HostPath;
}

export type PrepareJobResult =
  | { readonly ok: true; readonly job: PreparedJob }
  | { readonly ok: false; readonly reason: string; readonly detail?: string };

export interface AbandonJobOptions {
  spawnAttempted: boolean;
  confirmedAbsent?: boolean;
}

export const LOCAL_SANDBOX_LAUNCH_REFUSAL_REASONS = [
  'backend_unavailable',
  'sandbox_unavailable',
  'admission_unavailable',
  'admission_refused',
  'policy_refused',
  'credential_exclusions_unavailable',
  'credentials_unsupported',
  'class_not_authorized',
  'route_pending',
  'handoff_failed',
  'plan_invalid',
  'binding_unreadable',
  'token_mismatch',
  'token_reused',
  'token_expired',
  'token_stale',
  'launch_view_refused',
  'provider_unavailable',
  'host_tool_write_grant',
] as const;

export type LocalSandboxLaunchRefusalReason =
  (typeof LOCAL_SANDBOX_LAUNCH_REFUSAL_REASONS)[number];

export interface LocalSandboxRefusal {
  reason: LocalSandboxLaunchRefusalReason;
  detail?: string;
}

export function isLocalSandboxRefusal(
  value: unknown,
): value is LocalSandboxRefusal {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  return (
    'reason' in value &&
    LOCAL_SANDBOX_LAUNCH_REFUSAL_REASONS.some(
      (reason) => reason === value.reason,
    ) &&
    Object.keys(value).every((key) => key === 'reason' || key === 'detail') &&
    (!('detail' in value) ||
      (typeof value.detail === 'string' && value.detail.length <= 4096))
  );
}

export class LocalSandboxLaunchError
  extends Error
  implements LocalSandboxRefusal
{
  readonly code = 'local_sandbox_launch_refused';
  readonly detail?: string;

  constructor(
    readonly reason: LocalSandboxLaunchRefusalReason,
    detail?: string,
  ) {
    super('');
    this.detail = detail?.slice(0, 4096);
    this.message = `${this.code}: ${reason}${this.detail === undefined ? '' : ` (${this.detail})`}`;
    this.name = 'LocalSandboxLaunchError';
  }
}

export interface LaunchPlan {
  argv: [executable: HostPath, ...args: string[]];
}

export interface JobIdentity {
  environmentId: string;
  revision: number;
  jobId: string;
}

export type IdentifyResult =
  | JobIdentity
  | 'unsandboxed'
  | 'gone'
  | {
      state: 'unattributed';
      reason:
        | 'other_sandbox'
        | 'canary_unverified'
        | 'ambiguous'
        | 'incomplete'
        | 'unknown';
    };

export interface EnvironmentStatus {
  environmentId: string;
  revision: number;
  readiness: ProbeResult;
}

export interface LocalSandboxBackend {
  readonly platform: LocalSandboxPlatform;
  readonly credentialExclusions?: 'enforced-v1' | 'launch-snapshot-v1';
  probe(): Promise<ProbeResult>;
  prepare(env: LocalSandboxEnvironment): Promise<PreparedEnvironment>;
  prepareJob(
    prepared: PreparedEnvironment,
    job: LocalSandboxJob,
  ): Promise<PrepareJobResult>;
  abandonJob(
    job: PreparedJob,
    how: AbandonJobOptions,
  ): Promise<'deleted' | 'retained'>;
  launchPlan(
    prepared: PreparedJob,
    job: LocalSandboxJob,
    fdNumbers: number[],
  ): LaunchPlan;
  checkBeforeSpawn?(prepared: PreparedJob): void;
  identify(pid: number): Promise<IdentifyResult>;
  cancel(jobId: string, mode: 'graceful' | 'force'): Promise<void>;
  status(environmentId: string): Promise<EnvironmentStatus>;
}
