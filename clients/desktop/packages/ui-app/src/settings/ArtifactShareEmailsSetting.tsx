import {
  type JSX,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useCanopyClient } from '@canopy/app-state';
import {
  SettingsMarkLabel,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  type SettingsRowFailure,
  SettingsRowsRow,
} from '@canopy/ui-shared/components';
import { ShareIcon } from '@canopy/ui-shared/icons/AppIcons';
import { SettingsCardSwitch } from '@canopy/ui-shared/components/settings/SettingsCard';
import {
  settingsActionErrorCopy,
  settingsFailure,
  settingsLoadErrorCopy,
  type SettingsFailure,
  settingsRowFailureCopy,
} from './errors';

const TOGGLE_ID = 'artifact-share-emails-toggle';
const LABEL = 'Artifacts shared with me';
const DESCRIPTION =
  'When someone shares an artifact with your team or organization.';

export type ArtifactShareEmailState =
  // The host does not offer the setting, or it does not exist for this
  // account: the row renders nothing.
  | { readonly kind: 'hidden' }
  // The host offers it and the first read has not answered. The row renders
  // nothing; its section draws a skeleton of it.
  | { readonly kind: 'loading' }
  // The read failed, so there is no real value to show or write.
  | {
      readonly kind: 'locked';
      readonly failure: SettingsFailure;
      /** Try again is reading the value again; the failure stays meanwhile. */
      readonly retrying: boolean;
    }
  | {
      readonly kind: 'ready';
      /** Always the server's value, never the requested one. */
      readonly enabled: boolean;
      readonly saving: boolean;
      /** The value a failed save asked for, kept so Retry can resend it. */
      readonly failedRequest: boolean | null;
      /** The failed save (our sentence and its details); null when nothing failed. */
      readonly failure: SettingsFailure | null;
    };

/** What {@link useArtifactShareEmailPreference} hands the row and its section. */
export interface ArtifactShareEmailPreferenceController {
  readonly state: ArtifactShareEmailState;
  /** The row renders: the setting is available, or its read failed. */
  readonly shown: boolean;
  /** The first read has not answered yet. */
  readonly loading: boolean;
  readonly toggle: (next: boolean) => void;
  readonly retry: () => void;
}

/**
 * The account's "Artifacts shared with me" email preference (CAN-8390).
 *
 * Reads nothing unless the host reports `artifactShareEmails`. The row stays
 * hidden while the first read is in flight (`loading`, for the section's
 * skeleton) and when the read answers that
 * the setting does not exist for this account (shared artifacts off, signed
 * out, guest, or an older server), so an unreleased feature never flashes.
 * A failed read shows the locked row with Try again and never persists a
 * default. Saves are pessimistic: the switch shows the server's value, is
 * disabled while a save is in flight, and keeps the last server value when a
 * save fails.
 *
 * Split from {@link ArtifactShareEmailsRow} so the Email section can decide
 * whether it shows before the row renders.
 */
export function useArtifactShareEmailPreference(): ArtifactShareEmailPreferenceController {
  const client = useCanopyClient();
  const offered = client.capabilities.artifactShareEmails === true;
  const [state, setState] = useState<ArtifactShareEmailState>(
    offered ? { kind: 'loading' } : { kind: 'hidden' },
  );
  const mounted = useRef(true);
  // Rendered state lags a burst of clicks; this does not.
  const saveInFlight = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback((): void => {
    if (!offered) {
      setState({ kind: 'hidden' });
      return;
    }
    // A retry keeps the failed row in place, with Try again busy, until the
    // read answers: the row never leaves for the moment the read takes.
    setState((current) =>
      current.kind === 'locked' ? { ...current, retrying: true } : current,
    );
    client
      .query('account.artifactShareEmails.get', {})
      .then((preference) => {
        if (!mounted.current) return;
        setState(
          preference.available
            ? {
                kind: 'ready',
                enabled: preference.enabled,
                saving: false,
                failedRequest: null,
                failure: null,
              }
            : { kind: 'hidden' },
        );
      })
      .catch((caught: unknown) => {
        if (!mounted.current) return;
        setState({
          kind: 'locked',
          failure: settingsFailure(caught, settingsLoadErrorCopy(caught)),
          retrying: false,
        });
      });
  }, [client, offered]);

  useEffect(() => {
    load();
  }, [load]);

  const save = useCallback(
    (requested: boolean): void => {
      if (saveInFlight.current) return;
      saveInFlight.current = true;
      setState((current) =>
        current.kind === 'ready' && !current.saving
          ? { ...current, saving: true, failedRequest: null, failure: null }
          : current,
      );
      client
        .command('account.artifactShareEmails.set', { enabled: requested })
        .then((preference) => {
          saveInFlight.current = false;
          if (!mounted.current) return;
          setState({
            kind: 'ready',
            enabled: preference.enabled,
            saving: false,
            failedRequest: null,
            failure: null,
          });
        })
        .catch((caught: unknown) => {
          saveInFlight.current = false;
          if (!mounted.current) return;
          const failure = settingsFailure(
            caught,
            settingsActionErrorCopy(caught, { action: 'save this setting' }),
          );
          setState((current) =>
            current.kind === 'ready'
              ? {
                  ...current,
                  saving: false,
                  failedRequest: requested,
                  failure,
                }
              : current,
          );
        });
    },
    [client],
  );

  const toggle = useCallback(
    (next: boolean): void => {
      // The switch is disabled while saving; `save` also drops a click that
      // lands before the disabled state renders.
      if (state.kind !== 'ready' || state.saving) return;
      save(next);
    },
    [save, state],
  );

  const retry = useCallback((): void => {
    if (state.kind === 'locked') {
      if (!state.retrying) load();
      return;
    }
    if (state.kind === 'ready' && state.failedRequest !== null) {
      save(state.failedRequest);
    }
  }, [load, save, state]);

  return {
    state,
    shown: state.kind !== 'hidden' && state.kind !== 'loading',
    loading: state.kind === 'loading',
    toggle,
    retry,
  };
}

/**
 * One row of the Notifications page's Email box on desktop and web. Renders
 * nothing while {@link useArtifactShareEmailPreference} is hidden or loading;
 * the capability and the read result are its only inputs.
 */
export function ArtifactShareEmailsRow({
  preference,
}: {
  readonly preference: ArtifactShareEmailPreferenceController;
}): JSX.Element | null {
  const { state, toggle, retry } = preference;
  if (state.kind === 'hidden' || state.kind === 'loading') return null;

  const error =
    state.kind === 'locked'
      ? state.failure
      : state.failedRequest !== null
        ? state.failure
        : null;

  return (
    <div
      className="flex flex-col gap-3"
      data-testid="artifact-share-emails-setting"
    >
      <ArtifactShareEmailsRowFrame
        control={
          state.kind === 'ready' ? (
            <SettingsCardSwitch
              id={TOGGLE_ID}
              checked={state.enabled}
              disabled={state.saving}
              label={LABEL}
              onChange={toggle}
              dataTestId={TOGGLE_ID}
            />
          ) : undefined
        }
        failure={
          error === null
            ? null
            : {
                message: settingsRowFailureCopy(error.copy),
                errorSource: 'artifact-share-emails-error',
                details: error.details,
                onRetry: retry,
                ...(state.kind === 'locked'
                  ? { retrying: state.retrying }
                  : {}),
                testId: 'artifact-share-emails-error',
              }
        }
      />
    </div>
  );
}

/** The settings row itself; `control` is absent while the value is unknown. */
function ArtifactShareEmailsRowFrame({
  control,
  failure,
}: {
  readonly control?: ReactNode;
  /** A failed load or save: it takes the subtitle's place. */
  readonly failure: SettingsRowFailure | null;
}): JSX.Element {
  return (
    <SettingsRowsRow
      label={
        <SettingsMarkLabel
          mark={<ShareIcon size="md" className="shrink-0" />}
          title={LABEL}
          subtitle={
            failure === null ? (
              DESCRIPTION
            ) : (
              <SettingsRowFailureText failure={failure} />
            )
          }
        />
      }
      htmlFor={control === undefined ? undefined : TOGGLE_ID}
      control={
        failure === null ? (
          control
        ) : (
          <>
            <SettingsRowFailureActions failure={failure} />
            {control}
          </>
        )
      }
    />
  );
}
