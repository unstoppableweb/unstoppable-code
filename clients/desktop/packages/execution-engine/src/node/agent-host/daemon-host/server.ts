import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ConnectedExecutionHostChannel } from '@canopy/core-platform/execution-host/channel';
import {
  killChildProcessGroup,
  killProcessGroupByPid,
} from '@canopy/execution-engine/node/lib/process-kill';
import {
  configureClaudeProcessRegistry,
  enableClaudeProcessPidPersistence,
  readObservedProcessIdentity,
  reapStaleClaudeProcesses,
} from '@canopy/execution-engine/node/agent-host/process/claude-process-registry';
import {
  configureCodexAppServerProcessRegistry,
  enableCodexAppServerPidPersistence,
  reapStaleCodexAppServerProcesses,
} from '@canopy/execution-engine/node/agent-host/process/codex-app-server-process-registry';
import { appServerReapIdentityOps } from './process-identity';
import {
  DAEMON_AGENT_HOST_PID_FILES,
  isDaemonAgentHostRequest,
  type DaemonAgentHostReply,
} from '@canopy/core-runtime/node/agent/daemon-host-protocol';

function pidFileStore(path: string): {
  read(): Promise<string>;
  write(text: string): Promise<void>;
} {
  return {
    read: () => readFile(path, 'utf8'),
    write: async (text): Promise<void> => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text, 'utf8');
    },
  };
}

async function lastWriteMs(path: string): Promise<number | null> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Binds this host process's PID registries to the daemon's own data root and
 * reaps the children a previous host left behind. One host process serves one
 * daemon start, so the registries' module state is per start.
 */
async function reap(dataRoot: string): Promise<DaemonAgentHostReply> {
  const cliFile = join(dataRoot, DAEMON_AGENT_HOST_PID_FILES.cliProcesses);
  const appServerFile = join(dataRoot, DAEMON_AGENT_HOST_PID_FILES.appServers);
  const appServerRecordedAtMs = await lastWriteMs(appServerFile);
  configureClaudeProcessRegistry({ store: pidFileStore(cliFile) });
  configureCodexAppServerProcessRegistry({
    store: pidFileStore(appServerFile),
    killChildProcessGroup,
  });
  enableClaudeProcessPidPersistence();
  enableCodexAppServerPidPersistence();
  const cliProcesses = await reapStaleClaudeProcesses();
  const appServers = await reapStaleCodexAppServerProcesses(
    appServerReapIdentityOps({
      recordedAtMs: appServerRecordedAtMs,
      readProcessIdentity: readObservedProcessIdentity,
      killProcessTree: (pid) =>
        killProcessGroupByPid(pid, 'SIGKILL', { timeoutMs: 5_000 }),
    }),
  );
  return {
    kind: 'reaped',
    cliProcesses: cliProcesses.length,
    appServers,
  };
}

/** Serves one request from the daemon, answers, then exits. */
export function serveDaemonAgentHost(
  channel: ConnectedExecutionHostChannel,
): void {
  channel.once('message', ({ data }) => {
    if (!isDaemonAgentHostRequest(data)) {
      const reply: DaemonAgentHostReply = {
        kind: 'failed',
        reason: 'invalid_request',
      };
      channel.postMessage(reply);
      channel.exit(2);
      return;
    }
    reap(data.dataRoot).then(
      (reply) => {
        channel.postMessage(reply);
        channel.exit(0);
      },
      () => {
        const reply: DaemonAgentHostReply = {
          kind: 'failed',
          reason: 'reap_failed',
        };
        channel.postMessage(reply);
        channel.exit(1);
      },
    );
  });
}
