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
  | { readonly kind: 'hidden' }
  | { readonly kind: 'loading' }
  | {
      readonly kind: 'locked';
      readonly failure: SettingsFailure;
      readonly retrying: boolean;
    }
  | {
      readonly kind: 'ready';
      readonly enabled: boolean;
      readonly saving: boolean;
      readonly failedRequest: boolean | null;
      readonly failure: SettingsFailure | null;
    };

export interface ArtifactShareEmailPreferenceController {
  readonly state: ArtifactShareEmailState;
  readonly shown: boolean;
  readonly loading: boolean;
  readonly toggle: (next: boolean) => void;
  readonly retry: () => void;
}

export function useArtifactShareEmailPreference(): ArtifactShareEmailPreferenceController {
  const client = useCanopyClient();
  const offered = client.capabilities.artifactShareEmails === true;
  const [state, setState] = useState<ArtifactShareEmailState>(
    offered ? { kind: 'loading' } : { kind: 'hidden' },
  );
  const mounted = useRef(true);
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

function ArtifactShareEmailsRowFrame({
  control,
  failure,
}: {
  readonly control?: ReactNode;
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
