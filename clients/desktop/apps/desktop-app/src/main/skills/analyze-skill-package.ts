import type { AnalyzeSkillCapabilityPackageRequest } from '@canopy/desktop-shared/types/skills';
import type { PipelinePackageAnalysisSummary } from '@canopy/protocol/pipelines';
import type { AnalyzeSkillCapabilityPackageInput } from '../pipelines/pipeline-package-service';

export interface AnalyzeSkillFromDiskDeps {
  readonly readRawSkill: (skillId: string) => Promise<string>;
  readonly analyze: (
    input: AnalyzeSkillCapabilityPackageInput,
  ) => Promise<PipelinePackageAnalysisSummary>;
}

export class SkillChangedSinceReadError extends Error {
  constructor() {
    super('This skill changed since it was read. Review it again.');
    this.name = 'SkillChangedSinceReadError';
  }
}

export async function analyzeSkillFromDisk(
  request: AnalyzeSkillCapabilityPackageRequest,
  deps: AnalyzeSkillFromDiskDeps,
): Promise<PipelinePackageAnalysisSummary> {
  const rawSkill = await deps.readRawSkill(
    `${request.sourceId}/${request.skillName}`,
  );
  if (request.rawSkill !== rawSkill) throw new SkillChangedSinceReadError();
  return deps.analyze({
    sourceId: request.sourceId,
    skillName: request.skillName,
    rawSkill,
    ...(request.worktree === undefined ? {} : { worktree: request.worktree }),
    ...(request.dismissedInvocations === undefined
      ? {}
      : { dismissedInvocations: request.dismissedInvocations }),
  });
}
