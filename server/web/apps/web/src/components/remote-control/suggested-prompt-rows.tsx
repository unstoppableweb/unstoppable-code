'use client';

import type { JSX } from 'react';
import { HomeSection, SuggestionRow } from '@canopy/ui-shared';
import type { SuggestedPrompt } from './suggestedPrompts';
import {
  trackSuggestedPromptSelection,
  type SuggestedPromptSurface,
} from './suggestedPromptTelemetry';
import { SparkleIcon as AppCatalogSparkleIcon } from '@canopy/ui-shared/icons/AppIcons';

export interface SuggestedPromptRowsProps {
  readonly prompts: readonly SuggestedPrompt[];
  readonly surface: SuggestedPromptSurface;
  readonly onSelect: (text: string) => void;
  readonly testId?: string;
}

function SuggestionMark(): JSX.Element {
  return (
    <AppCatalogSparkleIcon
      size="sm"
      aria-hidden="true"
      className="shrink-0 fg-secondary"
    />
  );
}

export function SuggestedPromptRows({
  prompts,
  surface,
  onSelect,
  testId = 'suggested-prompt-rows',
}: SuggestedPromptRowsProps): JSX.Element | null {
  if (prompts.length === 0) {
    return null;
  }

  return (
    <HomeSection sectionId="suggested-prompts" title="Suggestions">
      <ul
        className="flex w-full flex-col"
        data-testid={testId}
        aria-label="Suggested prompts"
      >
        {prompts.map((prompt, index) => (
          <li key={prompt.id}>
            <SuggestionRow
              multiline
              icon={<SuggestionMark />}
              data-testid={`suggested-prompt-row-${prompt.id}`}
              onClick={(): void => {
                trackSuggestedPromptSelection(surface, prompt, index);
                onSelect(prompt.text);
              }}
            >
              {prompt.text}
            </SuggestionRow>
          </li>
        ))}
      </ul>
    </HomeSection>
  );
}
