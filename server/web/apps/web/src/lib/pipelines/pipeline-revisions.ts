import { createHash } from 'crypto';
import { createTwoFilesPatch } from 'diff';

export function hashRawPipeline(rawPipeline: string): string {
  return createHash('sha256').update(rawPipeline).digest('hex');
}

export const PIPELINE_DIFF_TIMEOUT_MS = 1000;

export const PIPELINE_DIFF_OMITTED_PATCH =
  'Diff omitted: the change was too large to compare.\n';

export function buildPipelineDiffPatch(args: {
  oldRawPipeline: string;
  newRawPipeline: string;
}): string {
  if (args.oldRawPipeline === args.newRawPipeline) {
    return '';
  }

  return (
    createTwoFilesPatch(
      'old-pipeline.yaml',
      'new-pipeline.yaml',
      args.oldRawPipeline,
      args.newRawPipeline,
      '',
      '',
      { timeout: PIPELINE_DIFF_TIMEOUT_MS },
    ) ?? PIPELINE_DIFF_OMITTED_PATCH
  );
}

export function buildPipelineRevisionCreateData(args: {
  pipelineId: number;
  savedByUser: {
    id: number;
  };
  action: 'CREATE' | 'UPDATE';
  oldRawPipeline: string;
  newRawPipeline: string;
}) {
  return {
    pipelineId: args.pipelineId,
    savedByUserId: args.savedByUser.id,
    action: args.action,
    diffPatch: buildPipelineDiffPatch(args),
    oldRawPipelineHash: hashRawPipeline(args.oldRawPipeline),
    newRawPipelineHash: hashRawPipeline(args.newRawPipeline),
  };
}
