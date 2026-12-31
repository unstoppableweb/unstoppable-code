import { useCallback, useState, type JSX } from 'react';
import { ToggleSwitch } from '@canopy/ui-shared';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import {
  sharedProfileOnForNewTasks,
  sharedProfileStartsNewTasks,
  type SharedProfileForNewTasks,
} from '@/lib/browserSharedProfile';
import { SettingsGroup, SettingsRow } from './SettingsLayout';

const SWITCH_LABEL = 'Start new tasks in your Shared profile';
const SAVE_FAILED = "Couldn't change where new tasks start.";

export function BrowserSharedProfileSwitch({
  shared,
  disabled,
}: {
  readonly shared: SharedProfileForNewTasks;
  readonly disabled: boolean;
}): JSX.Element | null {
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<InlineFailure | null>(null);
  const { state, setState } = shared;
  const profileId = state?.profile?.profileId;
  const on =
    profileId !== undefined && sharedProfileOnForNewTasks(state, profileId);
  const starts =
    profileId !== undefined && sharedProfileStartsNewTasks(state, profileId);
  const toggle = useCallback((): void => {
    setSaving(true);
    setFailure(null);
    window.api.browser.profiles
      .setSharedForNewTasks({ enabled: !on })
      .then(setState)
      .catch((cause: unknown) => {
        reportClientAppError(cause);
        const appError = toAppError(resolveClientAppError(cause));
        setFailure(
          appError
            ? inlineFailure(appError, SAVE_FAILED)
            : { error: SAVE_FAILED },
        );
      })
      .finally(() => setSaving(false));
  }, [on, setState]);
  if (profileId === undefined) return null;
  return (
    <SettingsGroup>
      <SettingsRow
        label={SWITCH_LABEL}
        description={
          !on
            ? 'New tasks get a private profile of their own. The Shared profile keeps its logins until you clear it.'
            : starts
              ? 'New tasks start in it. Tasks you already have keep their own profile. Agents in any task can open it while agent access is on.'
              : "Agents can't open the Shared profile, so new tasks still get a private profile of their own."
        }
        htmlFor="settings-browser-shared-for-new-tasks"
        control={
          <ToggleSwitch
            id="settings-browser-shared-for-new-tasks"
            checked={on}
            label={SWITCH_LABEL}
            dataTestId="settings-browser-shared-for-new-tasks"
            disabled={saving || disabled}
            onChange={toggle}
          />
        }
      >
        <DesktopErrorBanner
          errorSource="browser-shared-for-new-tasks"
          className=""
          error={failure?.error}
          {...(failure?.details === undefined
            ? {}
            : { details: failure.details })}
          testId="settings-browser-shared-for-new-tasks-error"
        />
      </SettingsRow>
    </SettingsGroup>
  );
}
