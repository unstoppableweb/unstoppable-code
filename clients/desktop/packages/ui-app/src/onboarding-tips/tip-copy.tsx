import type { JSX, ReactNode } from 'react';
import type { OnboardingTipId } from '@canopy/protocol/onboarding-tips';
import type { OnboardingTipPlacement } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  McpServerIcon,
  ScheduleIcon,
  ShareIcon,
  SteerIcon,
  WorkflowsIcon,
  WorktreeIcon,
} from '@canopy/ui-shared/icons/AppIcons';

export interface OnboardingTipContext {
  readonly projectName?: string;
  readonly worktreeName?: string;
}

export interface OnboardingTipCopy {
  readonly placement: OnboardingTipPlacement;
  readonly icon: JSX.Element;
  readonly title: (context: OnboardingTipContext) => ReactNode;
  readonly body: (context: OnboardingTipContext) => ReactNode;
  readonly actionLabel?: string;
}

export const ONBOARDING_TIP_COPY: Readonly<
  Record<OnboardingTipId, OnboardingTipCopy>
> = {
  workflows: {
    placement: 'inline',
    icon: <WorkflowsIcon size={20} />,
    title: () => 'Repeat work with workflows',
    body: () =>
      'A workflow chains prompts and scripts, and runs them by hand, on a timer, or when something happens.',
  },
  'worktree-chat': {
    placement: 'composer',
    icon: <WorktreeIcon size={20} />,
    title: ({ projectName }) =>
      projectName ? (
        <>
          This chat has its own copy of{' '}
          <span className={REPLAY_MASK_CLASS}>{projectName}</span>
        </>
      ) : (
        'This chat has its own copy of the project'
      ),
    body: ({ worktreeName }) =>
      worktreeName ? (
        <>
          Changes stay in{' '}
          <span className={REPLAY_MASK_CLASS}>{worktreeName}</span> until you
          commit or open a pull request.
        </>
      ) : (
        'Changes stay in this worktree until you commit or open a pull request.'
      ),
  },
  'workflows-schedule': {
    placement: 'inline',
    icon: <ScheduleIcon size={20} />,
    title: () => 'Schedules live on workflows',
    body: () => 'Open a workflow and add a trigger to run it on a timer.',
    actionLabel: 'Open Library',
  },
  'org-project-connectors': {
    placement: 'composer',
    icon: <McpServerIcon size={20} />,
    title: () => 'Your connectors stay out of organization projects',
    body: () => 'Add one to a project to use it there.',
  },
  'steer-by-default': {
    placement: 'composer',
    icon: <SteerIcon size={20} />,
    title: () => 'Messages are now steered by default.',
    body: () => null,
  },
  'recommended-connectors-hint': {
    placement: 'composer',
    icon: <McpServerIcon size={20} />,
    title: () => 'Recommended tools',
    body: () => 'Your organization recommends tools for this project.',
  },
  'share-artifact': {
    placement: 'inline',
    icon: <ShareIcon size={20} />,
    title: () => 'Private until you share',
    body: () => 'Only you can see this until you pick who can open it.',
  },
};
