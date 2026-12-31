import { type JSX, useEffect, useState } from 'react';
import type {
  GlobalInstructionsConfig,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import { ToggleSwitch } from '@canopy/ui-shared/components';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { GlobalInstructionsRows } from './GlobalInstructionsSettings';
import { ShowSuggestionsRow } from './SuggestionsSection';
import {
  SettingsGroup,
  SettingsLoading,
  SettingsPage,
  SettingsRow,
  SettingsSection,
} from './SettingsLayout';

const PAGE_TITLE = 'Personalization';
const NEXT_PROMPT_SWITCH_ID = 'settings-prompt-suggestions-enabled';
const NEXT_PROMPT_LABEL = 'Next prompt suggestions';

interface PersonalizationPreferences {
  readonly globalInstructions: GlobalInstructionsConfig;
  readonly promptSuggestionsEnabled: boolean;
}

function personalizationPreferences(
  preferences: PreferencesData,
): PersonalizationPreferences {
  return {
    globalInstructions: preferences.globalInstructions,
    promptSuggestionsEnabled: preferences.promptSuggestionsEnabled !== false,
  };
}

/**
 * Settings › Personalization (section `instructions`): the instructions
 * every chat and workflow run starts with, and the suggestions the app
 * offers. What it remembers is on Memory.
 */
export function InstructionsTab(): JSX.Element {
  const [prefs, setPrefs] = useState<PersonalizationPreferences | null>(null);

  useEffect(() => {
    let cancelled = false;
    void window.api
      .loadPreferences()
      .then((preferences: PreferencesData) => {
        if (!cancelled) setPrefs(personalizationPreferences(preferences));
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (!cancelled) setPrefs(null);
      });
    return (): void => {
      cancelled = true;
    };
  }, []);

  function saveInstructions(next: GlobalInstructionsConfig): void {
    // Saved whole on every change, as typed; running sessions keep the
    // instructions they started with.
    setPrefs((current) =>
      current ? { ...current, globalInstructions: next } : current,
    );
    void window.api
      .savePreferences({ globalInstructions: next })
      .catch((error: unknown) => {
        // The text stays on screen; the next change saves it again.
        reportClientAppError(error);
      });
  }

  function saveNextPrompt(next: boolean): void {
    setPrefs((current) =>
      current ? { ...current, promptSuggestionsEnabled: next } : current,
    );
    void window.api
      .savePreferences({ promptSuggestionsEnabled: next })
      .catch((error: unknown) => {
        reportClientAppError(error);
        setPrefs((current) =>
          current ? { ...current, promptSuggestionsEnabled: !next } : current,
        );
      });
  }

  return (
    <SettingsPage title={PAGE_TITLE} dataTestId="settings-tab-instructions">
      <SettingsSection
        title="Instructions"
        dataTestId="settings-global-instructions"
      >
        {prefs ? (
          // Blocked from session replay: the instruction text and scoped
          // rules. The section heading above stays recorded.
          <SettingsGroup blockFromReplay>
            <GlobalInstructionsRows
              config={prefs.globalInstructions}
              onChange={saveInstructions}
            />
          </SettingsGroup>
        ) : (
          <SettingsLoading rows={2} />
        )}
      </SettingsSection>

      <SettingsSection title="Suggestions">
        <SettingsGroup>
          <ShowSuggestionsRow />
          <SettingsRow
            label={NEXT_PROMPT_LABEL}
            htmlFor={NEXT_PROMPT_SWITCH_ID}
            description="After a Claude or Codex turn, the empty composer shows a likely next message."
            control={
              <ToggleSwitch
                id={NEXT_PROMPT_SWITCH_ID}
                checked={prefs?.promptSuggestionsEnabled ?? false}
                disabled={prefs === null}
                label={NEXT_PROMPT_LABEL}
                onChange={saveNextPrompt}
                dataTestId="settings-prompt-suggestions-enabled"
              />
            }
          />
        </SettingsGroup>
      </SettingsSection>
    </SettingsPage>
  );
}
