import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { installLocalGitHost } from '@canopy/core-runtime/node/git/local-git-host';
import { withGitRequestContextEnv } from '@canopy/desktop-shared/node/git-request-context';
import { killProcessGroupByPid } from '@canopy/execution-engine/node/lib/process-kill';
import { getWorktreeDeleteTimeoutMs } from './worktree-delete-config';

installLocalGitHost({
  operatingSystem: hostOperatingSystem,
  requestEnvironment: withGitRequestContextEnv,
  killProcessGroup: killProcessGroupByPid,
  worktreeDeleteTimeoutMs: getWorktreeDeleteTimeoutMs,
});
