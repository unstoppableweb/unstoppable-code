import type { ReactNode } from 'react';
import {
  BugReportIcon,
  GitPullRequestIcon,
  InfoIcon,
  PencilIcon,
  PlusIcon,
  QuestionMarkIcon,
  ScheduleIcon,
  TasksIcon,
  WarningIcon,
} from '@canopy/ui-shared/icons/AppIcons';

export interface PipelineAssistantSuggestion {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
  readonly icon: ReactNode;
}

export interface PipelineAssistantSelection {
  readonly kind: 'job' | 'step';
  readonly label: string;
  readonly jobLabel: string;
}

export interface PipelineAssistantContext {
  readonly name: string;
  readonly readOnly: boolean;
  readonly jobCount: number;
  readonly validationIssueCount: number;
  readonly selection: PipelineAssistantSelection | null;
  readonly duplicate?: () => void;
}

const SUGGESTION_LIMIT = 3;

export const PIPELINE_STARTERS: readonly PipelineAssistantSuggestion[] = [
  {
    id: 'daily-todo-roundup',
    label: 'Daily todo roundup',
    prompt:
      'Help me build a workflow that rounds up my todos every morning: open review requests, assigned tickets, and anything I was mentioned in. Interview me about where to look, when it should run, and where the summary should go before you build it.',
    icon: <TasksIcon aria-hidden="true" />,
  },
  {
    id: 'investigate-new-bug-tickets',
    label: 'Investigate new bug tickets',
    prompt:
      'Help me build a workflow that investigates new bug tickets: read the report, look for the relevant code, try to reproduce it, and suggest a likely cause. Interview me about which tickets count, which repository to use, and what the output should be.',
    icon: <BugReportIcon aria-hidden="true" />,
  },
  {
    id: 'multi-agent-pr-review',
    label: 'Multi-agent PR review',
    prompt:
      'Help me build a workflow that reviews a pull request with several agents in parallel (correctness, tests, security) and merges their findings into one report. Interview me about which models to use, how strict to be, and where findings should be posted.',
    icon: <GitPullRequestIcon aria-hidden="true" />,
  },
];

const EXPLAIN: PipelineAssistantSuggestion = {
  id: 'explain',
  label: 'Explain this workflow',
  prompt: 'Explain what this workflow does, step by step.',
  icon: <InfoIcon aria-hidden="true" />,
};

const READ_ONLY_SUGGESTIONS: readonly PipelineAssistantSuggestion[] = [
  {
    ...EXPLAIN,
    label: 'Explain what this workflow does, step by step',
  },
  {
    id: 'when-and-needs',
    label: 'When does this run, and what does it need?',
    prompt:
      'When does this workflow start, and what does it need to run: inputs, a project or a worktree?',
    icon: <QuestionMarkIcon aria-hidden="true" />,
  },
  {
    id: 'what-would-i-change',
    label: 'What would I change to make it…',
    prompt: 'What would I change in this workflow to make it ',
    icon: <PencilIcon aria-hidden="true" />,
  },
];

function selectionSuggestion(
  selection: PipelineAssistantSelection,
): PipelineAssistantSuggestion {
  return {
    id: 'change-selection',
    label: `Change ${selection.label}…`,
    prompt:
      selection.kind === 'job'
        ? `In the job "${selection.label}", `
        : `In the step "${selection.label}" of the job "${selection.jobLabel}", `,
    icon: <PencilIcon aria-hidden="true" />,
  };
}

export function pipelineAssistantSuggestions(
  context: PipelineAssistantContext,
): readonly PipelineAssistantSuggestion[] {
  if (context.readOnly) return READ_ONLY_SUGGESTIONS;
  if (context.jobCount === 0) return PIPELINE_STARTERS;
  const issues = context.validationIssueCount;
  const suggestions: PipelineAssistantSuggestion[] = [
    ...(issues > 0
      ? [
          {
            id: 'fix-validation',
            label:
              issues === 1
                ? 'Fix the validation issue'
                : `Fix the ${issues} validation issues`,
            prompt: 'Fix the validation issues in this workflow.',
            icon: <WarningIcon aria-hidden="true" />,
          },
        ]
      : []),
    ...(context.selection ? [selectionSuggestion(context.selection)] : []),
    {
      id: 'add-step',
      label: 'Add a step that…',
      prompt: 'Add a step that ',
      icon: <PlusIcon aria-hidden="true" />,
    },
    {
      id: 'change-start',
      label: 'Change when it starts',
      prompt:
        'Change when this workflow starts. Ask me which start I want before you change it.',
      icon: <ScheduleIcon aria-hidden="true" />,
    },
    EXPLAIN,
  ];
  return suggestions.slice(0, SUGGESTION_LIMIT);
}
