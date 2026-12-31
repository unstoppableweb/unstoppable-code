import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  PIPELINE_GRANTS,
  type CanopyCallerDescriptor,
  type PipelineDefinition,
} from '@canopy/protocol/canopy-core';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import type { ExecutionOptions } from '@canopy/execution-engine/node/pipelines/executor';
import type {
  Pipeline,
  PipelineData,
} from '@canopy/execution-engine/types/pipeline';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { withPipelinePresentation } from './pipeline-definition-presentation';

export interface AdmittedRunDefinition {
  readonly pipeline: Pipeline;
  readonly definition: PipelineDefinition;
}

export const PIPELINE_RUN_ADMISSION_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-pipeline-run-admission',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [PIPELINE_GRANTS.read, PIPELINE_GRANTS.ownerRead],
};

export interface RunDefinitionAdmission {
  readonly owner?: string;
  readonly projectId?: string;
}

export async function admitStoredRunDefinition(
  definitionId: string,
  admission: RunDefinitionAdmission = {},
): Promise<AdmittedRunDefinition | null> {
  let definition: PipelineDefinition;
  try {
    ({ definition } = await getDesktopCanopyRuntime().query(
      'core.pipeline.definition.get',
      {
        definitionId,
        scope:
          admission.projectId === undefined
            ? {}
            : { workspaceId: admission.projectId },
        ...(admission.owner === undefined ? {} : { owner: admission.owner }),
      },
      { caller: PIPELINE_RUN_ADMISSION_CALLER },
    ));
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      error.payload.code === 'core.pipeline.definitionNotFound'
    )
      return null;
    throw error instanceof CanopyOperationError
      ? new Error(error.payload.message)
      : error;
  }
  const diagnostic = definition.diagnostics.find(
    (entry) => entry.severity === 'error',
  );
  if (diagnostic) throw new Error(diagnostic.message);
  return { pipeline: parsePipelineText(definition.document), definition };
}

export interface AdmittedCuratedRunDefinition extends AdmittedRunDefinition {
  readonly managed: PipelineData;
  readonly pipelinePackage?: NonNullable<ExecutionOptions['pipelinePackage']>;
}

function sourceMessage(error: CanopyOperationError): string {
  const cause = error.runtimeCause;
  return cause instanceof Error && cause.message
    ? cause.message
    : error.payload.message;
}

export function admitCuratedRunDefinition(
  definitionId: string,
): Promise<AdmittedCuratedRunDefinition> {
  return withPipelinePresentation(async (presentation) => {
    let definition: PipelineDefinition;
    try {
      ({ definition } = await getDesktopCanopyRuntime().query(
        'core.pipeline.definition.get',
        { definitionId, scope: {} },
        { caller: PIPELINE_RUN_ADMISSION_CALLER },
      ));
    } catch (error) {
      throw error instanceof CanopyOperationError
        ? new Error(sourceMessage(error))
        : error;
    }
    const read = presentation.pipeline('read', 'curated', definitionId);
    if (read?.kind !== 'data')
      throw new Error('This curated workflow could not be read.');
    const diagnostic = definition.diagnostics.find(
      (entry) => entry.severity === 'error',
    );
    if (diagnostic) throw new Error(diagnostic.message);
    return {
      pipeline: parsePipelineText(definition.document),
      definition,
      managed: read.data,
      ...(read.pipelinePackage
        ? { pipelinePackage: read.pipelinePackage }
        : {}),
    };
  });
}
