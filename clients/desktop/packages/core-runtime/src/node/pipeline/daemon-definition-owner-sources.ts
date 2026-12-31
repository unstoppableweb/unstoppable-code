import { randomUUID } from 'node:crypto';
import {
  WORKER_PIPELINE_OWNER_DEFINITION_SOURCES,
  type CanopyWorkspaceScope,
  type PipelineDefinitionSource,
  type WorkerPipelineHostRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import {
  pipelineDefinitionError,
  PipelineDefinitionSourceError,
  type PipelineDefinitionService,
  type PipelineDefinitionSourceContext,
  type PipelineDefinitionSourceEntry,
  type PipelineDefinitionSourcePort,
} from './definitions';
import type { PipelineOwnerChannel } from './execution/owner-channel';

/*
 * The daemon reads what only Electron main can (CAN-9910): main answers
 * owner requests for its project checkouts, its Cloud-credentialed curated
 * and shared sources, and which stored definitions it shows in a scope with
 * each one's saved owner. The daemon runs the one definitions service.
 */

/** The reserved scope the definitions' owner requests ride (CAN-7522). */
const SCOPE = 'core:pipeline-definitions';
/** How long the owner has to answer a read, as for a write's effects. */
const OWNER_READ_DEADLINE_MS = 30_000;

type Channel = Pick<PipelineOwnerChannel, 'broker'>;
type OwnerReadRequest = Extract<
  WorkerPipelineHostRequest['request'],
  { action: 'owner.definition.sources' | 'owner.definition.visibility' }
>;

function ownerReadRefused(message: string): PipelineDefinitionSourceError {
  return new PipelineDefinitionSourceError(
    'core.pipeline.sourceUnavailable',
    message,
  );
}

async function askOwner(
  channel: Channel,
  request: OwnerReadRequest,
  signal: AbortSignal,
): Promise<WorkerPipelineOwnerResult> {
  if (!channel.broker.servesOwner(request.action, 1))
    throw ownerReadRefused('The app is not answering for workflows.');
  const settlement = await channel.broker
    .raiseOwner(
      {
        requestId: `pipeline-definition-read-${randomUUID()}`,
        executionId: SCOPE,
        jobId: '_run',
        stepId: '_run',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt: new Date(Date.now() + OWNER_READ_DEADLINE_MS).toISOString(),
        request,
      },
      AbortSignal.any([signal, AbortSignal.timeout(OWNER_READ_DEADLINE_MS)]),
    )
    .catch((error: unknown) => {
      throw new PipelineDefinitionSourceError(
        'core.pipeline.sourceUnavailable',
        'The app did not answer for workflows.',
        error,
      );
    });
  if (settlement.result.status !== 'owner')
    throw ownerReadRefused(
      settlement.result.status === 'failure'
        ? settlement.result.message
        : 'The app did not answer for workflows.',
    );
  return settlement.result.value;
}

function readScope(
  scope: CanopyWorkspaceScope,
): Extract<OwnerReadRequest, { action: 'owner.definition.sources' }>['scope'] {
  return {
    ...(scope.workspaceId !== undefined && { workspaceId: scope.workspaceId }),
    ...(scope.worktreeId !== undefined && { worktreeId: scope.worktreeId }),
    ...(scope.repoId !== undefined && { repoId: scope.repoId }),
  };
}

/**
 * One source only the owner reads, over its owner requests. Optional: an
 * owner that is gone or refuses reports the source unavailable and never
 * hides the others.
 */
function ownerSourcePort(
  channel: Channel,
  source: (typeof WORKER_PIPELINE_OWNER_DEFINITION_SOURCES)[number],
): PipelineDefinitionSourcePort {
  const ask = async (
    context: PipelineDefinitionSourceContext,
    definitionId?: string,
  ): Promise<
    Extract<WorkerPipelineOwnerResult, { kind: 'definition.sources' }>['answer']
  > => {
    const value = await askOwner(
      channel,
      {
        action: 'owner.definition.sources',
        source,
        ...(definitionId !== undefined && { definitionId }),
        scope: readScope(context.scope),
        ...(context.query !== undefined && { query: context.query }),
        ...(context.projectDiscovery && {
          projectDiscovery: context.projectDiscovery,
        }),
        ...(context.owner !== undefined && { owner: context.owner }),
      },
      context.signal,
    );
    if (value.kind !== 'definition.sources')
      throw ownerReadRefused('The app answered another request.');
    if (value.answer.status === 'refused')
      throw new PipelineDefinitionSourceError(
        value.answer.code,
        value.answer.message,
      );
    return value.answer;
  };
  return {
    sources: [source],
    optional: true,
    list: async (context) => {
      const answer = await ask(context);
      if (answer.status !== 'listed')
        throw ownerReadRefused('The app answered another request.');
      return answer.entries.filter((entry) => entry.source === source);
    },
    read: async (_source, definitionId, context) => {
      const answer = await ask(context, definitionId);
      if (answer.status !== 'read')
        throw ownerReadRefused('The app answered another request.');
      return answer.document?.source === source ? answer.document : null;
    },
  };
}

/**
 * Which stored rows the owner shows in `scope`, with each one's saved owner;
 * `all` for an older owner that answers no visibility (its app reads its own
 * rows), and `undefined` when no owner is attached, so none is shown as
 * unattributed.
 */
async function ownerVisible(
  channel: Channel,
  entries: readonly Pick<
    PipelineDefinitionSourceEntry,
    'source' | 'definitionId'
  >[],
  scope: CanopyWorkspaceScope,
  signal: AbortSignal,
): Promise<ReadonlyMap<string, string | null> | 'all' | undefined> {
  if (!channel.broker.servesOwner('owner.definition.visibility', 1))
    return channel.broker.settled ? 'all' : undefined;
  const value = await askOwner(
    channel,
    {
      action: 'owner.definition.visibility',
      definitions: entries.map(({ source, definitionId }) => ({
        source,
        definitionId,
      })),
      scope: readScope(scope),
    },
    signal,
  );
  if (value.kind !== 'definition.visibility')
    throw ownerReadRefused('The app answered another request.');
  return new Map(value.visible.map((row) => [row.definitionId, row.owner]));
}

/**
 * The stored rows of `port` as the owner shows them in a listing: the ones
 * it leaves out are dropped and each kept one takes its saved owner. With no
 * owner to ask, user rows are left out (they can't be attributed) and
 * bundled rows stay.
 */
function ownerVisibleStoredPort(
  port: PipelineDefinitionSourcePort,
  channel: Channel,
): PipelineDefinitionSourcePort {
  return {
    ...port,
    list: async (context) => {
      const entries = await port.list(context);
      const visible = await ownerVisible(
        channel,
        entries,
        context.scope,
        context.signal,
      );
      if (visible === 'all') return entries;
      if (!visible) return entries.filter((entry) => entry.source !== 'user');
      return entries.flatMap((entry) =>
        visible.has(entry.definitionId)
          ? [{ ...entry, owner: visible.get(entry.definitionId) ?? null }]
          : [],
      );
    },
  };
}

const STORED: ReadonlySet<PipelineDefinitionSource> = new Set([
  'bundled',
  'user',
]);

/**
 * The daemon's ports with the owner's (CAN-9910): each stored port lists
 * as the owner shows it, and each owner-read source no other port serves
 * is read through the owner.
 */
export function withOwnerDefinitionSources(
  ports: readonly PipelineDefinitionSourcePort[],
  channel: Channel,
): PipelineDefinitionSourcePort[] {
  const served = new Set(ports.flatMap((port) => port.sources));
  return [
    ...ports.map((port) =>
      port.sources.some((source) => STORED.has(source))
        ? ownerVisibleStoredPort(port, channel)
        : port,
    ),
    ...WORKER_PIPELINE_OWNER_DEFINITION_SOURCES.filter(
      (source) => !served.has(source),
    ).map((source) => ownerSourcePort(channel, source)),
  ];
}

/**
 * `service` whose get shows a stored definition only as an attached owner
 * does, with its saved owner. A run owner's read keeps its own authorization
 * in the owner.
 */
export function withOwnerVisibleGet(
  service: PipelineDefinitionService,
  channel: Channel,
): PipelineDefinitionService {
  return {
    ...service,
    get: async (definitionId, scope, signal, owner) => {
      const definition = await service.get(definitionId, scope, signal, owner);
      if (!STORED.has(definition.source) || owner !== undefined)
        return definition;
      const visible = await ownerVisible(
        channel,
        [definition],
        scope,
        signal,
      ).catch((error: unknown) => {
        throw error instanceof PipelineDefinitionSourceError
          ? pipelineDefinitionError(error.code, error.message, error)
          : error;
      });
      // With no owner to ask, a read keeps today's answer: only a listing
      // leaves out what it can't attribute.
      if (visible === 'all' || visible === undefined) return definition;
      if (!visible.has(definitionId))
        throw pipelineDefinitionError(
          'core.pipeline.contextMismatch',
          'Workflow unavailable (context-mismatch)',
        );
      return { ...definition, owner: visible.get(definitionId) ?? null };
    },
  };
}
