import { isSea } from 'node:sea';
import { dirname, join, resolve } from 'node:path';
import type { ExecutionHostShellEntries } from '@canopy/core-platform/execution-host';
import { DAEMON_EXECUTION_HOST_ENTRIES } from '@canopy/core-platform/execution-host/daemon-payload';

export function daemonExecutionHostEntries(): ExecutionHostShellEntries {
  return {
    directory: isSea()
      ? join(dirname(process.execPath), 'execution-hosts')
      : resolve(
          dirname(process.argv[1] ?? ''),
          '../../..',
          'dist/core-daemon/execution-hosts',
        ),
    names: DAEMON_EXECUTION_HOST_ENTRIES,
  };
}
