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
// What the switch does today (CAN-7766): paired computers' tasks are listed
// in the sidebar and still open in each computer's own window. Later
// one-window units update it as they land.
const DESCRIPTION =
  "Lists tasks from your online paired computers in this window's sidebar, under their projects. Opening one still opens that computer's own window.";

/**
 * Settings › Labs › One window for all computers (CAN-7755), a row in the
 * Experiments box: this computer's switch for the one-window work. On by default in internal
 * builds, off in every other build, until the person chooses. Mounted only
 * in a window that shows this computer. The switch always shows main's
 * value; while a save is in flight it is disabled, and the read after the
 * save shows the result, so it never shows a choice main didn't apply. It
 * stays disabled until main's value has been read.
 */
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
      // Show main's value after the commit, not the reply's.
      .then(refreshOneWindowSwitch)
      .catch((cause: unknown) => {
        // The banner records the failure; reporting it here too would count
        // it twice.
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
      // The computer mark the sidebar's computer row shows.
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
