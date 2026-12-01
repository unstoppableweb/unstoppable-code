import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { useEffect, useState, type JSX, type ReactNode } from 'react';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { Button, DialogModal, ToggleSwitch } from '@canopy/ui-shared';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useCanopyCloudConnected } from '@/hooks/useCanopyCloudConnected';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import {
  SettingsMarkLabel,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  type SettingsRowFailure,
} from '@canopy/ui-shared/components';
import { FolderIcon } from '@canopy/ui-shared/icons/AppIcons';
import { SettingsGroup, SettingsRow, SettingsSection } from './SettingsLayout';

const HEADING = 'Personal projects on the web';
const TOGGLE_ID = 'personal-catalog-toggle';
const TITLE = 'Show my Personal projects on the web';
const DISCLOSURE =
  'Project ID, scrubbed name, kind, repository layout, local location, repository host, repository owner, repository name, repository folder names and list IDs, which repositories this device has, device ID, installation generation, local project ID, and a request to restore the list when you turn sharing on again.';
/** Sign-in is this computer's cloud sign-in, on the Account page. */
const SIGN_IN_NEEDED = 'Sign in to sync your project list.';
const NOTICES = {
  collision:
    'This device was registered again after a copied project list was detected.',
  removed:
    'Your web project list was removed. Turn sharing off and on to restore it.',
  full: 'Your project list is too large to sync. Some projects are waiting.',
  failed:
    'Your project list could not sync. Turn sharing off and on to register again.',
};

type PersonalCatalogPlacement = 'privacy' | 'public-profile';

const REMOVE_LIST_ON_WEB =
  'Turning this off stops updates. Remove the saved list in your web Public profile settings.';
const REMOVE_LIST_ABOVE =
  'Turning this off stops updates. Remove the saved list in the Public profile card above.';

/**
 * Where the row's saved list can be removed. On Public profile the shared
 * card above holds the removal, but only while signed in: signed out, that
 * page shows the sign-in instead, so the row points at the web.
 */
function removeListDescription(
  placement: PersonalCatalogPlacement,
  signedIn: boolean,
): string {
  return placement === 'public-profile' && signedIn
    ? REMOVE_LIST_ABOVE
    : REMOVE_LIST_ON_WEB;
}

interface PersonalCatalogRowsProps {
  placement: PersonalCatalogPlacement;
  /** Places the switch row, with its payload disclosure, on the mounting page. */
  renderFrame: (row: JSX.Element) => JSX.Element;
  /**
   * A failure of the mounting page that belongs to this row, such as the
   * list not being removed from the web. It takes the row's subtitle.
   */
  failure?: SettingsRowFailure | null;
  /**
   * The row's name and state line where the mounting page words them
   * itself (Public profile's "Personal projects"). Defaults to this
   * section's own copy.
   */
  label?: string;
  description?: (on: boolean) => string;
  /**
   * Called once turning the switch off saved, so the page can also remove
   * the list from the web (Public profile: off removes them).
   */
  onTurnedOff?: () => void;
}

/**
 * The personal-catalog choice: a standard switch row with the payload
 * disclosure one click away. Whatever the row has to say about its state
 * (sign in first, the list was removed or could not sync, the choice did not
 * save) is its one subtitle line, never a banner over it: a failure first,
 * then the sign-in, then the catalog's own notice, and the usual description
 * when there is none. The mounting page places the row through
 * `renderFrame`: Settings → Privacy, or the hosted Public profile page's
 * device card. Only one of those mounts it at a time, so the App
 * Advisor slice is reported once. Hidden (nothing at all) while the
 * organization-projects flag is off or preferences are still loading.
 */
export function PersonalCatalogRows({
  placement,
  renderFrame,
  failure: hostFailure = null,
  label = TITLE,
  description,
  onTurnedOff,
}: PersonalCatalogRowsProps): JSX.Element | null {
  const enabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyOrgProjectsEnabled.key),
  );
  const signedIn = useCanopyCloudConnected();
  const [prefs, setPrefs] = useState<PreferencesData | null>(null);
  const [pending, setPending] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  // A read that failed, until a later read (the one made when Settings shows
  // this page again, say) succeeds.
  const [readFailed, setReadFailed] = useState(false);
  const error = saveFailed || readFailed;
  const [detailsOpen, setDetailsOpen] = useState(false);
  useEffect(() => {
    let alive = true;
    const refresh = (): void => {
      void window.api
        .loadPreferences()
        .then((value): void => {
          if (!alive) return;
          setPrefs(value);
          setReadFailed(false);
        })
        .catch((): void => {
          if (alive) setReadFailed(true);
        });
    };
    refresh();
    const unsubscribe = window.api.onPreferencesChanged(refresh);
    const unsubscribeSynced = window.api.onPreferencesSynced(refresh);
    return (): void => {
      alive = false;
      unsubscribe();
      unsubscribeSynced();
    };
  }, []);
  useCurrentUiStateReporter(
    'settings.personalCatalog',
    enabled
      ? {
          loaded: prefs !== null,
          enabled: prefs?.personalWorkspaceCatalogSync === 'private',
          signedIn,
          pending,
          notice: prefs?.personalCatalogNotice ?? null,
          error,
        }
      : null,
  );
  if (!enabled || !prefs) return null;
  const save = async (on: boolean): Promise<void> => {
    setPending(true);
    setSaveFailed(false);
    setReadFailed(false);
    try {
      await window.api.savePreferences({
        personalWorkspaceCatalogSync: on ? 'private' : 'off',
        // No longer read; kept so persisted preferences keep their shape.
        personalCatalogOfferSeen: true,
        personalCatalogNotice: null,
      });
      setPrefs(await window.api.loadPreferences());
      if (!on) onTurnedOff?.();
    } catch {
      setSaveFailed(true);
    } finally {
      setPending(false);
    }
  };
  const on = prefs.personalWorkspaceCatalogSync === 'private';
  const failure: SettingsRowFailure | null = error
    ? {
        message: "Couldn't save your choice.",
        errorSource: 'personal-catalog-settings-save',
        testId: 'personal-catalog-save-error',
      }
    : hostFailure;
  // One line: what stands in the way first, then the usual description.
  let subtitle: ReactNode;
  if (failure !== null) {
    subtitle = <SettingsRowFailureText failure={failure} />;
  } else if (!signedIn) {
    subtitle = (
      <span role="status" data-testid="personal-catalog-sign-in-needed">
        {SIGN_IN_NEEDED}
      </span>
    );
  } else if (prefs.personalCatalogNotice) {
    subtitle = (
      <span role="status" data-testid="personal-catalog-notice">
        {NOTICES[prefs.personalCatalogNotice]}
      </span>
    );
  } else {
    subtitle =
      description === undefined
        ? removeListDescription(placement, signedIn === true)
        : description(on);
  }
  const row = (
    <SettingsRow
      label={
        <SettingsMarkLabel
          mark={<FolderIcon size="md" className="shrink-0" />}
          title={label}
          subtitle={subtitle}
        />
      }
      htmlFor={TOGGLE_ID}
      dataTestId="personal-catalog-row"
      control={
        <>
          {failure === null ? null : (
            <SettingsRowFailureActions failure={failure} />
          )}
          {/* Beside the switch, like a row's other actions. */}
          <Button
            size="compact"
            variant="secondary"
            onClick={() => setDetailsOpen(true)}
            data-testid="personal-catalog-disclosure"
          >
            What&apos;s sent
          </Button>
          <ToggleSwitch
            id={TOGGLE_ID}
            label={label}
            checked={on}
            disabled={pending}
            onChange={(on): void => {
              void save(on);
            }}
          />
        </>
      }
    >
      {detailsOpen ? (
        <DialogModal
          title="What is sent"
          subtitle="Only you can see your project list on the web."
          maxWidth="md"
          closeOnBackdrop
          onClose={() => setDetailsOpen(false)}
        >
          <div className="flex flex-col gap-4 text-s text-pretty fg-secondary">
            <div className="flex flex-col gap-1">
              <p className="font-medium fg-primary">Sent to the web</p>
              <p>
                {DISCLOSURE} Revision and catalog generation numbers keep
                updates in order.
              </p>
            </div>
            <div className="flex flex-col gap-1">
              <p className="font-medium fg-primary">Stays on this device</p>
              <p>
                Paths, scripts, Git settings, manifests, branches, chats, files,
                environment variables, credentials, installation receipts, and
                carryover state.
              </p>
            </div>
          </div>
        </DialogModal>
      ) : null}
    </SettingsRow>
  );
  return renderFrame(row);
}

function renderPrivacyFrame(row: JSX.Element): JSX.Element {
  return (
    <SettingsSection
      title={HEADING}
      description="Only you can see this list. Project names and repository details can be sensitive."
      headingId="personal-catalog-heading"
      dataTestId="personal-catalog-settings"
    >
      <SettingsGroup>{row}</SettingsGroup>
    </SettingsSection>
  );
}

/**
 * Settings → Privacy → "Personal projects on the web". A section of the
 * Privacy page: it returns the section itself, with its own group, and
 * nothing at all while hidden.
 */
export function PersonalCatalogSettings(): JSX.Element | null {
  return (
    <PersonalCatalogRows placement="privacy" renderFrame={renderPrivacyFrame} />
  );
}
