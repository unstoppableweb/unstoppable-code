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
  DelayedLoadingPlaceholder,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  type SettingsRowFailure,
  Skeleton,
  SettingsMarkLabel,
  SettingsRowsRow,
} from '@canopy/ui-shared/components';
import { RefreshIcon } from '@canopy/ui-shared/icons/AppIcons';
import { SettingsCardSwitch } from '@canopy/ui-shared/components/settings/SettingsCard';
import { WORKFLOW_ITEM_LABEL } from '@canopy/ui-shared/lib/workflow-labels';
import {
  settingsActionErrorCopy,
  settingsFailure,
  settingsLoadErrorCopy,
  type SettingsFailure,
  settingsRowFailureCopy,
} from './errors';

const TOGGLE_ID = 'install-update-emails-toggle';
const LABEL = 'Updates to installed items';
const DESCRIPTION = `When a skill or ${WORKFLOW_ITEM_LABEL.toLowerCase()} you installed changes.`;

const noop = (): void => undefined;

/**
 * The setting's row, a plain settings row so it sits in any settings box as
 * one of its rows; `control` is absent while the value is unknown.
 */
function InstallUpdateEmailsRow({
  control,
  failure = null,
}: {
  readonly control?: ReactNode;
  /** A failed load or save: it takes the subtitle's place. */
  readonly failure?: SettingsRowFailure | null;
}): JSX.Element {
  return (
    <SettingsRowsRow
      label={
        <SettingsMarkLabel
          mark={<RefreshIcon size="md" className="shrink-0" />}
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

export type InstallUpdateEmailState =
  | { readonly kind: 'loading' }
  // The load failed, so there is no real value to show or write.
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

/** What {@link useInstallUpdateEmailPreference} hands the row and its section. */
export interface InstallUpdateEmailPreferenceController {
  /** The host reports `installUpdateEmails`; nothing is read otherwise. */
  readonly offered: boolean;
  readonly state: InstallUpdateEmailState;
  readonly toggle: (next: boolean) => void;
  readonly retry: () => void;
}

/**
 * The account's "Updates to installed items" email preference (CAN-2334),
 * a row of the Notifications page's Email box on desktop and web: read once
 * the host reports `installUpdateEmails`, saved pessimistically. The switch
 * shows the value the server returned, stays disabled while a save is in
 * flight, and keeps the last server value when a save fails. A failed load
 * shows no switch at all, because a switch can only say on or off and either
 * would claim a value nobody read. Split from the row so the Email section
 * can wait for it beside its other reads.
 */
export function useInstallUpdateEmailPreference(): InstallUpdateEmailPreferenceController {
  const client = useCanopyClient();
  const offered = client.capabilities.installUpdateEmails === true;
  const [state, setState] = useState<InstallUpdateEmailState>({
    kind: 'loading',
  });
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
    if (!offered) return;
    // A retry keeps the failed row in place, with Try again busy, until the
    // read answers: the row never leaves for the moment the read takes.
    setState((current) =>
      current.kind === 'locked'
        ? { ...current, retrying: true }
        : { kind: 'loading' },
    );
    client
      .query('account.installUpdateEmails.get', {})
      .then((preference) => {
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
        if (mounted.current) {
          setState({
            kind: 'locked',
            failure: settingsFailure(caught, settingsLoadErrorCopy(caught)),
            retrying: false,
          });
        }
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
        .command('account.installUpdateEmails.set', { enabled: requested })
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

  const toggle = (next: boolean): void => {
    // The switch is disabled while saving; `save` also drops a click that
    // lands before the disabled state renders.
    if (state.kind !== 'ready' || state.saving) return;
    save(next);
  };

  const retry = (): void => {
    if (state.kind === 'locked') {
      if (!state.retrying) load();
      return;
    }
    if (state.kind === 'ready' && state.failedRequest !== null) {
      save(state.failedRequest);
    }
  };

  return { offered, state, toggle, retry };
}

/**
 * The setting's row and its loading skeleton, from the preference
 * {@link useInstallUpdateEmailPreference} read. Nothing unless the host
 * offers the setting.
 */
export function InstallUpdateEmailsPreferenceRow({
  preference,
}: {
  readonly preference: InstallUpdateEmailPreferenceController;
}): JSX.Element | null {
  const { offered, state, toggle, retry } = preference;
  if (!offered) return null;
  const error =
    state.kind === 'locked'
      ? state.failure
      : state.kind === 'ready' && state.failedRequest !== null
        ? state.failure
        : null;

  return (
    <div
      className="flex flex-col gap-3"
      aria-busy={state.kind === 'loading' || undefined}
      data-testid="install-update-emails-setting"
    >
      {state.kind === 'loading' ? (
        <DelayedLoadingPlaceholder>
          <Skeleton
            loading
            label="Loading email settings"
            testId="settings-skeleton-form"
          >
            <InstallUpdateEmailsRow
              control={
                <SettingsCardSwitch
                  checked={false}
                  label={LABEL}
                  onChange={noop}
                />
              }
            />
          </Skeleton>
        </DelayedLoadingPlaceholder>
      ) : (
        <InstallUpdateEmailsRow
          control={
            state.kind === 'ready' ? (
              <SettingsCardSwitch
                id={TOGGLE_ID}
                checked={state.enabled}
                disabled={state.saving}
                label={LABEL}
                onChange={toggle}
                dataTestId="install-update-emails-toggle"
              />
            ) : undefined
          }
          failure={
            error === null
              ? null
              : {
                  message: settingsRowFailureCopy(error.copy),
                  errorSource: 'install-update-emails-error',
                  details: error.details,
                  onRetry: retry,
                  ...(state.kind === 'locked'
                    ? { retrying: state.retrying }
                    : {}),
                  testId: 'install-update-emails-error',
                }
          }
        />
      )}
    </div>
  );
}
