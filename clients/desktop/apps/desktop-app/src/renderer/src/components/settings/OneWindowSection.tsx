import { type JSX, useId, useState } from 'react';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import {
  ErrorBanner,
  SettingsMarkLabel,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { ComputerIcon } from '@canopy/ui-shared/icons/AppIcons';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import {
  refreshOneWindowSwitch,
  useOneWindowSwitch,
} from '@/stores/oneWindowStore';
import { SettingsRow } from './SettingsLayout';

const SAVE_ERROR_MESSAGE = 'Could not save this setting. Try again.';
const LABEL = 'One window for all computers';
const DESCRIPTION =
  "Lists tasks from your online paired computers in this window's sidebar, under their projects. Opening one still opens that computer's own window.";

export function OneWindowRow(): JSX.Element {
  const toggleId = useId();
  const descriptionId = useId();
  const { enabled, loaded } = useOneWindowSwitch();
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<InlineFailure | null>(null);

  const save = (next: boolean): void => {
    setSaving(true);
    setSaveError(null);
    void window.api
      .savePreferences({ oneWindowEnabled: next })
      .then(refreshOneWindowSwitch)
      .catch((cause: unknown) => {
        const appError = toAppError(resolveClientAppError(cause));
        setSaveError(
          appError
            ? inlineFailure(appError, SAVE_ERROR_MESSAGE)
            : { error: SAVE_ERROR_MESSAGE },
        );
      })
      .finally(() => {
        setSaving(false);
      });
  };

  return (
    <SettingsRow
      label={
        <SettingsMarkLabel
          mark={<ComputerIcon size="md" className="shrink-0" />}
          title={LABEL}
          subtitle={<span id={descriptionId}>{DESCRIPTION}</span>}
        />
      }
      htmlFor={toggleId}
      dataTestId="settings-experiments-one-window"
      control={
        <ToggleSwitch
          id={toggleId}
          checked={enabled}
          disabled={!loaded || saving}
          label={LABEL}
          describedBy={descriptionId}
          dataTestId="one-window-toggle"
          onChange={save}
        />
      }
    >
      {saveError && (
        <ErrorBanner
          errorSource="one-window-section-save"
          className=""
          error={saveError.error}
          {...(saveError.details === undefined
            ? {}
            : { details: saveError.details })}
        />
      )}
    </SettingsRow>
  );
}
