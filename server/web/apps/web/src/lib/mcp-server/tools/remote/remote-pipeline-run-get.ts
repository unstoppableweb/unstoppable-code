import { z } from 'zod';
import type { ConnectedHostRoute } from '../../host-tool';
import type {
  HostPipelineRunGetInput,
  HostPipelineRunGetResult,
} from '../../host-wire/task-chat';
import { projectContentMetadata } from '../../host-wire/content';
import { connectedOrganizationError } from './connected-organization';
import {
  pipelineRunGetResultSchema,
  type PipelineRun,
} from '@canopy/protocol/portable-tasks';
import type { RemoteControlPipelineRun } from '@canopy/protocol/remote-control/shell';
import { readDirectHost } from './direct-reads';
import {
  authorizeRemoteProject,
  desktopRpcMetadata,
  openDirectSession,
  requireActiveRemote,
  worktreeParentNamespace,
} from './target';
import type { ToolServiceOutcome } from '../../define-tool';
import {
  mintRemoteEntityIds,
  resolveRemoteEntity,
} from '../../remotes/entity-identities';
import type { ResolvedRemote } from '../../remotes/types';
import { toolError } from '../../tool-errors';
import { iso, name, remoteNotFound, validRemoteNamespace } from './projection';
import type { ServerAuthorizedToolContext } from '../../types';

const RUN_NAMESPACE_SCHEMA = z.tuple([
  z.literal('pipeline_run'),
  z.string().min(1),
  z.string().min(1),
]);
const OUTPUT_TAIL_MAX_BYTES = 8192;
const LOCAL_ID_MAX_CODE_POINTS = 2048;

type PipelineRunGetInput = HostPipelineRunGetInput;
type PipelineRunGetOutput = z.infer<typeof pipelineRunGetResultSchema>;

function validLocalIdentity(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= LOCAL_ID_MAX_CODE_POINTS * 2 &&
    Array.from(value).length <= LOCAL_ID_MAX_CODE_POINTS
  );
}

function parseRunParentNamespace(
  value: string,
): { workspaceLocalId: string; worktreeLocalId: string } | null {
  if (!validRemoteNamespace(value)) return null;
  let parsedValue: unknown;
  try {
    parsedValue = JSON.parse(value);
  } catch {
    return null;
  }
  const parsed = RUN_NAMESPACE_SCHEMA.safeParse(parsedValue);
  if (
    !parsed.success ||
    JSON.stringify(parsed.data) !== value ||
    !validLocalIdentity(parsed.data[1]) ||
    !validLocalIdentity(parsed.data[2])
  ) {
    return null;
  }
  return {
    workspaceLocalId: parsed.data[1],
    worktreeLocalId: parsed.data[2],
  };
}

function trimUtf8Tail(value: string): { value: string; truncated: boolean } {
  const encoded = new TextEncoder().encode(value);
  if (encoded.length <= OUTPUT_TAIL_MAX_BYTES) {
    return { value, truncated: false };
  }
  let start = encoded.length - OUTPUT_TAIL_MAX_BYTES;
  while (start < encoded.length) {
    const byte = encoded[start];
    if (byte === undefined || (byte & 0b1100_0000) !== 0b1000_0000) break;
    start += 1;
  }
  return {
    value: new TextDecoder().decode(encoded.subarray(start)),
    truncated: true,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The answer an agent step's final event carries, or null for any other event. */
function agentAnswer(event: unknown): string | null {
  if (!isRecord(event)) return null;
  // Claude stream-json ends a step with its result.
  if (event.type === 'result' && typeof event.result === 'string') {
    return event.result;
  }
  // A completed Codex turn lists its agent messages; prefer the final answer.
  if (
    event.type !== 'turn.completed' ||
    !isRecord(event.turn) ||
    !Array.isArray(event.turn.items)
  ) {
    return null;
  }
  const messages = event.turn.items.filter(
    (item): item is Record<string, unknown> & { text: string } =>
      isRecord(item) &&
      item.type === 'agentMessage' &&
      typeof item.text === 'string',
  );
  const finals = messages.filter((item) => item.phase === 'final_answer');
  const texts = (finals.length > 0 ? finals : messages).map(
    (item) => item.text,
  );
  return texts.length > 0 ? texts.join('\n\n') : null;
}

/**
 * Agent steps stream raw provider events, which carry account rate limits and
 * credit balances. Keep plain output and each step's final answer: drop every
 * other JSON event line and the cut-off fragment of one, where a step's tail
 * starts mid-line.
 */
function plainOutput(value: string): string {
  return value
    .split('\n')
    .flatMap((line) => {
      const text = line.trim();
      if (text.startsWith('{')) {
        let event: unknown = null;
        try {
          event = JSON.parse(text);
        } catch {
          // A cut-off or malformed event carries no answer.
        }
        const answer = agentAnswer(event);
        return answer === null ? [] : [answer];
      }
      return text.endsWith('}') && text.includes('":') ? [] : [line];
    })
    .join('\n');
}

function containsPathSeparator(value: string): boolean {
  return value.includes('/') || value.includes('\\');
}

function outputStatus(value: string): string {
  const candidate = name(value, 'unknown', 32);
  return candidate.includes('/') || candidate.includes('\\')
    ? 'unknown'
    : candidate;
}

function projectRun(
  run: RemoteControlPipelineRun,
  input: {
    runId: string;
    pipelineId: string;
    projectId: string;
    worktreeId: string;
  },
): PipelineRun {
  const tail = trimUtf8Tail(plainOutput(run.outputTail ?? ''));
  const progress =
    run.progress !== undefined &&
    Number.isSafeInteger(run.progress.completedSteps) &&
    run.progress.completedSteps >= 0 &&
    Number.isSafeInteger(run.progress.totalSteps) &&
    run.progress.totalSteps >= 0
      ? {
          completedSteps: run.progress.completedSteps,
          totalSteps: run.progress.totalSteps,
        }
      : null;
  const pipelineName =
    run.pipelineName === undefined
      ? null
      : containsPathSeparator(run.pipelineName)
        ? 'Pipeline'
        : name(run.pipelineName, 'Pipeline', 200);
  return {
    runId: input.runId,
    pipelineId: input.pipelineId,
    projectId: input.projectId,
    worktreeId: input.worktreeId,
    pipelineName,
    status: outputStatus(run.status),
    startedAt: run.startedAt === undefined ? null : iso(run.startedAt),
    finishedAt: run.finishedAt === undefined ? null : iso(run.finishedAt),
    progress,
    outputTail: run.outputTail === undefined ? null : tail.value,
    outputTruncated: tail.truncated,
  };
}

/** Shared run details core for the legacy and host-selected tools. */
async function pipelineRunGet(
  input: PipelineRunGetInput,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<PipelineRunGetOutput>> {
  try {
    const organization = connectedOrganizationError(input);
    if (organization !== null) return { ok: false, error: organization };
    const identity = await resolveRemoteEntity(context, remote, {
      entityKind: 'PIPELINE_RUN',
      externalId: input.runId,
    });
    if (identity === null || !validLocalIdentity(identity.localId)) {
      return remoteNotFound();
    }
    const parent = parseRunParentNamespace(identity.parentNamespace);
    if (parent === null) return remoteNotFound();

    const authorized = await authorizeRemoteProject(
      context,
      remote,
      parent.workspaceLocalId,
    );
    if (!authorized.ok) return authorized;

    const worktreeIds = await mintRemoteEntityIds(context, remote, {
      entityKind:
        authorized.scope.projectKind === 'no_repository'
          ? 'WORK_ENTRY'
          : 'WORKTREE',
      parentNamespace: worktreeParentNamespace(parent.workspaceLocalId),
      localIds: [parent.worktreeLocalId],
    });
    const worktreeId = worktreeIds.get(parent.worktreeLocalId);
    if (worktreeId === undefined) return remoteNotFound();

    const inactive = await requireActiveRemote(remote);
    if (inactive !== null) return inactive;
    // `pipelines:get-worktree-execution`: the run, held to its worktree.
    const read = await readDirectHost(
      () => openDirectSession(remote),
      (session) =>
        session.host.getPipelineRun(
          {
            projectId: parent.workspaceLocalId,
            worktreeId: parent.worktreeLocalId,
          },
          identity.localId,
        ),
    );
    if (!read.ok) return read;
    if (read.value === null) return remoteNotFound();
    const source = read.value;
    if (
      source.localId !== identity.localId ||
      source.workspaceLocalId !== parent.workspaceLocalId ||
      source.worktreeLocalId !== parent.worktreeLocalId ||
      !validLocalIdentity(source.pipelineId)
    ) {
      return remoteNotFound();
    }

    const pipelineIds = await mintRemoteEntityIds(context, remote, {
      entityKind: 'PIPELINE',
      parentNamespace: JSON.stringify([
        'pipeline',
        parent.workspaceLocalId,
        parent.worktreeLocalId,
      ]),
      localIds: [source.pipelineId],
    });
    const pipelineId = pipelineIds.get(source.pipelineId);
    if (pipelineId === undefined) return remoteNotFound();

    const run = projectRun(source, {
      runId: input.runId,
      pipelineId,
      projectId: authorized.scope.projectId,
      worktreeId,
    });
    const parsed = pipelineRunGetResultSchema.safeParse({
      run,
      ...desktopRpcMetadata(null, new Date()),
    });
    if (!parsed.success) {
      return {
        ok: false,
        error: toolError(
          'unavailable',
          'Pipeline run details could not be loaded.',
        ),
      };
    }
    return {
      ok: true,
      output: parsed.data,
      text: 'Loaded pipeline run details.',
    };
  } catch {
    return {
      ok: false,
      error: toolError(
        'unavailable',
        'Pipeline run details could not be loaded.',
      ),
    };
  }
}

export const connectedPipelineRunGetRoute: ConnectedHostRoute<
  HostPipelineRunGetInput,
  HostPipelineRunGetResult
> = {
  connected: async (input, context, remote) => {
    const outcome = await pipelineRunGet(input, context, remote);
    if (!outcome.ok) return outcome;
    return {
      ok: true,
      output: {
        host: input.host,
        run: { ...outcome.output.run, host: input.host },
        ...projectContentMetadata(outcome.output),
      },
      text: outcome.text,
    };
  },
};
