import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import {
  CORE_WORKTREE_ACTIVITY_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CoreWorktreeActivityFileDiffResult,
  type CoreWorktreeActivityFileDiffSource,
  type CoreWorktreeActivityWorkflowRunState,
} from '@canopy/protocol/canopy-core';
import {
  isReservedProjectId,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  type ActivityReadFullOutputResponse,
  type ActivityReadWorkflowAgentTranscriptResponse,
  type RemoteControlEntityEnvelope,
} from '@canopy/desktop-shared/types';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { isAppManagedChatWorkspace } from './paths';

/**
 * Electron main's daemon route for worktree activity reads (CAN-9912):
 * - `worktree:activity-entities` -> `core.worktree.activityEntities.list`
 * - `activity:file-diff` -> `core.worktree.activityFileDiff.get`
 * - `activity:turn-file-diff` -> `core.worktree.activityTurnFileDiff.get`
 * - `activity:read-workflow-run` -> `core.worktree.activityWorkflowRun.read`
 * - `activity:read-workflow-agent-transcript` ->
 *   `core.worktree.activityWorkflowAgentTranscript.read`
 * - `activity:read-full-output` -> `core.worktree.activityFullOutput.read`
 *   (CAN-8398; main checks the caller and path first)
 *
 * Pure read-only route selected on macOS, Linux, and Windows. An unselected
 * host, a viewer or sentinel workspace, an older daemon that does not
 * advertise the operation (or answers `capability_unavailable`), or a
 * non-proven attached peer (`permission_denied`) reads Electron main's
 * in-process projection. A latched or unreachable daemon (host setup
 * included), a session that closes under the read, or a lapsed lease is
 * refused as unavailable and runs nothing in process (CAN-9913 PR 7.11c).
 * Any other typed refusal propagates unchanged.
 */

/** Which hosts read worktree activity from the daemon. macOS, Linux and Windows. */
export const DAEMON_WORKTREE_ACTIVITY_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const LIST_OPERATION = 'core.worktree.activityEntities.list';
const FILE_DIFF_OPERATION = 'core.worktree.activityFileDiff.get';
const TURN_FILE_DIFF_OPERATION = 'core.worktree.activityTurnFileDiff.get';
const WORKFLOW_RUN_OPERATION = 'core.worktree.activityWorkflowRun.read';
const WORKFLOW_AGENT_TRANSCRIPT_OPERATION =
  'core.worktree.activityWorkflowAgentTranscript.read';
const FULL_OUTPUT_OPERATION = 'core.worktree.activityFullOutput.read';
const LEASE_REQUIRED_MESSAGE =
  'This operation requires a live client lease on this connection.';

let owner = new AbortController();

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: a host the table selects. */
export function selectDaemonWorktreeActivity(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_WORKTREE_ACTIVITY_PLATFORMS[platform] === true
  );
}

function unavailableActivityError(operation: string): CanopyOperationError {
  const codeByOperation: Readonly<
    Record<string, `core.worktree.${string}.daemonUnavailable`>
  > = {
    [LIST_OPERATION]: 'core.worktree.activityEntities.daemonUnavailable',
    [FILE_DIFF_OPERATION]: 'core.worktree.activityFileDiff.daemonUnavailable',
    [TURN_FILE_DIFF_OPERATION]:
      'core.worktree.activityTurnFileDiff.daemonUnavailable',
    [WORKFLOW_RUN_OPERATION]:
      'core.worktree.activityWorkflowRun.daemonUnavailable',
    [WORKFLOW_AGENT_TRANSCRIPT_OPERATION]:
      'core.worktree.activityWorkflowAgentTranscript.daemonUnavailable',
    [FULL_OUTPUT_OPERATION]:
      'core.worktree.activityFullOutput.daemonUnavailable',
  };
  return new CanopyOperationError({
    kind: 'unavailable',
    code:
      codeByOperation[operation] ??
      'core.worktree.activityEntities.daemonUnavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

/**
 * A workspace whose activity data lives under `<dataRoot>/workspaces/<id>/`.
 * Viewer replicas, bots, reserved sentinels, and app-managed chat projects stay
 * on Electron main's in-process path.
 */
export function isDaemonWorktreeActivityWorkspaceId(
  workspaceId: unknown,
): workspaceId is string {
  return (
    isValidId(workspaceId) &&
    !isReservedProjectId(workspaceId) &&
    workspaceId !== SHARED_CONTAINER_VIEWER_PROJECT_ID &&
    workspaceId !== STANDALONE_CHAT_PROJECT_ID &&
    workspaceId !== PLAN_EXPLORE_CHAT_PROJECT_ID &&
    workspaceId !== CODE_REVIEW_CHAT_PROJECT_ID &&
    workspaceId !== PIPELINE_EDITOR_PROJECT_ID &&
    !isAppManagedChatWorkspace(workspaceId)
  );
}

function errorPayload(error: unknown): CanopyErrorPayload | undefined {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : undefined;
}

/** An older daemon or a non-proven attached peer: read in process. */
function isFallbackRefusal(error: unknown): boolean {
  const kind = errorPayload(error)?.kind;
  return kind === 'capability_unavailable' || kind === 'permission_denied';
}

/** A lapsed lease, which no activity read answers on its own. */
function isLeaseRefusal(error: unknown): boolean {
  const payload = errorPayload(error);
  return (
    payload?.kind === 'not_found' &&
    payload.code === undefined &&
    payload.message === LEASE_REQUIRED_MESSAGE
  );
}

async function acquireSession(): Promise<ElectronDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled('worktree_activity', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:worktree-activity',
    authorityId,
    interfaceKind: 'desktop',
    grants: ['core.worktree.read', CORE_WORKTREE_ACTIVITY_GRANTS.read],
  };
  try {
    return (await getElectronDaemonConnections().get(caller, owner.signal))
      .client;
  } catch (error) {
    throw owner.signal.aborted || daemonUnreachableReason(error) !== null
      ? error
      : markUnreachable(error, 'connection_lost');
  }
}

async function runActivityQuery<T>(
  operation: string,
  execute: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
): Promise<T> {
  if (getElectronDaemonHealth().isLatched())
    throw unavailableActivityError(operation);
  let outcome:
    | { readonly answered: true; readonly value: T }
    | { readonly answered: false } = {
    answered: false,
  };
  try {
    const session = await acquireSession();
    if (session.manifest.has('operations', operation)) {
      try {
        outcome = { answered: true, value: await execute(session) };
      } catch (error) {
        throw session.signal.aborted && !owner.signal.aborted
          ? markUnreachable(error, 'connection_lost')
          : error;
      }
    }
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('worktree_activity', reason);
      throw unavailableActivityError(operation);
    }
    if (isLeaseRefusal(error)) throw unavailableActivityError(operation);
    if (isFallbackRefusal(error)) return inProcess();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  return outcome.answered ? outcome.value : inProcess();
}

/**
 * Worktree activity entities: the daemon's answer where selected and eligible,
 * else `inProcess`.
 */
export async function readWorktreeActivityEntitiesInDaemon(
  params: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly summaryGenerating?: boolean;
  },
  inProcess: () => Promise<RemoteControlEntityEnvelope[]>,
): Promise<RemoteControlEntityEnvelope[]> {
  if (
    !isDaemonWorktreeActivityWorkspaceId(params.workspaceId) ||
    !isValidId(params.worktreeId) ||
    !selectDaemonWorktreeActivity()
  ) {
    return inProcess();
  }
  return runActivityQuery(
    LIST_OPERATION,
    async (session) => {
      const result = await session.query(LIST_OPERATION, {
        workspaceId: params.workspaceId,
        worktreeId: params.worktreeId,
        ...(params.summaryGenerating !== undefined
          ? { summaryGenerating: params.summaryGenerating }
          : {}),
      });
      return result.entities;
    },
    inProcess,
  );
}

/**
 * Activity file diff (`activity:file-diff`): the daemon's answer where
 * selected and eligible, else `inProcess`.
 */
export async function readActivityFileDiffInDaemon(
  params: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly repoId?: string;
    readonly filePath: string;
    readonly source: CoreWorktreeActivityFileDiffSource;
    readonly baseBranch?: string;
  },
  inProcess: () => Promise<CoreWorktreeActivityFileDiffResult>,
): Promise<CoreWorktreeActivityFileDiffResult> {
  if (
    !isDaemonWorktreeActivityWorkspaceId(params.workspaceId) ||
    !isValidId(params.worktreeId) ||
    !selectDaemonWorktreeActivity()
  ) {
    return inProcess();
  }
  return runActivityQuery(
    FILE_DIFF_OPERATION,
    (session) =>
      session.query(FILE_DIFF_OPERATION, {
        workspaceId: params.workspaceId,
        worktreeId: params.worktreeId,
        ...(params.repoId !== undefined ? { repoId: params.repoId } : {}),
        filePath: params.filePath,
        source: params.source,
        ...(params.baseBranch !== undefined
          ? { baseBranch: params.baseBranch }
          : {}),
      }),
    inProcess,
  );
}

/**
 * Activity turn file diff (`activity:turn-file-diff`): the daemon's answer
 * where selected and eligible, else `inProcess`.
 */
export async function readActivityTurnFileDiffInDaemon(
  params: {
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly repoId?: string;
    readonly filePath: string;
    readonly startTree: string;
    readonly endTree: string;
  },
  inProcess: () => Promise<CoreWorktreeActivityFileDiffResult>,
): Promise<CoreWorktreeActivityFileDiffResult> {
  if (
    !isDaemonWorktreeActivityWorkspaceId(params.workspaceId) ||
    !isValidId(params.worktreeId) ||
    !selectDaemonWorktreeActivity()
  ) {
    return inProcess();
  }
  return runActivityQuery(
    TURN_FILE_DIFF_OPERATION,
    (session) =>
      session.query(TURN_FILE_DIFF_OPERATION, {
        workspaceId: params.workspaceId,
        worktreeId: params.worktreeId,
        ...(params.repoId !== undefined ? { repoId: params.repoId } : {}),
        filePath: params.filePath,
        startTree: params.startTree,
        endTree: params.endTree,
      }),
    inProcess,
  );
}

/**
 * Activity workflow run read (`activity:read-workflow-run`): the daemon's
 * answer where selected, else `inProcess`.
 */
export async function readActivityWorkflowRunInDaemon(
  params: {
    readonly transcriptDir: string;
    readonly runId: string;
  },
  inProcess: () => Promise<CoreWorktreeActivityWorkflowRunState | null>,
): Promise<CoreWorktreeActivityWorkflowRunState | null> {
  if (!selectDaemonWorktreeActivity()) {
    return inProcess();
  }
  return runActivityQuery(
    WORKFLOW_RUN_OPERATION,
    async (session) => {
      const result = await session.query(WORKFLOW_RUN_OPERATION, {
        transcriptDir: params.transcriptDir,
        runId: params.runId,
      });
      return result.run;
    },
    inProcess,
  );
}

/**
 * Activity workflow agent transcript read
 * (`activity:read-workflow-agent-transcript`): the daemon's answer where
 * selected, else `inProcess`.
 */
export async function readActivityWorkflowAgentTranscriptInDaemon(
  params: {
    readonly transcriptDir: string;
    readonly agentId: string;
  },
  inProcess: () => Promise<ActivityReadWorkflowAgentTranscriptResponse>,
): Promise<ActivityReadWorkflowAgentTranscriptResponse> {
  if (!selectDaemonWorktreeActivity()) {
    return inProcess();
  }
  return runActivityQuery(
    WORKFLOW_AGENT_TRANSCRIPT_OPERATION,
    async (session) => {
      const result = await session.query(WORKFLOW_AGENT_TRANSCRIPT_OPERATION, {
        transcriptDir: params.transcriptDir,
        agentId: params.agentId,
      });
      return {
        lines: result.lines,
        truncated: result.truncated,
        ...(result.initialPrompt !== undefined
          ? { initialPrompt: result.initialPrompt }
          : {}),
      };
    },
    inProcess,
  );
}

/**
 * A background output file's newest lines (`activity:read-full-output`,
 * CAN-8398): the daemon's answer where selected, else `inProcess`. The path
 * is one main already checked for a local caller; the daemon checks it again
 * against its own temp folders.
 */
export async function readActivityFullOutputInDaemon(
  params: { readonly outputFile: string },
  inProcess: () => Promise<ActivityReadFullOutputResponse>,
): Promise<ActivityReadFullOutputResponse> {
  if (!selectDaemonWorktreeActivity()) {
    return inProcess();
  }
  return runActivityQuery(
    FULL_OUTPUT_OPERATION,
    async (session) => {
      const result = await session.query(FULL_OUTPUT_OPERATION, {
        outputFile: params.outputFile,
      });
      return { lines: result.lines, truncated: result.truncated };
    },
    inProcess,
  );
}

/** Tests only: abort and reset the shared main-process activity read session. */
export function resetDaemonWorktreeActivitySessionForTests(): void {
  owner.abort();
  owner = new AbortController();
}
