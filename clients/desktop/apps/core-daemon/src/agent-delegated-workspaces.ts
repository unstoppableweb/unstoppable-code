import { spawn } from 'node:child_process';
import path from 'node:path';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type {
  DelegationActorWorkspaces,
  DelegationWorkspaceCommand,
} from '@canopy/core-runtime/node/agent/delegation-actor/actor-host';
import { removeWindowsWorktreeReparsePoints } from '@canopy/core-runtime/node/git/safe-worktree-removal';
import {
  createIsolatedDelegationWorktree,
  reconcileIsolatedDelegationWorktree,
} from '@canopy/desktop-shared/node/delegation/isolated-worktree';
import {
  manageIsolatedDelegationWorkspace,
  rollbackInterruptedDelegationApply,
} from '@canopy/desktop-shared/node/delegation/manage-workspace';
import {
  configureDelegationWorkspaceHost,
  type DelegationWorkspaceHost,
} from '@canopy/desktop-shared/node/delegation/workspace-host';
import { killChildProcessGroup } from '@canopy/execution-engine/node/lib/process-kill';
import { getBundledBinDir } from '@canopy/execution-engine/pipelines/config-paths';
import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';
import type { DaemonChatTurnApprovalPort } from './agent-claude-turn-approval-port';
import {
  openDaemonChildApprovals,
  type DaemonChildApprovals,
} from './agent-delegated-child-approvals';
import type { DaemonSecretHiding } from './agent-secret-turn-guard';
import type { DaemonTurnStarter } from './chat-turn-starter';
import type { DaemonChildHarness } from './delegated-child-policy';

const FILE_HELPER = 'canopy-file-broker';

function fileHelper(): string {
  const executable =
    hostPlatformOperatingSystem() === 'win32'
      ? `${FILE_HELPER}.exe`
      : FILE_HELPER;
  return path.join(getBundledBinDir(), executable);
}

export const spawnWorkspaceProcess: DelegationWorkspaceHost['spawn'] = (
  { command, args, cwd, env, signal },
  onStderr,
) => {
  const child = spawn(command, args, {
    ...(cwd !== undefined && { cwd }),
    env: { ...env },
    detached: hostPlatformOperatingSystem() !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.on('error', () => undefined);
  if (onStderr) child.stderr.on('data', onStderr);
  else child.stderr.resume();
  const stop = (reason: NodeJS.Signals = 'SIGKILL'): boolean => {
    if (child.exitCode !== null || child.signalCode !== null) return false;
    killChildProcessGroup(child, reason);
    return true;
  };
  const abort = (): void => {
    stop();
  };
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  child.once('close', () => signal.removeEventListener('abort', abort));
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    get killed() {
      return child.killed;
    },
    get exitCode() {
      return child.exitCode;
    },
    kill: stop,
    on: child.on.bind(child),
    once: child.once.bind(child),
    off: child.off.bind(child),
  };
};

export function createDaemonDelegationWorkspaces(
  host: Pick<DelegationWorkspaceHost, 'gitExecutable' | 'warn'> &
    Partial<DelegationWorkspaceHost>,
): DelegationActorWorkspaces {
  configureDelegationWorkspaceHost({
    fileHelper,
    spawn: spawnWorkspaceProcess,
    removeReparsePoints: (directory) =>
      removeWindowsWorktreeReparsePoints(directory, {
        platform: hostPlatformOperatingSystem(),
      }),
    ...host,
  });
  return {
    create: ({ source, directory, signal, retain }) =>
      createIsolatedDelegationWorktree(source, directory, signal, retain),
    reconcile: ({ source, directory, retained, revision, hurried }) =>
      reconcileIsolatedDelegationWorktree(
        source,
        directory,
        retained,
        revision,
        hurried,
      ),
    rollback: ({ journal, directory, delegationId }) =>
      rollbackInterruptedDelegationApply(journal, { directory, delegationId }),
  };
}

export interface DaemonWorkspaceManagerOptions {
  readonly port: DaemonChatTurnApprovalPort;
  readonly dataRoot: string;
  readonly live: (turnRunId: string) => boolean;
  readonly stopping: (turnRunId: string) => boolean;
  readonly planning: (turnRunId: string) => boolean;
  readonly storedMode: (scope: WorkerAgentTurnScope) => Promise<unknown>;
  readonly runningMode: (turnRunId: string) => unknown;
  readonly starter: (
    scope: WorkerAgentTurnScope,
    messageId: string,
    turnRunId: string,
  ) => Promise<DaemonTurnStarter>;
  readonly revisionKey: (scope: WorkerAgentTurnScope) => string | null;
  readonly hiding?: (
    scope: WorkerAgentTurnScope,
    cwd: string,
  ) => DaemonSecretHiding;
}

export async function manageDaemonDelegatedWorkspace(
  options: DaemonWorkspaceManagerOptions,
  turnRunId: string,
  harness: DaemonChildHarness,
  command: DelegationWorkspaceCommand,
): Promise<void> {
  const { parent, record, operation, directory, cwd, signal, hooks } = command;
  const scope: WorkerAgentTurnScope = {
    workspaceId: parent.projectId,
    worktreeId: parent.worktreeId,
    chatId: parent.chatId,
  };
  const { userMessageId } = parent;
  let approval: DaemonChildApprovals | undefined;
  await manageIsolatedDelegationWorkspace({
    record,
    operation,
    directory,
    signal,
    hooks,
    owner: () =>
      options.live(turnRunId) && !options.stopping(turnRunId)
        ? {
            cwd,
            planMode: options.planning(turnRunId),
            approvalMode: approval?.mode() ?? 'ask',
          }
        : undefined,
    openApproval: async (awaitingUser) => {
      const hide = options.hiding?.(scope, cwd);
      approval = await openDaemonChildApprovals({
        port: options.port,
        dataRoot: options.dataRoot,
        turnRunId,
        scope,
        harness,
        cwd:
          operation === 'discard'
            ? path.join(directory, 'worktrees', record.state.delegationId)
            : cwd,
        signal,
        storedMode: () => options.storedMode(scope),
        runningMode: () => options.runningMode(turnRunId),
        starter: () =>
          userMessageId === undefined
            ? Promise.resolve('unknown')
            : options.starter(scope, userMessageId, turnRunId),
        revisionKey: () => options.revisionKey(scope),
        awaitingUser,
        asksInAuto: operation === 'discard',
        ...(hide && { hide }),
      });
      return approval;
    },
  });
}
