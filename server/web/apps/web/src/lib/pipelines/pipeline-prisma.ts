import type { ApiPipelineTriggerType } from '@canopy/protocol/pipelines';

export const PIPELINE_INCLUDE = {
  publicShare: {
    select: {
      externalId: true,
      pinnedContentHash: true,
      createdAt: true,
      updatedAt: true,
      packageLink: {
        include: { package: true },
      },
    },
  },
  createdByUser: {
    select: {
      externalId: true,
      name: true,
    },
  },
  ownerUser: {
    select: {
      externalId: true,
      name: true,
    },
  },
  ownerOrganizationTeam: {
    include: {
      organization: true,
    },
  },
  ownerOrganization: true,
  packageLink: {
    include: { package: true },
  },
} as const;

export function toPrismaTriggerType(
  triggerType: ApiPipelineTriggerType,
): 'DISPATCH' | 'PLAN_READY' | 'TASK_READY' | 'WORKFLOW' {
  switch (triggerType) {
    case 'dispatch':
      return 'DISPATCH';
    case 'plan_ready':
      return 'PLAN_READY';
    case 'task_ready':
      return 'TASK_READY';
    case 'workflow':
      return 'WORKFLOW';
  }
}
