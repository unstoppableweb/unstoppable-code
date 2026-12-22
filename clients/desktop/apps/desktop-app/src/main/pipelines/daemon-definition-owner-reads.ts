import {
  PipelineDefinitionSourceError,
  type PipelineDefinitionSourceEntry,
  type PipelineDefinitionSourcePort,
} from '@canopy/core-runtime/node/pipeline';
import {
  PIPELINE_DEFINITION_QUERY_ERROR_CODES,
  type WorkerPipelineHostRequest,
  type WorkerPipelineHostResult,
} from '@canopy/protocol/canopy-core';
import {
  curatedPort,
  projectPort,
  sharedPort,
} from './core-pipeline-definition-sources';
import { presentOwnerReads } from './pipeline-definition-presentation';
import { filterStoredPipelineContexts } from './pipeline-install-context';
import { readUserPipelineMetadataEntries } from './pipeline-local-metadata-store';
import { pipelineResourceContextEnabled } from './resource-lanes';

/*
 * Electron main answers the daemon's definition reads (CAN-9910): the
 * sources only it reads (its checkouts, and the curated catalog and shared
 * workflows under its Cloud credential), and which stored definitions it
 * shows in a scope, with each one's saved owner. The daemon runs the one
 * definitions service; main keeps no copy of what it answers.
 */

type ReadAction = Extract<
  WorkerPipelineHostRequest['request'],
  { action: 'owner.definition.sources' | 'owner.definition.visibility' }
>;
type SourcesAnswer = Extract<
  NonNullable<Extract<WorkerPipelineHostResult, { status: 'owner' }>['value']>,
  { kind: 'definition.sources' }
>['answer'];

const PORTS: Record<
  Extract<ReadAction, { action: 'owner.definition.sources' }>['source'],
  () => PipelineDefinitionSourcePort
> = { project: projectPort, curated: curatedPort, shared: sharedPort };

type WireEntry = Extract<
  SourcesAnswer,
  { status: 'listed' }
>['entries'][number];
type QueryCode = (typeof PIPELINE_DEFINITION_QUERY_ERROR_CODES)[number];

const QUERY_CODES: ReadonlySet<string> = new Set(
  PIPELINE_DEFINITION_QUERY_ERROR_CODES,
);

function isQueryCode(code: string): code is QueryCode {
  return QUERY_CODES.has(code);
}

function wireEntry(entry: PipelineDefinitionSourceEntry): WireEntry {
  return {
    source: entry.source,
    definitionId: entry.definitionId,
    name: entry.name,
    description: entry.description,
    icon: entry.icon,
    readonly: entry.readonly,
    revision: entry.revision,
    owner: entry.owner,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    ...(entry.triggerTypes && { triggerTypes: [...entry.triggerTypes] }),
    ...(entry.executionScopes && {
      executionScopes: [...entry.executionScopes],
    }),
    ...(entry.checksum !== undefined && { checksum: entry.checksum }),
  };
}

async function answerSources(
  action: Extract<ReadAction, { action: 'owner.definition.sources' }>,
  signal: AbortSignal,
): Promise<SourcesAnswer> {
  const port = PORTS[action.source]();
  const context = {
    scope: action.scope,
    signal,
    sources: [action.source],
    ...(action.query !== undefined && { query: action.query }),
    ...(action.projectDiscovery && {
      projectDiscovery: action.projectDiscovery,
    }),
    ...(action.owner !== undefined && { owner: action.owner }),
  };
  try {
    // What the source read presents reaches the call main has open.
    return await presentOwnerReads(async (): Promise<SourcesAnswer> => {
      if (action.definitionId === undefined)
        return {
          status: 'listed',
          entries: (await port.list(context)).map(wireEntry),
        };
      const document = await port.read(
        action.source,
        action.definitionId,
        context,
      );
      return {
        status: 'read',
        document: document && {
          ...wireEntry(document),
          format: document.format,
          text: document.text,
        },
      };
    });
  } catch (error) {
    const code =
      error instanceof PipelineDefinitionSourceError && isQueryCode(error.code)
        ? error.code
        : 'core.pipeline.sourceUnavailable';
    return {
      status: 'refused',
      code,
      message: (error instanceof Error && error.message
        ? error.message
        : 'The workflows could not be read.'
      ).slice(0, 4096),
    };
  }
}

/**
 * The stored rows main shows in the scope, as its listing did before the
 * daemon served it: while saved owners can't be read under organization
 * contexts, user rows are left out rather than shown unattributed.
 */
async function answerVisibility(
  action: Extract<ReadAction, { action: 'owner.definition.visibility' }>,
): Promise<{ definitionId: string; owner: string | null }[]> {
  const metadata = await readUserPipelineMetadataEntries(
    action.definitions.flatMap((entry) =>
      entry.source === 'user' ? [entry.definitionId] : [],
    ),
    'ownership',
  );
  const unattributable = pipelineResourceContextEnabled() && !metadata;
  const candidates = action.definitions.filter(
    (entry) => !(unattributable && entry.source === 'user'),
  );
  const visible = new Set(
    (
      await filterStoredPipelineContexts(
        candidates.map((entry) => ({ id: entry.definitionId })),
        action.scope.workspaceId,
      )
    ).map((row) => row.id),
  );
  return candidates
    .filter((entry) => visible.has(entry.definitionId))
    .map((entry) => ({
      definitionId: entry.definitionId,
      owner:
        entry.source === 'user'
          ? (metadata?.get(entry.definitionId)?.owner ?? null)
          : null,
    }));
}

/** One of the daemon's definition reads, answered (CAN-9910). */
export async function answerDaemonDefinitionOwnerRead(
  action: ReadAction,
  signal: AbortSignal,
): Promise<WorkerPipelineHostResult> {
  return {
    status: 'owner',
    value:
      action.action === 'owner.definition.sources'
        ? {
            kind: 'definition.sources',
            answer: await answerSources(action, signal),
          }
        : {
            kind: 'definition.visibility',
            visible: await answerVisibility(action),
          },
  };
}
