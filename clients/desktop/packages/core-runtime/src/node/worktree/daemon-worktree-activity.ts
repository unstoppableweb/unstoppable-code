import {
  CORE_WORKTREE_ACTIVITY_ENTITIES_MAX,
  CORE_WORKTREE_ACTIVITY_GRANTS,
  CORE_WORKTREE_ACTIVITY_QUERY_DEFINITIONS,
  CoreWorktreeActivityEntitiesListResultSchema,
  CoreWorktreeActivityFileDiffResultSchema,
  CoreWorktreeActivityFullOutputReadResultSchema,
  CoreWorktreeActivityWorkflowAgentTranscriptReadResultSchema,
  CoreWorktreeActivityWorkflowRunReadResultSchema,
  type CoreWorktreeActivityEntitiesListParams,
  type CoreWorktreeActivityEntitiesListResult,
  type CoreWorktreeActivityEntity,
  type CoreWorktreeActivityFileDiffGetParams,
  type CoreWorktreeActivityFileDiffResult,
  type CoreWorktreeActivityFileDiffSource,
  type CoreWorktreeActivityFullOutputReadParams,
  type CoreWorktreeActivityFullOutputReadResult,
  type CoreWorktreeActivityTurnFileDiffGetParams,
  type CoreWorktreeActivityWorkflowAgentTranscriptReadParams,
  type CoreWorktreeActivityWorkflowAgentTranscriptReadResult,
  type CoreWorktreeActivityWorkflowRunReadParams,
  type CoreWorktreeActivityWorkflowRunReadResult,
  type CoreWorktreeActivityWorkflowRunState,
} from '@canopy/protocol/canopy-core';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  isReservedProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { validateId } from '../identifiers';
import {
  ActivityWorkflowLimitError,
  ActivityWorkflowPathError,
  ActivityWorkflowReaderUnavailableError,
  type ActivityWorkflowAgentTranscript,
} from './activity-workflow-run';
import { ActivityOutputPathError } from './activity-full-output';

/**
 * The daemon's read-only worktree activity module (CAN-9912): serves
 * `core.worktree.activityEntities.list`, `core.worktree.activityWorkflowRun.read`
 * `core.worktree.activityWorkflowAgentTranscript.read` and
 * `core.worktree.activityFullOutput.read` in both bundled and
 * split daemon graphs, and `core.worktree.activityFileDiff.get`
 * and `core.worktree.activityTurnFileDiff.get` in bundled compositions where
 * the worker-side `RecordedWorkerGitHosts` file-diff host is composed.
 * Pure read-only; writes nothing and starts no background work.
 */

export const CORE_WORKTREE_ACTIVITY_OPERATIONS: readonly string[] = Object.keys(
  CORE_WORKTREE_ACTIVITY_QUERY_DEFINITIONS,
);

/** Grants required for the daemon's worktree activity module (proven desktop peer only). */
export const CORE_WORKTREE_ACTIVITY_CALLER_GRANTS = [
  'core.worktree.read',
  CORE_WORKTREE_ACTIVITY_GRANTS.read,
] as const;

const SAFE_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** Keeps the full JSON-RPC frame safely under the 8 MiB transport ceiling. */
const MAX_DIFF_WIRE_BYTES = 6 * 1024 * 1024;
const MAX_WORKFLOW_WIRE_BYTES = 6 * 1024 * 1024;

const UNSUPPORTED_ACTIVITY_WORKSPACES: ReadonlySet<string> = new Set([
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
]);

function invalidArgument(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message,
    retry: { kind: 'never' },
  });
}

function capabilityUnavailable(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    retry: { kind: 'never' },
  });
}

function resourceExhausted(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'resource_exhausted',
    message,
    retry: { kind: 'never' },
  });
}

function assertWorkspaceWorktreeIds(
  workspaceId: string,
  worktreeId: string,
): void {
  try {
    validateId(workspaceId, 'workspaceId');
    validateId(worktreeId, 'worktreeId');
  } catch {
    throw invalidArgument(
      'A worktree activity read needs valid workspace and worktree ids.',
    );
  }
}

function assertOptionalRepoId(repoId: string | undefined): void {
  if (repoId === undefined || repoId === WORKSPACE_ROOT_REPO_ID) return;
  try {
    validateId(repoId, 'repoId');
  } catch {
    throw invalidArgument('Invalid repoId');
  }
}

function assertSupportedActivityWorkspace(workspaceId: string): void {
  if (
    UNSUPPORTED_ACTIVITY_WORKSPACES.has(workspaceId) ||
    isReservedProjectId(workspaceId)
  ) {
    throw invalidArgument(
      `Workspace ${workspaceId} is not served by daemon worktree activity reads.`,
    );
  }
}

/**
 * A diff reply over the wire cap fails closed as `resource_exhausted`, never
 * `capability_unavailable`: desktop answers that kind from Electron main's
 * legacy reader, which runs Git outside the Windows Job Object (CAN-9912).
 */
function validateDiffResult(
  raw: CoreWorktreeActivityFileDiffResult,
): CoreWorktreeActivityFileDiffResult {
  const wireBytes =
    Buffer.byteLength(raw.oldValue, 'utf8') +
    Buffer.byteLength(raw.newValue, 'utf8') +
    Buffer.byteLength(raw.imagePreview?.oldDataUrl ?? '', 'utf8') +
    Buffer.byteLength(raw.imagePreview?.newDataUrl ?? '', 'utf8');
  if (wireBytes > MAX_DIFF_WIRE_BYTES) {
    throw resourceExhausted(
      'The activity file diff reply exceeds daemon wire limits.',
    );
  }
  const checked = CoreWorktreeActivityFileDiffResultSchema.safeParse(raw);
  if (!checked.success) {
    throw resourceExhausted(
      'The activity file diff reply exceeds daemon protocol limits.',
    );
  }
  return checked.data;
}

export interface CoreWorktreeActivityHost {
  listActivityEntities(
    this: void,
    params: {
      readonly workspaceId: string;
      readonly worktreeId: string;
      readonly summaryGenerating: boolean;
    },
    context: CanopyHandlerContext,
  ): Promise<readonly CoreWorktreeActivityEntity[]>;
  getFileDiff?(
    this: void,
    params: {
      readonly workspaceId: string;
      readonly worktreeId: string;
      readonly repoId?: string;
      readonly filePath: string;
      readonly source: CoreWorktreeActivityFileDiffSource;
      readonly baseBranch?: string;
    },
    context: CanopyHandlerContext,
  ): Promise<CoreWorktreeActivityFileDiffResult>;
  getTurnFileDiff?(
    this: void,
    params: {
      readonly workspaceId: string;
      readonly worktreeId: string;
      readonly repoId?: string;
      readonly filePath: string;
      readonly startTree: string;
      readonly endTree: string;
    },
    context: CanopyHandlerContext,
  ): Promise<CoreWorktreeActivityFileDiffResult>;
  readWorkflowRun?(
    this: void,
    params: {
      readonly transcriptDir: string;
      readonly runId: string;
    },
    context: CanopyHandlerContext,
  ): Promise<CoreWorktreeActivityWorkflowRunState | null>;
  readWorkflowAgentTranscript?(
    this: void,
    params: {
      readonly transcriptDir: string;
      readonly agentId: string;
    },
    context: CanopyHandlerContext,
  ): Promise<ActivityWorkflowAgentTranscript | null>;
  /**
   * A background output file's newest lines (CAN-8398). Throws
   * `ActivityOutputPathError` for a path outside the daemon's temp folders.
   */
  readFullOutput?(
    this: void,
    params: { readonly outputFile: string },
    context: CanopyHandlerContext,
  ): Promise<CoreWorktreeActivityFullOutputReadResult>;
}

/**
 * `core.worktree.activity*` over `host`. Only advertises operations whose
 * corresponding host methods are composed on this daemon graph (bundled serves
 * all 4; split omits the two worker-Git diff queries until `worker.git` serves
 * file-diff reads directly).
 */
export function createCoreWorktreeActivityModule(
  host: CoreWorktreeActivityHost,
): RuntimeModule {
  const getFileDiff = host.getFileDiff;
  const getTurnFileDiff = host.getTurnFileDiff;
  const readWorkflowRun = host.readWorkflowRun;
  const readWorkflowAgentTranscript = host.readWorkflowAgentTranscript;
  const readFullOutput = host.readFullOutput;

  const listActivityEntitiesHandler = async (
    {
      workspaceId,
      worktreeId,
      summaryGenerating,
    }: CoreWorktreeActivityEntitiesListParams,
    context: CanopyHandlerContext,
  ): Promise<CoreWorktreeActivityEntitiesListResult> => {
    assertWorkspaceWorktreeIds(workspaceId, worktreeId);
    assertSupportedActivityWorkspace(workspaceId);
    const entities = await host.listActivityEntities(
      {
        workspaceId,
        worktreeId,
        summaryGenerating: summaryGenerating ?? false,
      },
      context,
    );
    const bounded =
      entities.length > CORE_WORKTREE_ACTIVITY_ENTITIES_MAX
        ? entities.slice(0, CORE_WORKTREE_ACTIVITY_ENTITIES_MAX)
        : [...entities];
    const checked = CoreWorktreeActivityEntitiesListResultSchema.safeParse({
      entities: bounded,
    });
    if (!checked.success) {
      throw capabilityUnavailable(
        'The worktree activity entities payload exceeds daemon protocol limits.',
      );
    }
    return checked.data;
  };

  const readWorkflowRunHandler = readWorkflowRun
    ? async (
        { transcriptDir, runId }: CoreWorktreeActivityWorkflowRunReadParams,
        context: CanopyHandlerContext,
      ): Promise<CoreWorktreeActivityWorkflowRunReadResult> => {
        if (!SAFE_RUN_ID_RE.test(runId)) {
          throw invalidArgument(
            'Invalid runId: must be alphanumeric with hyphens, dots, or underscores',
          );
        }
        if (
          !transcriptDir ||
          transcriptDir.includes('\0') ||
          transcriptDir.split(/[\\/]+/).some((segment) => segment === '..')
        ) {
          throw invalidArgument('Invalid workflow path');
        }
        let run: CoreWorktreeActivityWorkflowRunState | null;
        try {
          run = await readWorkflowRun({ transcriptDir, runId }, context);
        } catch (error) {
          context.signal.throwIfAborted();
          if (error instanceof ActivityWorkflowPathError) {
            throw invalidArgument(error.message);
          }
          if (error instanceof ActivityWorkflowLimitError) {
            throw resourceExhausted(error.message);
          }
          if (error instanceof ActivityWorkflowReaderUnavailableError) {
            // Refused, never answered by Electron main's unbounded
            // pathname reader (CAN-9912).
            throw new CanopyOperationError({
              kind: 'unavailable',
              message: error.message,
              retry: { kind: 'never' },
            });
          }
          throw error;
        }
        const checked =
          CoreWorktreeActivityWorkflowRunReadResultSchema.safeParse({ run });
        if (!checked.success) {
          throw resourceExhausted(
            'The workflow run state payload exceeds daemon protocol limits.',
          );
        }
        if (
          Buffer.byteLength(JSON.stringify(checked.data), 'utf8') >
          MAX_WORKFLOW_WIRE_BYTES
        ) {
          throw resourceExhausted(
            'The workflow run state reply exceeds daemon wire limits.',
          );
        }
        return checked.data;
      }
    : undefined;

  // A host without the reader refuses as unserved, so a caller reads in
  // process; the daemon's hosts all compose it.
  const readWorkflowAgentTranscriptHandler = async (
    {
      transcriptDir,
      agentId,
    }: CoreWorktreeActivityWorkflowAgentTranscriptReadParams,
    context: CanopyHandlerContext,
  ): Promise<CoreWorktreeActivityWorkflowAgentTranscriptReadResult> => {
    if (!readWorkflowAgentTranscript) {
      throw capabilityUnavailable(
        'This daemon does not read workflow agent transcripts.',
      );
    }
    if (!SAFE_AGENT_ID_RE.test(agentId)) {
      throw invalidArgument('Invalid agentId');
    }
    if (
      !transcriptDir ||
      transcriptDir.includes('\0') ||
      transcriptDir.split(/[\\/]+/).some((segment) => segment === '..')
    ) {
      throw invalidArgument('Invalid workflow path');
    }
    let transcript: ActivityWorkflowAgentTranscript | null;
    try {
      transcript = await readWorkflowAgentTranscript(
        { transcriptDir, agentId },
        context,
      );
    } catch (error) {
      context.signal.throwIfAborted();
      if (error instanceof ActivityWorkflowPathError) {
        throw invalidArgument(error.message);
      }
      if (error instanceof ActivityWorkflowLimitError) {
        throw resourceExhausted(error.message);
      }
      if (error instanceof ActivityWorkflowReaderUnavailableError) {
        throw new CanopyOperationError({
          kind: 'unavailable',
          message: error.message,
          retry: { kind: 'never' },
        });
      }
      throw error;
    }
    // An absent transcript reads as no lines, as desktop's reader did.
    const lines = [...(transcript?.lines ?? [])];
    let truncated = transcript?.truncated ?? false;
    const initialPrompt = transcript?.initialPrompt;
    // Escaping can grow 4 MiB of lines past the frame: the oldest lines
    // go first, and the reply says earlier lines were left out.
    let wireBytes =
      Buffer.byteLength(JSON.stringify(initialPrompt ?? ''), 'utf8') + 64;
    const lineBytes = lines.map(
      (line) => Buffer.byteLength(JSON.stringify(line), 'utf8') + 1,
    );
    for (const bytes of lineBytes) wireBytes += bytes;
    let drop = 0;
    while (wireBytes > MAX_WORKFLOW_WIRE_BYTES && drop < lines.length) {
      wireBytes -= lineBytes[drop] ?? 0;
      drop += 1;
    }
    if (drop > 0) {
      lines.splice(0, drop);
      truncated = true;
    }
    const checked =
      CoreWorktreeActivityWorkflowAgentTranscriptReadResultSchema.safeParse({
        lines,
        truncated,
        ...(initialPrompt !== undefined ? { initialPrompt } : {}),
      });
    if (!checked.success) {
      throw resourceExhausted(
        'The workflow agent transcript exceeds daemon protocol limits.',
      );
    }
    return checked.data;
  };

  // A path outside the temp folders is refused; a file that can't be read
  // reads as no lines, as Electron main's handler answered. A host without
  // the reader refuses as unserved, so a caller reads in process.
  const readFullOutputHandler = async (
    { outputFile }: CoreWorktreeActivityFullOutputReadParams,
    context: CanopyHandlerContext,
  ): Promise<CoreWorktreeActivityFullOutputReadResult> => {
    if (!readFullOutput) {
      throw capabilityUnavailable(
        'This daemon does not read background output.',
      );
    }
    if (outputFile.includes('\0')) {
      throw invalidArgument('outputFile must be under a temp directory');
    }
    let output: CoreWorktreeActivityFullOutputReadResult;
    try {
      output = await readFullOutput({ outputFile }, context);
    } catch (error) {
      context.signal.throwIfAborted();
      if (error instanceof ActivityOutputPathError) {
        throw invalidArgument(error.message);
      }
      return { lines: [], truncated: false };
    }
    // Escaping can grow 1 MiB of lines past the frame: the oldest lines
    // go first, and the reply says earlier lines were left out.
    const lines = [...output.lines];
    let truncated = output.truncated;
    const lineBytes = lines.map(
      (line) => Buffer.byteLength(JSON.stringify(line), 'utf8') + 1,
    );
    let wireBytes = 64;
    for (const bytes of lineBytes) wireBytes += bytes;
    let drop = 0;
    while (wireBytes > MAX_WORKFLOW_WIRE_BYTES && drop < lines.length) {
      wireBytes -= lineBytes[drop] ?? 0;
      drop += 1;
    }
    if (drop > 0) {
      lines.splice(0, drop);
      truncated = true;
    }
    const checked = CoreWorktreeActivityFullOutputReadResultSchema.safeParse({
      lines,
      truncated,
    });
    if (!checked.success) {
      throw resourceExhausted(
        'The background output exceeds daemon protocol limits.',
      );
    }
    return checked.data;
  };

  if (getFileDiff && getTurnFileDiff && readWorkflowRunHandler) {
    return defineRuntimeModule({
      name: 'core.worktree.activity',
      plane: 'core',
      definitions: {
        queries: CORE_WORKTREE_ACTIVITY_QUERY_DEFINITIONS,
        instructions: {},
        streams: {},
      },
      handlers: {
        queries: {
          'core.worktree.activityEntities.list': listActivityEntitiesHandler,
          'core.worktree.activityFileDiff.get': async (
            {
              workspaceId,
              worktreeId,
              repoId,
              filePath,
              source,
              baseBranch,
            }: CoreWorktreeActivityFileDiffGetParams,
            context: CanopyHandlerContext,
          ): Promise<CoreWorktreeActivityFileDiffResult> => {
            assertWorkspaceWorktreeIds(workspaceId, worktreeId);
            assertSupportedActivityWorkspace(workspaceId);
            assertOptionalRepoId(repoId);
            // The Git host refuses an unsafe filePath before reading.
            const result = await getFileDiff(
              {
                workspaceId,
                worktreeId,
                ...(repoId !== undefined ? { repoId } : {}),
                filePath,
                source,
                ...(baseBranch !== undefined ? { baseBranch } : {}),
              },
              context,
            );
            return validateDiffResult(result);
          },
          'core.worktree.activityTurnFileDiff.get': async (
            {
              workspaceId,
              worktreeId,
              repoId,
              filePath,
              startTree,
              endTree,
            }: CoreWorktreeActivityTurnFileDiffGetParams,
            context: CanopyHandlerContext,
          ): Promise<CoreWorktreeActivityFileDiffResult> => {
            assertWorkspaceWorktreeIds(workspaceId, worktreeId);
            assertSupportedActivityWorkspace(workspaceId);
            assertOptionalRepoId(repoId);
            // The Git host refuses an unsafe filePath before reading.
            if (!SAFE_SHA_RE.test(startTree) || !SAFE_SHA_RE.test(endTree)) {
              throw invalidArgument('Invalid tree SHA');
            }
            const result = await getTurnFileDiff(
              {
                workspaceId,
                worktreeId,
                ...(repoId !== undefined ? { repoId } : {}),
                filePath,
                startTree,
                endTree,
              },
              context,
            );
            return validateDiffResult(result);
          },
          'core.worktree.activityWorkflowRun.read': readWorkflowRunHandler,
          'core.worktree.activityWorkflowAgentTranscript.read':
            readWorkflowAgentTranscriptHandler,
          'core.worktree.activityFullOutput.read': readFullOutputHandler,
        },
        instructions: {},
        streams: {},
      },
    });
  }

  if (readWorkflowRunHandler) {
    return defineRuntimeModule({
      name: 'core.worktree.activity',
      plane: 'core',
      definitions: {
        queries: {
          'core.worktree.activityEntities.list':
            CORE_WORKTREE_ACTIVITY_QUERY_DEFINITIONS[
              'core.worktree.activityEntities.list'
            ],
          'core.worktree.activityWorkflowRun.read':
            CORE_WORKTREE_ACTIVITY_QUERY_DEFINITIONS[
              'core.worktree.activityWorkflowRun.read'
            ],
          'core.worktree.activityWorkflowAgentTranscript.read':
            CORE_WORKTREE_ACTIVITY_QUERY_DEFINITIONS[
              'core.worktree.activityWorkflowAgentTranscript.read'
            ],
          'core.worktree.activityFullOutput.read':
            CORE_WORKTREE_ACTIVITY_QUERY_DEFINITIONS[
              'core.worktree.activityFullOutput.read'
            ],
        },
        instructions: {},
        streams: {},
      },
      handlers: {
        queries: {
          'core.worktree.activityEntities.list': listActivityEntitiesHandler,
          'core.worktree.activityWorkflowRun.read': readWorkflowRunHandler,
          'core.worktree.activityWorkflowAgentTranscript.read':
            readWorkflowAgentTranscriptHandler,
          'core.worktree.activityFullOutput.read': readFullOutputHandler,
        },
        instructions: {},
        streams: {},
      },
    });
  }

  return defineRuntimeModule({
    name: 'core.worktree.activity',
    plane: 'core',
    definitions: {
      queries: {
        'core.worktree.activityEntities.list':
          CORE_WORKTREE_ACTIVITY_QUERY_DEFINITIONS[
            'core.worktree.activityEntities.list'
          ],
      },
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.worktree.activityEntities.list': listActivityEntitiesHandler,
      },
      instructions: {},
      streams: {},
    },
  });
}
