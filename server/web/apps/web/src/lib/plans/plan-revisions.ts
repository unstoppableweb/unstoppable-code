import { createHash } from 'crypto';
import {
  buildSharedPlanSnapshotInput,
  stableStringify,
  type PlanDiagramArtifacts,
  type SharedPlanRepositoryRef,
  type SharedPlanReviewStatus,
} from '@canopy/protocol/plans';
import type { Prisma } from '../../../generated/client';

export interface SharedPlanRevisionInput {
  clientLocalPlanId: string;
  workspaceLocalId: string;
  worktreeLocalId: string;
  title: string;
  content: string;
  diagrams?: PlanDiagramArtifacts;
  repositories: SharedPlanRepositoryRef[];
  source: string;
  reviewStatus: SharedPlanReviewStatus;
  localRevisionNumber: number;
}

export interface SharedPlanRevisionHashes {
  contentHash: string;
  diagramsHash: string;
  repositoriesHash: string;
  snapshotHash: string;
}

export interface SharedPlanRevisionSnapshot
  extends SharedPlanRevisionInput, SharedPlanRevisionHashes {
  diagramsJson?: Prisma.InputJsonValue;
  repositoriesJson: Prisma.InputJsonValue;
}

function toPrismaJsonValue(value: unknown): Prisma.InputJsonValue {
  const parsed: Prisma.InputJsonValue = JSON.parse(JSON.stringify(value));
  return parsed;
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

export function buildSharedPlanRevisionSnapshot(
  input: SharedPlanRevisionInput,
): SharedPlanRevisionSnapshot {
  const contentHash = sha256Hex(input.content);
  const diagramsHash = sha256Hex(stableStringify(input.diagrams ?? null));
  const repositoriesHash = sha256Hex(stableStringify(input.repositories));
  const snapshotHash = sha256Hex(
    buildSharedPlanSnapshotInput({
      contentHash,
      diagramsHash,
      repositoriesHash,
      title: input.title,
      source: input.source,
      reviewStatus: input.reviewStatus,
      localRevisionNumber: input.localRevisionNumber,
    }),
  );

  return {
    ...input,
    contentHash,
    diagramsHash,
    repositoriesHash,
    snapshotHash,
    ...(input.diagrams
      ? { diagramsJson: toPrismaJsonValue(input.diagrams) }
      : {}),
    repositoriesJson: toPrismaJsonValue(input.repositories),
  };
}
