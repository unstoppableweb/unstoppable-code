'use client';

import type { JSX } from 'react';
import { HomeSection, SuggestionRow } from '@canopy/ui-shared';
import type { SuggestedPrompt } from './suggestedPrompts';
import {
  trackSuggestedPromptSelection,
  type SuggestedPromptSurface,
} from './suggestedPromptTelemetry';
import { SparkleIcon as AppCatalogSparkleIcon } from '@canopy/ui-shared/icons/AppIcons';

/**
 * The tappable suggested-prompt rows below the composer on the phone entry
 * screen.
 *
 * The section and row presentation are shared with desktop. This host owns
 * its generic prompt selection and telemetry; desktop also supplies connector
 * logos and MCP-specific prompts through its own adapter.
 *
 * THE INTERACTION CONTRACT, INHERITED VERBATIM FROM DESKTOP: tapping a row
 * SEEDS THE COMPOSER DRAFT. It never sends. A visitor who has not typed
 * anything has not decided anything, and a row that fired a turn would spend
 * their first action on a message they did not write. Seeding instead leaves
 * the prompt editable and leaves the existing guest handoff/draft plumbing
 * (`use-guest-composer-handoff`) completely untouched.
 */
export interface SuggestedPromptRowsProps {
  readonly prompts: readonly SuggestedPrompt[];
  /** Which host is rendering, for telemetry. Ids and positions only. */
  readonly surface: SuggestedPromptSurface;
  /** Receives the prompt TEXT to seed the composer draft with. */
  readonly onSelect: (text: string) => void;
  readonly testId?: string;
}

/**
 * A generic mark, deliberately not a connector logo and not a per-prompt
 * glyph.
 *
 * Picking an icon per prompt would mean classifying fifteen open-ended
 * suggestions into a taxonomy nobody has agreed on, and getting it wrong is
 * worse than not trying: an icon that disagrees with its label is read as a
 * category, and the visitor spends attention decoding it. One quiet mark says
 * "this is a suggestion" and gets out of the way.
 */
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
                // Telemetry first, and never in a way that can lose the tap: the
                // tracker swallows its own failures, so a sink that throws
                // cannot cost the visitor their first interaction.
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
