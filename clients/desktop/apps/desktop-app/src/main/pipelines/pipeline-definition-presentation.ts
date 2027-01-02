import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  SharedPipelineDetail,
  SharedPipelineSummary,
} from '@canopy/protocol/pipelines';
import type { PipelineDefinitionSource } from '@canopy/protocol/canopy-core';
import type { ExecutionOptions } from '@canopy/execution-engine/node/pipelines/executor';
import type {
  PipelineData,
  PipelineInfo,
} from '@canopy/execution-engine/types/pipeline';

export type PresentedPipeline =
  | { readonly kind: 'info'; readonly info: PipelineInfo }
  | {
      readonly kind: 'data';
      readonly data: PipelineData;
      readonly pipelinePackage?: NonNullable<
        ExecutionOptions['pipelinePackage']
      >;
    }
  | {
      readonly kind: 'shared';
      readonly pipeline: SharedPipelineSummary | SharedPipelineDetail;
    };

export type PresentationView = 'listed' | 'read';

export interface PipelinePresentation {
  pipeline(
    view: PresentationView,
    source: PipelineDefinitionSource,
    definitionId: string,
  ): PresentedPipeline | undefined;
  sourceFailure(source: PipelineDefinitionSource): unknown;
}

interface Collected {
  readonly rows: Map<string, PresentedPipeline>;
  readonly failures: Map<PipelineDefinitionSource, unknown>;
}

const calls = new AsyncLocalStorage<Collected>();
const open = new Set<Collected>();

function keyOf(
  view: PresentationView,
  source: PipelineDefinitionSource,
  definitionId: string,
): string {
  return `${view}\0${source}\0${definitionId}`;
}

export function withPipelinePresentation<T>(
  run: (presentation: PipelinePresentation) => Promise<T>,
): Promise<T> {
  const collected: Collected = { rows: new Map(), failures: new Map() };
  open.add(collected);
  return calls
    .run(collected, () =>
      run({
        pipeline: (view, source, definitionId) =>
          collected.rows.get(keyOf(view, source, definitionId)),
        sourceFailure: (source) => collected.failures.get(source),
      }),
    )
    .finally(() => open.delete(collected));
}

export async function presentOwnerReads<T>(run: () => Promise<T>): Promise<T> {
  const collected: Collected = { rows: new Map(), failures: new Map() };
  try {
    return await calls.run(collected, run);
  } finally {
    for (const call of open) {
      for (const [key, row] of collected.rows) call.rows.set(key, row);
      for (const [source, error] of collected.failures)
        call.failures.set(source, error);
    }
  }
}

export function presentPipeline(
  view: PresentationView,
  source: PipelineDefinitionSource,
  definitionId: string,
  row: PresentedPipeline,
): void {
  calls.getStore()?.rows.set(keyOf(view, source, definitionId), row);
}

export function presentedPipeline(
  view: PresentationView,
  source: PipelineDefinitionSource,
  definitionId: string,
): PresentedPipeline | undefined {
  return calls.getStore()?.rows.get(keyOf(view, source, definitionId));
}

export function presentSourceFailure(
  source: PipelineDefinitionSource,
  error: unknown,
): void {
  calls.getStore()?.failures.set(source, error);
}
