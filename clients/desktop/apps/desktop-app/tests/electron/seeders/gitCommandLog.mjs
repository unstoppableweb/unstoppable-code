import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const LOG_FORMATS = {
  command: 'printf \'%s\\n\' "$*"',
  source: 'printf \'%s|%s\\n\' "${CANOPY_GIT_REQUEST_SOURCE:-untagged}" "$*"',
  'source-request':
    'printf \'%s|%s|%s\\n\' "${CANOPY_GIT_REQUEST_SOURCE:-untagged}" "${CANOPY_GIT_REQUEST_ID:-unset}" "$*"',
};

export function writeLoggingGitShim({
  userDataDir,
  fileName = 'git-command-log-shim.sh',
  attribution = 'command',
  statusDelaySeconds = 0,
}) {
  if (path.basename(fileName) !== fileName) {
    throw new Error('Git shim fileName must be a basename');
  }
  const logCommand = LOG_FORMATS[attribution];
  if (!logCommand) {
    throw new Error(`Unsupported Git command log attribution: ${attribution}`);
  }
  if (!Number.isFinite(statusDelaySeconds) || statusDelaySeconds < 0) {
    throw new Error('statusDelaySeconds must be a non-negative number');
  }

  const shimPath = path.join(userDataDir, fileName);
  const statusDelay =
    statusDelaySeconds > 0
      ? `case "$*" in *"status --porcelain"*) sleep ${statusDelaySeconds};; esac\n`
      : '';
  writeFileSync(
    shimPath,
    `#!/bin/sh\n${logCommand} >> "$CANOPY_E2E_GIT_COMMAND_LOG"\n${statusDelay}exec /usr/bin/git "$@"\n`,
  );
  chmodSync(shimPath, 0o755);
  return shimPath;
}
