import type { PlatformOperatingSystem } from '../../platform/platform-services';

export interface LocalGitHost {
  readonly operatingSystem: () => PlatformOperatingSystem | null;
  readonly requestEnvironment: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
  readonly killProcessGroup: (pid: number, signal: 'SIGKILL') => Promise<void>;
  readonly worktreeDeleteTimeoutMs: (
    env: Record<string, string | undefined>,
  ) => number;
}

let installed: LocalGitHost | undefined;

export function installLocalGitHost(host: LocalGitHost): void {
  installed = host;
}

export function localGitHost(): LocalGitHost {
  if (installed === undefined)
    throw new Error('No local Git host is installed.');
  return installed;
}
