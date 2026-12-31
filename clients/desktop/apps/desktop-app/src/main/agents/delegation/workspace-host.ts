import { getGitExecutableCommand } from '@canopy/desktop-shared/lib/git-executable';
import { configureDelegationWorkspaceHost } from '@canopy/desktop-shared/node/delegation/workspace-host';
import { removeWindowsWorktreeReparsePoints } from '../../lib/git';
import { logMainProcessWarn } from '../../lib/main-process-logging';
import { getBundledDelegationFileBrokerPath } from '../../pipelines/config-paths';
import { spawnClaudeCodeProcessOffMain } from '../claude-process-host-runner';

configureDelegationWorkspaceHost({
  gitExecutable: () => getGitExecutableCommand(process.env),
  fileHelper: getBundledDelegationFileBrokerPath,
  spawn: (options, onStderr) =>
    spawnClaudeCodeProcessOffMain(options, undefined, onStderr),
  removeReparsePoints: removeWindowsWorktreeReparsePoints,
  warn: (message, details) => logMainProcessWarn(message, details),
});
