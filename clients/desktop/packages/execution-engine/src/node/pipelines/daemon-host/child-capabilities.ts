import {
  WORKER_PIPELINE_OWNER_CHILD_DOCUMENT_MAX,
  type WorkerPipelineHostRequest,
} from '@canopy/protocol/canopy-core';
import type {
  Pipeline,
  ResolvedPipelinePluginCollectionSnapshot,
} from '@canopy/execution-engine/types/pipeline';
import type { DaemonModelAliasResolution } from '../daemon-eligibility';
import type {
  ChildPipelineAdmissionRequest,
  ExecutionRuntime,
} from '../executor/types';
import {
  PIPELINE_OWNER_DEADLINE_MS,
  type PipelineOwnerClient,
} from './owner-client';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import { parseLaunchPluginCollections } from './plugin-collections';

export interface ChildCapabilities {
  readonly pluginCollections: Readonly<
    Record<string, ResolvedPipelinePluginCollectionSnapshot>
  >;
  readonly modelAliases: Readonly<Record<string, DaemonModelAliasResolution>>;
  readonly pipeline?: Pipeline;
}

export function declaresOwnCapabilities(
  pipeline: Pick<Pipeline, 'model_aliases' | 'plugin_collections'>,
): boolean {
  return (
    (pipeline.model_aliases?.length ?? 0) > 0 ||
    (pipeline.plugin_collections?.length ?? 0) > 0
  );
}

const UNRESOLVED =
  "The cloud couldn't resolve this child workflow's plugin collections and model aliases.";

function answeredPipeline(document: string): Pipeline | null {
  try {
    const parsed: unknown = JSON.parse(document);
    return typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      'jobs' in parsed
      ? parsePipelineText(document)
      : null;
  } catch {
    return null;
  }
}

export interface ChildCapabilityStore {
  resolve(request: ChildPipelineAdmissionRequest): Promise<ChildCapabilities>;
  of(executionId: string): ChildCapabilities | undefined;
}

export function createChildCapabilityStore(run: {
  readonly client: PipelineOwnerClient;
  readonly executionId: string;
  readonly owner: WorkerPipelineHostRequest['owner'];
  readonly signal?: AbortSignal;
}): ChildCapabilityStore {
  const byChild = new Map<string, ChildCapabilities>();
  return {
    async resolve(request) {
      const document = JSON.stringify(request.pipeline);
      if (document.length > WORKER_PIPELINE_OWNER_CHILD_DOCUMENT_MAX)
        throw new Error(
          'This child workflow is too large to resolve its plugin collections and model aliases.',
        );
      const { step } = request;
      const signal = AbortSignal.any(
        [run.signal, request.signal].filter(
          (entry): entry is AbortSignal => entry !== undefined,
        ),
      );
      const settlement = await run.client.request(
        {
          action: 'owner.pipeline.childCapabilities',
          childExecutionId: request.childExecutionId,
          document,
        },
        {
          executionId: run.executionId,
          childExecutionId:
            step.executionId === run.executionId ? null : step.executionId,
          jobId: step.jobId,
          stepId: step.stepId,
          attempt: step.attempt,
          iteration: step.iteration,
          owner: run.owner,
          deadlineMs: PIPELINE_OWNER_DEADLINE_MS.short,
        },
        signal,
      );
      const { result } = settlement;
      if (result.status === 'failure')
        throw new Error(result.message || UNRESOLVED);
      if (
        result.status !== 'owner' ||
        result.value.kind !== 'pipeline.childCapabilities'
      )
        throw new Error(UNRESOLVED);
      const pluginCollections =
        result.value.pluginCollectionSnapshots === undefined
          ? {}
          : parseLaunchPluginCollections(
              result.value.pluginCollectionSnapshots,
            );
      if (pluginCollections === null) throw new Error(UNRESOLVED);
      const pipeline =
        result.value.document === undefined
          ? undefined
          : answeredPipeline(result.value.document);
      if (pipeline === null) throw new Error(UNRESOLVED);
      const capabilities: ChildCapabilities = {
        pluginCollections,
        modelAliases: result.value.modelAliasResolutions ?? {},
        ...(pipeline === undefined ? {} : { pipeline }),
      };
      byChild.set(request.childExecutionId, capabilities);
      return capabilities;
    },
    of(executionId) {
      return byChild.get(executionId);
    },
  };
}

export function childAwarePluginCollectionResolver(
  launch: Readonly<Record<string, ResolvedPipelinePluginCollectionSnapshot>>,
  children: Pick<ChildCapabilityStore, 'of'> | null,
): NonNullable<ExecutionRuntime['resolvePipelinePluginCollections']> {
  return (collections, _preferences, context) => {
    const snapshots =
      (context === undefined
        ? undefined
        : children?.of(context.executionId)?.pluginCollections) ?? launch;
    const resolved: Record<string, ResolvedPipelinePluginCollectionSnapshot> =
      {};
    for (const { id } of collections ?? []) {
      const snapshot = snapshots[id];
      if (snapshot === undefined)
        return Promise.reject(
          new Error(
            `Plugin collection "${id}" was not resolved for this execution.`,
          ),
        );
      resolved[id] = snapshot;
    }
    return Promise.resolve({ snapshots: resolved });
  };
}
