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

export interface LaunchPlan {
  argv: [executable: HostPath, ...args: string[]];
}

export interface JobIdentity {
  environmentId: string;
  revision: number;
  jobId: string;
}

export interface EnvironmentStatus {
  environmentId: string;
  revision: number;
  readiness: ProbeResult;
}

export interface LocalSandboxBackend {
  readonly platform: LocalSandboxPlatform;
  probe(): Promise<ProbeResult>;
  prepare(env: LocalSandboxEnvironment): Promise<PreparedEnvironment>;
  launchPlan(
    prepared: PreparedEnvironment,
    job: LocalSandboxJob,
    fdNumbers: number[],
  ): LaunchPlan;
  identify(pid: number): Promise<JobIdentity | 'unsandboxed' | 'gone'>;
  cancel(jobId: string, mode: 'graceful' | 'force'): Promise<void>;
  status(environmentId: string): Promise<EnvironmentStatus>;
}
