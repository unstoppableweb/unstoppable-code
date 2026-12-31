'use client';
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import {
  isPersonalCatalogProject,
  type PersonalCatalogProject,
} from '@canopy/protocol/settings/personal-catalog';
import {
  ErrorBanner,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  SettingsRowsRow,
  ToggleSwitch,
  type SettingsRowFailure,
} from '@canopy/ui-shared/components';
import {
  SettingsConfirmDialog,
  useSettingsBrand,
  useSettingsClient,
  useSettingsWorkspaceContext,
} from '../host';
import {
  SETTINGS_ROW_LOAD_ERROR_COPY,
  settingsActionErrorCopy,
  settingsFailure,
  type SettingsFailure,
} from '../errors';

/**
 * One state, so a removed list can never also be loading or listed. A read
 * that failed is `unknown`, never `hidden`: the web may hold a list.
 */
export type PersonalCatalogState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'hidden' }
  | {
      readonly kind: 'ready';
      readonly projects: readonly PersonalCatalogProject[];
    }
  | { readonly kind: 'removed' };

async function readProjects(
  client: AccountOrganizationSettingsClient,
): Promise<readonly PersonalCatalogProject[] | null> {
  try {
    const body: unknown = await client.read(
      'account.profile.projects.read',
      {},
    );
    if (
      typeof body !== 'object' ||
      body === null ||
      !('projects' in body) ||
      !Array.isArray(body.projects) ||
      !body.projects.every(isPersonalCatalogProject)
    )
      return null;
    return body.projects;
  } catch {
    return null;
  }
}

/** "3 projects", for the row's state line. */
export function personalCatalogCountLabel(count: number): string {
  return count === 1 ? '1 project' : `${count} projects`;
}

/** The Personal project list a desktop shares with the web, and its removal. */
export interface PersonalCatalog {
  /** The organization-projects feature is on for this viewer. */
  readonly enabled: boolean;
  readonly state: PersonalCatalogState;
  /**
   * Projects the web held when the list was last read, or `null` while that
   * is not known: the read is out, or it failed. A count of 0 is a list read
   * as empty, and still only what that read found.
   */
  readonly shownCount: number | null;
  /** Reads the list again, after a read that failed. */
  readonly reload: () => void;
  /** That read is out. */
  readonly reloading: boolean;
  /** Removes the list from the web; `false` when it failed. */
  readonly removeFromWeb: () => Promise<boolean>;
  readonly removing: boolean;
  readonly removeError: SettingsFailure | null;
  readonly clearRemoveError: () => void;
}

/**
 * Reads the Personal project list the web holds and removes it on request
 * (`account.profile.projects.remove`). The list is private: it feeds the
 * project picker in Remote Control, not the public profile page.
 *
 * `readList: false` is for a row that only removes the list and shows no
 * count: nothing is read, and the count stays unknown.
 */
export function usePersonalCatalog({
  readList = true,
}: { readonly readList?: boolean } = {}): PersonalCatalog {
  const { enabled } = useSettingsWorkspaceContext();
  const client = useSettingsClient();
  const [state, setState] = useState<PersonalCatalogState>({ kind: 'loading' });
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<SettingsFailure | null>(null);
  // Bumped by `reload` so the list is read again.
  const [attempt, setAttempt] = useState(0);
  const [reloading, setReloading] = useState(false);
  const mountedRef = useRef(true);
  // Counts the removals: a read that started before one may still hold the
  // list, and must not put it back.
  const removalsRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!enabled || !readList) return undefined;
    // The settings client takes no abort signal; a superseded read is
    // ignored instead, exactly as an aborted fetch was.
    let cancelled = false;
    const removals = removalsRef.current;
    void readProjects(client).then((projects) => {
      if (cancelled || removals !== removalsRef.current) return;
      setReloading(false);
      if (projects === null) {
        setState({ kind: 'unknown' });
        return;
      }
      setState(
        projects.length > 0 ? { kind: 'ready', projects } : { kind: 'hidden' },
      );
    });
    return (): void => {
      cancelled = true;
    };
  }, [attempt, client, enabled, readList]);

  const reload = useCallback((): void => {
    setReloading(true);
    setAttempt((current) => current + 1);
  }, []);

  const removeFromWeb = useCallback(async (): Promise<boolean> => {
    setRemoving(true);
    setRemoveError(null);
    let failure: SettingsFailure | null = null;
    try {
      await client.write('account.profile.projects.remove', {});
    } catch (caught: unknown) {
      failure = settingsFailure(
        caught,
        settingsActionErrorCopy(caught, { action: 'remove your projects' }),
      );
    }
    if (failure === null) removalsRef.current += 1;
    if (!mountedRef.current) return failure === null;
    setRemoving(false);
    if (failure === null) {
      setState({ kind: 'removed' });
      // A read still out was dropped with the removal.
      setReloading(false);
      return true;
    }
    setRemoveError(failure);
    return false;
  }, [client]);

  const clearRemoveError = useCallback((): void => setRemoveError(null), []);

  return {
    enabled,
    state,
    shownCount:
      state.kind === 'ready'
        ? state.projects.length
        : state.kind === 'loading' || state.kind === 'unknown'
          ? null
          : 0,
    reload,
    reloading,
    removeFromWeb,
    removing,
    removeError,
    clearRemoveError,
  };
}

/**
 * The Personal projects row where this device cannot share its list (the
 * web): the switch is on while the web holds a list, and turning it off
 * removes the list after asking. Turning it back on happens in the desktop
 * app, which shares the list again. Nothing renders while there is no list
 * to remove. A list that could not be read is not that: the row then says
 * so, with Try again and no switch, since either position would claim a
 * list nobody read.
 */
export function PersonalCatalogCard({
  catalog,
}: {
  readonly catalog: PersonalCatalog;
}): JSX.Element | null {
  const brand = useSettingsBrand();
  const [confirming, setConfirming] = useState(false);
  const switchRef = useRef<HTMLDivElement | null>(null);
  const { state } = catalog;

  if (!catalog.enabled || state.kind === 'loading' || state.kind === 'hidden')
    return null;

  if (state.kind === 'unknown') {
    const failure: SettingsRowFailure = {
      message: SETTINGS_ROW_LOAD_ERROR_COPY,
      errorSource: 'personal-catalog-load-error',
      testId: 'personal-catalog-load-error',
      retrying: catalog.reloading,
      onRetry: catalog.reload,
    };
    return (
      <SettingsRowsRow
        label="Personal projects"
        description={<SettingsRowFailureText failure={failure} />}
        dataTestId="personal-catalog-card"
        control={<SettingsRowFailureActions failure={failure} />}
      />
    );
  }

  const cancel = (): void => {
    catalog.clearRemoveError();
    setConfirming(false);
  };
  const confirm = async (): Promise<void> => {
    if (await catalog.removeFromWeb()) setConfirming(false);
  };

  return (
    <SettingsRowsRow
      label="Personal projects"
      description={
        state.kind === 'removed' ? (
          <span data-testid="personal-catalog-removed">
            Removed from the web. Turn this on in the {brand.displayName}{' '}
            desktop app to show them again.
          </span>
        ) : (
          <span data-testid="personal-catalog-count">
            {personalCatalogCountLabel(state.projects.length)} on the web. Only
            you can see them.
          </span>
        )
      }
      dataTestId="personal-catalog-card"
      control={
        <div ref={switchRef} className="flex">
          <ToggleSwitch
            checked={state.kind === 'ready'}
            disabled={state.kind === 'removed' || catalog.removing}
            label="Personal projects"
            onChange={(next) => {
              if (!next) setConfirming(true);
            }}
            dataTestId="personal-catalog-remove"
          />
        </div>
      }
    >
      {confirming ? (
        <SettingsConfirmDialog
          title="Remove projects from the web?"
          message={
            <div className="flex flex-col gap-3">
              <p>
                Your project names and repository details will be removed from{' '}
                {brand.displayName}. Nothing on your computer changes. To show
                them again, turn Personal projects back on in the{' '}
                {brand.displayName} desktop app.
              </p>
              <ErrorBanner
                errorSource="personal-catalog-remove-error"
                className=""
                error={catalog.removeError?.copy}
                {...(catalog.removeError?.details === undefined
                  ? {}
                  : { details: catalog.removeError.details })}
                testId="personal-catalog-remove-error"
              />
            </div>
          }
          confirmLabel="Remove"
          busyLabel="Removing…"
          busy={catalog.removing}
          destructive
          onConfirm={() => void confirm()}
          onCancel={cancel}
          dataTestId="personal-catalog-remove-confirm"
          restoreFocusRef={switchRef}
        />
      ) : null}
    </SettingsRowsRow>
  );
}
