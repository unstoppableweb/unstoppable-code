import type { JSX, ReactNode } from 'react';
import {
  Button,
  EmptyState,
  Heading,
  SuggestionRow,
} from '@canopy/ui-shared/components';
import {
  CopyIcon,
  PencilIcon,
  SparkleIcon,
  WorkflowIcon,
  type AppIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  PIPELINE_STARTERS,
  pipelineAssistantSuggestions,
  type PipelineAssistantContext,
  type PipelineAssistantSuggestion,
} from './pipelineAssistantSuggestions';

interface PipelineAssistantStartersProps {
  readonly onSelectPrompt: (prompt: string) => void;
  readonly context?: PipelineAssistantContext;
}

interface EmptyStateCopy {
  readonly variant: 'new' | 'read-only' | 'editable';
  readonly art: AppIcon;
  readonly heading: ReactNode;
  readonly description: string;
  readonly listLabel?: string;
  readonly listName: string;
  readonly suggestions: readonly PipelineAssistantSuggestion[];
}

function workflowName(name: string): JSX.Element {
  return <span className={REPLAY_MASK_CLASS}>{name}</span>;
}

function emptyStateCopy(
  context: PipelineAssistantContext | undefined,
): EmptyStateCopy {
  if (context === undefined) {
    return {
      variant: 'new',
      art: WorkflowIcon,
      heading: 'What should this workflow do?',
      description:
        'Describe it or pick an example, and the assistant builds it.',
      listName: 'Examples',
      suggestions: PIPELINE_STARTERS,
    };
  }
  const suggestions = pipelineAssistantSuggestions(context);
  if (context.readOnly) {
    return {
      variant: 'read-only',
      art: SparkleIcon,
      heading: <>Ask about {workflowName(context.name)}</>,
      description: 'It’s read-only, so duplicate it to make changes.',
      listLabel: 'Try asking',
      listName: 'Try asking',
      suggestions,
    };
  }
  return {
    variant: 'editable',
    art: PencilIcon,
    heading: <>What should change in {workflowName(context.name)}?</>,
    description:
      context.jobCount === 0
        ? 'Describe what it should do or pick an example.'
        : 'The assistant saves each change as it makes it.',
    ...(context.jobCount === 0
      ? { listName: 'Examples' }
      : { listLabel: 'Try asking', listName: 'Try asking' }),
    suggestions,
  };
}

export function PipelineAssistantStarters({
  onSelectPrompt,
  context,
}: PipelineAssistantStartersProps): JSX.Element {
  const copy = emptyStateCopy(context);
  const duplicate = context?.readOnly ? context.duplicate : undefined;
  return (
    <div
      className="mx-auto flex w-full max-w-100 flex-col gap-6 px-2 text-pretty"
      data-testid="pipeline-assistant-starters"
      data-variant={copy.variant}
    >
      <EmptyState
        inset="none"
        spacing="relaxed"
        art={copy.art}
        title={copy.heading}
        subtitle={copy.description}
        {...(duplicate
          ? {
              action: (
                <Button
                  variant="secondary"
                  size="compact"
                  onClick={duplicate}
                  data-testid="pipeline-assistant-duplicate"
                >
                  <CopyIcon size="xs" aria-hidden="true" />
                  Duplicate to edit
                </Button>
              ),
            }
          : {})}
      />
      <div
        role="group"
        aria-label={copy.listName}
        className="mx-auto flex w-fit max-w-full flex-col"
      >
        {copy.listLabel ? (
          <div className="px-4 pb-1">
            <Heading level={3} variant="label">
              {copy.listLabel}
            </Heading>
          </div>
        ) : null}
        {copy.suggestions.map((suggestion) => (
          <SuggestionRow
            key={suggestion.id}
            icon={suggestion.icon}
            multiline
            data-testid="pipeline-assistant-starter"
            data-starter-id={suggestion.id}
            onClick={(): void => onSelectPrompt(suggestion.prompt)}
          >
            {suggestion.label}
          </SuggestionRow>
        ))}
      </div>
    </div>
  );
}
