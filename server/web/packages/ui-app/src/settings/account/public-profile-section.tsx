'use client';
import {
  Button,
  ConfirmDialog,
  DialogModal,
  ErrorBanner,
  FieldError,
  FormField,
  SETTINGS_CONTROL_WIDTH_CLASS,
  SettingsAddRow,
  SettingsListItemRow,
  SettingsMarkLabel,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  SettingsSelect,
  TextArea,
  TextInput,
  ToggleSwitch,
  type SettingsRowFailure,
} from '@canopy/ui-shared/components';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type JSX,
} from 'react';
import {
  Activity,
  ArrowUpRight,
  Check,
  CoinsIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { buttonClassName } from '@canopy/ui-shared/primitives/Button';
import {
  PROFILE_PUBLIC_PATH,
  type PublicProfileSettings,
  type UpdatePublicProfileRequest,
  type UsernameUnavailableReason,
} from '@canopy/protocol/settings/account';
import {
  PROFILE_SOCIAL_PLATFORMS,
  PUBLIC_PROFILE_BIO_MAX_LENGTH,
  PUBLIC_PROFILE_MAX_LINKS,
  validatePublicUsername,
  type ProfileSocialPlatform,
  type SocialLink,
} from '@canopy/protocol/profile';
import { usePublicProfileEditor } from './use-public-profile-editor';
import { PublishedArtifactsManager } from './published-artifacts-manager';
import { platformMeta } from '@canopy/ui-shared/icons';
import {
  SettingsLink,
  useSettingsPrivacy,
  useSettingsWorkspaceContext,
} from '../host';
import { settingsRowFailureCopy, type SettingsFailure } from '../errors';
import { withPrivacyClass } from './privacy-class';
import { useFollowingDraft } from './use-following-draft';
import { useAccountDeviceSlots } from './account-device-slots';
import {
  PersonalCatalogCard,
  usePersonalCatalog,
} from './personal-catalog-card';

const USERNAME_HINT: Record<UsernameUnavailableReason, string> = {
  invalid: 'Use 3–40 lowercase letters, numbers, or hyphens.',
  reserved: 'That username is reserved.',
  taken: 'That username is already taken.',
};

const USERNAME_DESCRIPTION =
  'Claim a username to publish it and share your work with anyone.';

interface PublicProfileSectionProps {
  initialSettings: PublicProfileSettings | null;
  /**
   * Signed-in user's display name. The name and photo are edited on the
   * Account page; kept in the page data for shipped builds.
   */
  displayName: string;
  /** Signed-in user's avatar URL, kept for the same reason. */
  avatarUrl: string | null;
  /**
   * `initialSettings` is what an earlier visit read, shown until this visit's
   * read answers. The links save as a whole list, so they cannot change from
   * such a copy: a link added elsewhere since would be removed.
   */
  awaitingRead?: boolean;
}

/** The rows of this page that save through the profile editor. */
type ProfileRow = 'publish' | 'username' | 'bio' | 'links' | 'cost' | 'heatmap';

/** The profile content as saved. */
interface ContentDraft {
  bio: string;
  links: SocialLink[];
}

function draftFromSettings(
  settings: PublicProfileSettings | null,
): ContentDraft {
  return {
    bio: settings?.bio ?? '',
    links: settings?.links ?? [],
  };
}

/**
 * One content row's save: the bio or the links, never both, so a row never
 * writes back a value of the other that this page read a while ago.
 */
type ContentPatch =
  | { readonly bio: string | null }
  | { readonly links: SocialLink[] };

function sameSettings(
  a: PublicProfileSettings | null,
  b: PublicProfileSettings | null,
): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.username === b.username &&
    a.enabled === b.enabled &&
    a.bio === b.bio &&
    a.showCost === b.showCost &&
    a.showHeatmap === b.showHeatmap &&
    a.links.length === b.links.length &&
    a.links.every(
      (link, index) =>
        link.platform === b.links[index].platform &&
        link.url === b.links[index].url,
    )
  );
}

/**
 * The page's settings after a save answered. The answer is the whole profile
 * as it stood when the server applied that save, and answers can arrive out
 * of order: one from before another row's save would put that row's older
 * value back. So only the fields the save sent are taken from its answer.
 */
function withSavedFields(
  current: PublicProfileSettings | null,
  patch: UpdatePublicProfileRequest,
  saved: PublicProfileSettings,
): PublicProfileSettings {
  // No profile on the page yet (the first claim): the answer is all of it.
  if (current === null) return saved;
  const next = { ...current };
  if (patch.username !== undefined) next.username = saved.username;
  if (patch.enabled !== undefined) next.enabled = saved.enabled;
  if (patch.bio !== undefined) next.bio = saved.bio;
  if (patch.links !== undefined) next.links = saved.links;
  if (patch.showCost !== undefined) next.showCost = saved.showCost;
  if (patch.showHeatmap !== undefined) next.showHeatmap = saved.showHeatmap;
  return next;
}

/**
 * The Public profile page, for the signed-in account. A host can keep this
 * page mounted while the account changes under it, and saves go to whichever
 * account is signed in when they are sent. So the page starts over with the
 * account: nothing typed for one account, saved or waiting to save, carries
 * to the next.
 */
export function PublicProfileSection(
  props: PublicProfileSectionProps,
): JSX.Element {
  const { accountKey } = useSettingsWorkspaceContext();
  return <PublicProfileEditor key={accountKey ?? ''} {...props} />;
}

/**
 * One account's Public profile page: whether a public page exists and what
 * it shows.
 *
 * - **Profile**: Publish profile (needs a username first), Username (claimed
 *   in place, with the live availability check; claiming publishes in one
 *   step), and Edit profile, with the bio, links and featured work always
 *   shown under its row. The public page has no owner editing of its own, so the
 *   content is edited here, in place.
 * - **Shown on your profile**: the savings and heatmap switches, saved as
 *   they change, and the Personal projects switch: this device's choice where
 *   the host has one, otherwise the web's way to remove the list.
 *
 * A save that fails is stated by the row that tried it, in its subtitle
 * (a link's, in its dialog), so the page draws no banner under a box.
 *
 * The name and photo are the Account page's rows; they are not repeated.
 */
function PublicProfileEditor({
  initialSettings,
  awaitingRead = false,
}: PublicProfileSectionProps): JSX.Element {
  const editor = usePublicProfileEditor();
  const slots = useAccountDeviceSlots();
  const catalog = usePersonalCatalog();
  const { blockClassName } = useSettingsPrivacy();
  const [settings, setSettings] = useState<PublicProfileSettings | null>(
    initialSettings,
  );
  // The page's values read again (a change made elsewhere) replace what is
  // shown. Compared by value: the same values in a new object must not undo
  // what a save here answered since.
  const [readSettings, setReadSettings] = useState(initialSettings);
  if (!sameSettings(readSettings, initialSettings)) {
    setReadSettings(initialSettings);
    setSettings(initialSettings);
  }

  const enabled = settings?.enabled ?? false;
  const claimedUsername = settings?.username ?? null;

  // The row whose save failed last; the editor holds why.
  const [failedRow, setFailedRow] = useState<ProfileRow | null>(null);

  // The saves of this page still out. The bio saves beside another row's
  // save, and the editor's own flag clears when the first of the two settles:
  // a switch, the username or a link would then start a second save of a
  // field whose first is still out. They wait for every save instead.
  const [savesOut, setSavesOut] = useState(0);
  const busy = savesOut > 0;

  const apply = async (
    patch: UpdatePublicProfileRequest,
    row: ProfileRow,
  ): Promise<PublicProfileSettings | null> => {
    setFailedRow(null);
    setSavesOut((count) => count + 1);
    try {
      const next = await editor.save(patch);
      if (next) {
        setSettings((current) => withSavedFields(current, patch, next));
      } else {
        setFailedRow(row);
      }
      return next;
    } finally {
      setSavesOut((count) => count - 1);
    }
  };

  const saveFailure = failedRow === null ? null : editor.error;
  const failureFor = (row: ProfileRow): SettingsRowFailure | null =>
    saveFailure === null || failedRow !== row
      ? null
      : {
          message: settingsRowFailureCopy(saveFailure.copy),
          errorSource: 'public-profile-section-editor',
          details: saveFailure.details,
          testId: `public-profile-${row}-error`,
        };
  const publishFailure = failureFor('publish');
  const costFailure = failureFor('cost');
  const heatmapFailure = failureFor('heatmap');

  const content = useProfileContentRows({
    settings,
    busy,
    linksLocked: awaitingRead,
    bioFailure: failureFor('bio'),
    linksFailure: failedRow === 'links' ? saveFailure : null,
    onSave: async (patch, row) => (await apply(patch, row)) !== null,
  });

  const showWebCatalogRow =
    slots === null &&
    catalog.enabled &&
    (catalog.state.kind === 'ready' ||
      catalog.state.kind === 'removed' ||
      // The list could not be read: the row says so.
      catalog.state.kind === 'unknown');
  const showShownSection =
    claimedUsername !== null ||
    (slots !== null ? catalog.enabled : showWebCatalogRow);

  return (
    <div
      className="flex flex-col gap-10"
      data-testid="account-public-profile-section"
    >
      <SettingsRowsSection
        title="Profile"
        dataTestId="public-profile-header-card"
        titleLink={
          claimedUsername !== null && enabled ? (
            // The page's own link out, in the ghost button's look with the
            // arrow that says it leaves Settings.
            <SettingsLink
              href={PROFILE_PUBLIC_PATH(claimedUsername)}
              className={`${buttonClassName({ variant: 'ghost', size: 'compact' })} -mr-3 gap-1.5`}
              data-testid="public-profile-view-link"
            >
              View profile
              <ArrowUpRight size="sm" aria-hidden="true" />
            </SettingsLink>
          ) : undefined
        }
      >
        <SettingsRowsGroup>
          <SettingsRowsRow
            label="Publish profile"
            description={
              publishFailure !== null ? (
                <SettingsRowFailureText failure={publishFailure} />
              ) : claimedUsername === null ? (
                'Claim a username first, then anyone with the link can see your profile.'
              ) : enabled ? (
                'Let anyone with the link see your profile.'
              ) : (
                'Hidden. Nobody can see your profile.'
              )
            }
            dataTestId="public-profile-publish-row"
            control={
              <>
                {publishFailure === null ? null : (
                  <SettingsRowFailureActions failure={publishFailure} />
                )}
                <ToggleSwitch
                  checked={enabled}
                  disabled={busy || claimedUsername === null}
                  label="Publish profile"
                  onChange={(next) => void apply({ enabled: next }, 'publish')}
                  dataTestId="public-profile-enabled-toggle"
                />
              </>
            }
          />
          <UsernameRow
            currentUsername={claimedUsername}
            busy={busy}
            check={editor.checkUsername}
            viewHref={
              claimedUsername !== null && enabled
                ? PROFILE_PUBLIC_PATH(claimedUsername)
                : null
            }
            privacyClassName={blockClassName}
            failure={failureFor('username')}
            onClaim={(username) =>
              void apply(
                claimedUsername === null
                  ? { username, enabled: true }
                  : { username },
                'username',
              )
            }
          />
          {claimedUsername !== null ? content.bioRows : null}
        </SettingsRowsGroup>
      </SettingsRowsSection>
      {claimedUsername !== null ? (
        <SettingsRowsSection title="Links" dataTestId="public-profile-links">
          <SettingsRowsGroup>{content.linkRows}</SettingsRowsGroup>
        </SettingsRowsSection>
      ) : null}

      {showShownSection ? (
        <SettingsRowsSection
          title="Shown on your profile"
          dataTestId="public-profile-shown-section"
        >
          <SettingsRowsGroup>
            {settings !== null && claimedUsername !== null ? (
              <>
                <SettingsRowsRow
                  label={
                    <SettingsMarkLabel
                      mark={<CoinsIcon size="md" className="shrink-0" />}
                      title="Cost & subscription savings"
                      subtitle={
                        costFailure === null ? (
                          'Show cost & subscription savings.'
                        ) : (
                          <SettingsRowFailureText failure={costFailure} />
                        )
                      }
                    />
                  }
                  dataTestId="public-profile-show-cost-row"
                  control={
                    <>
                      {costFailure === null ? null : (
                        <SettingsRowFailureActions failure={costFailure} />
                      )}
                      <ToggleSwitch
                        checked={settings.showCost}
                        disabled={busy}
                        label="Show cost & subscription savings"
                        onChange={(next) =>
                          void apply({ showCost: next }, 'cost')
                        }
                        dataTestId="public-profile-show-cost"
                      />
                    </>
                  }
                />
                <SettingsRowsRow
                  label={
                    <SettingsMarkLabel
                      mark={<Activity size="md" className="shrink-0" />}
                      title="Activity heatmap"
                      subtitle={
                        heatmapFailure === null ? (
                          'Show activity heatmap.'
                        ) : (
                          <SettingsRowFailureText failure={heatmapFailure} />
                        )
                      }
                    />
                  }
                  dataTestId="public-profile-show-heatmap-row"
                  control={
                    <>
                      {heatmapFailure === null ? null : (
                        <SettingsRowFailureActions failure={heatmapFailure} />
                      )}
                      <ToggleSwitch
                        checked={settings.showHeatmap}
                        disabled={busy}
                        label="Show activity heatmap"
                        onChange={(next) =>
                          void apply({ showHeatmap: next }, 'heatmap')
                        }
                        dataTestId="public-profile-show-heatmap"
                      />
                    </>
                  }
                />
              </>
            ) : null}
            {slots !== null ? (
              <slots.PersonalProjectsRow
                shownCount={catalog.shownCount}
                removeFromWeb={catalog.removeFromWeb}
                removeFailure={catalog.removeError}
              />
            ) : (
              <PersonalCatalogCard catalog={catalog} />
            )}
          </SettingsRowsGroup>
        </SettingsRowsSection>
      ) : null}
      {claimedUsername !== null ? (
        <SettingsRowsSection
          title="Featured work"
          dataTestId="public-profile-featured-card"
        >
          <PublishedArtifactsManager />
        </SettingsRowsSection>
      ) : null}
    </div>
  );
}

/** How long typing in the bio rests before it saves. */
const BIO_SAVE_DELAY_MS = 800;

/**
 * The profile's bio and links. Every change saves on its own: the bio a
 * moment after typing stops (or when the field loses focus), a link as soon
 * as it is added or its removal is confirmed. Returns the Bio row for the
 * Profile box and the link rows for the Links box.
 */
function useProfileContentRows({
  settings,
  busy,
  linksLocked,
  bioFailure,
  linksFailure,
  onSave,
}: {
  readonly settings: PublicProfileSettings | null;
  readonly busy: boolean;
  /** The links shown may be out of date, so they cannot change yet. */
  readonly linksLocked: boolean;
  /** The bio did not save: the Bio row says so. */
  readonly bioFailure: SettingsRowFailure | null;
  /** A link did not save: its dialog says so. */
  readonly linksFailure: SettingsFailure | null;
  /** Resolves `true` once saved; `row` is the row the save is for. */
  readonly onSave: (
    patch: ContentPatch,
    row: 'bio' | 'links',
  ) => Promise<boolean>;
}): { readonly bioRows: JSX.Element; readonly linkRows: JSX.Element } {
  const baseline = draftFromSettings(settings);
  // True from the bio's save going out until the field's text is saved.
  const [bioSaving, setBioSaving] = useState(false);
  const [bio, setBio] = useFollowingDraft(baseline.bio, bioSaving);
  // Counts the person's edits of the bio.
  const bioEditRef = useRef(0);
  // The bio whose save failed last, and the edit it was tried at. Only that
  // attempt is not sent again by itself (the pause that ends after a blur's
  // save failed, a blur with nothing typed since). Any later edit, a save
  // that succeeds or a changed saved bio lets the same text save.
  const failedBioRef = useRef<{ text: string; edit: number } | null>(null);
  // The bio a save is out for, and newer text that asked to save meanwhile.
  const savingBioRef = useRef<string | null>(null);
  const queuedBioRef = useRef<string | null>(null);
  const saveRef = useRef(onSave);
  const savedBioRef = useRef(baseline.bio);
  const bioRef = useRef(bio);
  useEffect(() => {
    saveRef.current = onSave;
    // A failed save was tried against the bio saved then.
    if (savedBioRef.current !== baseline.bio) failedBioRef.current = null;
    savedBioRef.current = baseline.bio;
    bioRef.current = bio;
  });
  // False once the page is gone (closed, or started over for another
  // account): a save sent later would go to whoever is signed in by then.
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
    };
  }, []);

  const saveBio = useCallback((next: string): void => {
    if (!mountedRef.current) return;
    // One save at a time, so the last text typed is the last one saved:
    // text newer than the bio being saved goes out when that save settles.
    if (savingBioRef.current !== null) {
      queuedBioRef.current = next === savingBioRef.current ? null : next;
      return;
    }
    void (async (): Promise<void> => {
      let text: string | null = next;
      while (text !== null) {
        if (text === savedBioRef.current) break;
        const edit = bioEditRef.current;
        const failed = failedBioRef.current;
        if (failed !== null && failed.text === text && failed.edit === edit) {
          break;
        }
        savingBioRef.current = text;
        setBioSaving(true);
        // A save that throws counts as failed, so later text still saves.
        const saved = await saveRef
          .current({ bio: text || null }, 'bio')
          .catch(() => false);
        savingBioRef.current = null;
        // Edits made while it was out are later edits: they can save its text.
        failedBioRef.current = saved ? null : { text, edit };
        // Known here before the page draws the answer.
        if (saved) savedBioRef.current = text;
        const queued = queuedBioRef.current;
        queuedBioRef.current = null;
        // Text that waited behind this save is dropped with the page.
        if (!mountedRef.current) break;
        // Text typed since is waiting out its pause: it saves from there,
        // and the answer just received must not replace it meanwhile.
        if (saved && queued === null && bioRef.current !== text) return;
        text = queued;
      }
      setBioSaving(false);
    })();
  }, []);

  useEffect(() => {
    const id = window.setTimeout(() => saveBio(bio), BIO_SAVE_DELAY_MS);
    return (): void => window.clearTimeout(id);
  }, [bio, saveBio]);

  const bioRows = (
    <SettingsRowsRow
      label="Bio"
      align="top"
      htmlFor="public-profile-bio"
      description={
        bioFailure === null ? undefined : (
          <SettingsRowFailureText failure={bioFailure} />
        )
      }
      dataTestId="public-profile-bio-row"
      control={
        <div className={`${SETTINGS_CONTROL_WIDTH_CLASS.wide} max-w-full`}>
          <TextArea
            id="public-profile-bio"
            density="settings"
            value={bio}
            onChange={(e) => {
              bioEditRef.current += 1;
              setBio(e.target.value.slice(0, PUBLIC_PROFILE_BIO_MAX_LENGTH));
            }}
            onBlur={() => saveBio(bio)}
            rows={2}
            // The whole bio shows as it is typed, instead of two lines and
            // a scrollbar.
            autoGrow
            placeholder="Tell people what you build."
            data-testid="public-profile-bio-input"
          />
        </div>
      }
    />
  );
  const linkRows = (
    <SocialLinksField
      links={baseline.links}
      busy={busy}
      locked={linksLocked}
      failure={linksFailure}
      onChange={(links) => onSave({ links }, 'links')}
    />
  );
  return { bioRows, linkRows };
}

interface UsernameRowProps {
  currentUsername: string | null;
  busy: boolean;
  check: ReturnType<typeof usePublicProfileEditor>['checkUsername'];
  onClaim: (username: string) => void;
  /** The public page, while it is published. */
  viewHref: string | null;
  privacyClassName: string;
  /** Claiming or renaming did not save. */
  failure: SettingsRowFailure | null;
}

type RemoteResult = {
  username: string;
  status: 'available' | UsernameUnavailableReason;
};

/**
 * The Username row: the handle in a field, checked as you type. A free,
 * valid handle shows Claim (or Save, to rename) beside the field; Enter
 * does the same and Escape puts the current handle back.
 */
function UsernameRow({
  currentUsername,
  busy,
  check,
  onClaim,
  viewHref,
  privacyClassName,
  failure,
}: UsernameRowProps): JSX.Element {
  const [value, setValue] = useFollowingDraft(currentUsername ?? '');
  // Only the async network result lives in state (set inside the debounce
  // callback); everything else is derived during render so the effect never
  // calls setState synchronously.
  const [remote, setRemote] = useState<RemoteResult | null>(null);

  const clientValidation = useMemo(
    () => validatePublicUsername(value),
    [value],
  );
  const isCurrent = value === (currentUsername ?? '');
  const isCandidate = !isCurrent && value.length > 0 && clientValidation.ok;

  useEffect(() => {
    if (!isCandidate) {
      return;
    }
    const id = window.setTimeout(() => {
      void check(value).then((result) => {
        if (!result) {
          return;
        }
        setRemote({
          username: value,
          status: result.available ? 'available' : (result.reason ?? 'invalid'),
        });
      });
    }, 400);
    return (): void => window.clearTimeout(id);
  }, [value, isCandidate, check]);

  const availability:
    | 'unknown'
    | 'checking'
    | 'available'
    | UsernameUnavailableReason =
    isCurrent || value.length === 0
      ? 'unknown'
      : !clientValidation.ok
        ? clientValidation.error === 'reserved'
          ? 'reserved'
          : 'invalid'
        : remote && remote.username === value
          ? remote.status
          : 'checking';

  const canClaim =
    !busy && !isCurrent && availability === 'available' && clientValidation.ok;

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (canClaim) onClaim(value);
  };

  // A failed claim shows until the handle is edited into something the
  // field itself has to answer for (checking, or not allowed).
  const shownFailure =
    failure !== null &&
    (availability === 'unknown' || availability === 'available')
      ? failure
      : null;
  const description =
    shownFailure !== null ? (
      <SettingsRowFailureText failure={shownFailure} />
    ) : availability === 'checking' ? (
      'Checking availability…'
    ) : availability === 'available' ? (
      <span className="flex items-center gap-1 fg-success">
        <Check size={13} aria-hidden="true" />
        Available
      </span>
    ) : availability !== 'unknown' ? (
      <FieldError id="public-profile-username-error">
        {USERNAME_HINT[availability]}
      </FieldError>
    ) : viewHref !== null ? (
      'Your profile is at this address.'
    ) : (
      USERNAME_DESCRIPTION
    );

  return (
    <SettingsRowsRow
      label="Username"
      htmlFor="public-profile-username"
      description={description}
      dataTestId="public-profile-username-row"
      control={
        <form className="flex items-center gap-2" onSubmit={submit}>
          {shownFailure === null ? null : (
            <SettingsRowFailureActions failure={shownFailure} />
          )}
          {canClaim ? (
            <Button
              type="submit"
              size="compact"
              data-testid="public-profile-username-claim"
            >
              {currentUsername === null ? 'Claim' : 'Save'}
            </Button>
          ) : null}
          <div
            className={withPrivacyClass(
              SETTINGS_CONTROL_WIDTH_CLASS.wide,
              privacyClassName,
            )}
          >
            {/* The "@" is a fixed prefix inside the field edge. */}
            <TextInput
              id="public-profile-username"
              density="settings"
              leading="@"
              type="text"
              placeholder="username"
              value={value}
              onChange={(e) => setValue(e.target.value.toLowerCase())}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setValue(currentUsername ?? '');
              }}
              maxLength={40}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={
                availability === 'invalid' ||
                availability === 'reserved' ||
                availability === 'taken'
              }
              {...(availability !== 'unknown' &&
              availability !== 'checking' &&
              availability !== 'available'
                ? { 'aria-describedby': 'public-profile-username-error' }
                : {})}
              data-testid="public-profile-username-input"
            />
          </div>
        </form>
      }
    />
  );
}

interface SocialLinksFieldProps {
  links: SocialLink[];
  /** A save is running: the dialogs' actions wait for it. */
  busy: boolean;
  /**
   * `links` may be out of date (an earlier visit's copy). Every change saves
   * the whole list, so none can start until the current list is shown.
   */
  locked: boolean;
  /** Why the last save of the links failed, or `null`. */
  failure: SettingsFailure | null;
  /** Saves the new list. Resolves `true` once saved. */
  onChange: (links: SocialLink[]) => Promise<boolean>;
}

/**
 * The link rows of the profile box: one per link, then the row that adds
 * one. Add and remove update the parent form's draft directly.
 */
function SocialLinksField({
  links,
  busy,
  locked,
  failure,
  onChange,
}: SocialLinksFieldProps): JSX.Element {
  const usedPlatforms = new Set(links.map((l) => l.platform));
  const availablePlatforms = PROFILE_SOCIAL_PLATFORMS.filter(
    (p) => !usedPlatforms.has(p),
  );
  const [platform, setPlatform] = useState<ProfileSocialPlatform | ''>('');
  const [url, setUrl] = useState('');
  const [adding, setAdding] = useState(false);
  const [removeAsked, setRemoveAsked] = useState<SocialLink | null>(null);
  // The link the open Remove dialog asks about, while it is still on the
  // profile as the dialog's row showed it. Fresh profile data can replace a
  // site's address under an open dialog; the dialog then closes, so a
  // confirm never removes an address the person did not see.
  const removing =
    removeAsked === null
      ? null
      : (links.find(
          (l) =>
            l.platform === removeAsked.platform && l.url === removeAsked.url,
        ) ?? null);
  // The open dialog's own attempt failed, so it shows why; a dialog opened
  // later starts clean.
  const [attemptFailed, setAttemptFailed] = useState(false);
  const dialogFailure = attemptFailed ? failure : null;
  const { blockClassName } = useSettingsPrivacy();

  const closeDialog = (): void => {
    setAdding(false);
    setAttemptFailed(false);
    setUrl('');
    setPlatform('');
  };

  const addLink = async (): Promise<void> => {
    if (
      locked ||
      !platform ||
      !url ||
      links.length >= PUBLIC_PROFILE_MAX_LINKS
    ) {
      return;
    }
    // The dialog stays open if the save fails, with what was typed.
    if (await onChange([...links, { platform, url }])) closeDialog();
    else setAttemptFailed(true);
  };

  const removeLink = async (link: SocialLink): Promise<void> => {
    // The rows cannot open this dialog while locked; a dialog left open
    // across the lock still sends nothing.
    if (locked) return;
    if (await onChange(links.filter((l) => l !== link))) {
      setAttemptFailed(false);
      setRemoveAsked(null);
    } else {
      setAttemptFailed(true);
    }
  };

  return (
    <>
      {/* One row per link: the platform, its address, and Remove. */}
      {links.map((link) => {
        const meta = platformMeta(link.platform);
        const Icon = meta.icon;
        return (
          <SettingsListItemRow
            key={link.platform}
            label={
              <SettingsMarkLabel
                mark={<Icon size="md" aria-hidden="true" />}
                title={meta.label}
                subtitle={
                  // The address names the person's account on that site. A
                  // blocked element keeps none of its attributes, so the
                  // title is hidden with the text.
                  <span
                    className={withPrivacyClass(
                      'block truncate',
                      blockClassName,
                    )}
                    title={link.url}
                  >
                    {link.url}
                  </span>
                }
              />
            }
            dataTestId={`public-profile-link-${link.platform}`}
            removeLabel={`Remove ${meta.label} link`}
            removeDisabled={locked}
            onRemove={() => {
              setAttemptFailed(false);
              setRemoveAsked(link);
            }}
          />
        );
      })}
      {links.length < PUBLIC_PROFILE_MAX_LINKS &&
      availablePlatforms.length > 0 ? (
        <SettingsAddRow
          label="Add link"
          disabled={locked}
          onClick={() => setAdding(true)}
          data-testid="public-profile-link-add"
        />
      ) : null}
      {adding ? (
        <DialogModal
          title="Add a link"
          maxWidth="sm"
          closeOnBackdrop
          onClose={closeDialog}
          footer={
            <>
              <Button size="compact" onClick={closeDialog}>
                Cancel
              </Button>
              <Button
                size="compact"
                variant="primary"
                onClick={() => void addLink()}
                disabled={!platform || !url || busy || locked}
                data-testid="public-profile-link-add-confirm"
              >
                Add link
              </Button>
            </>
          }
        >
          <div className="flex flex-col gap-4">
            <ErrorBanner
              errorSource="public-profile-section-editor"
              className=""
              error={dialogFailure?.copy}
              details={dialogFailure?.details}
            />
            <FormField label="Site">
              {(control) => (
                <SettingsSelect
                  {...control}
                  width="fill"
                  value={platform || null}
                  placeholder="Choose a site"
                  onValueChange={(next) => {
                    setPlatform(
                      PROFILE_SOCIAL_PLATFORMS.find((p) => p === next) ?? '',
                    );
                  }}
                  options={availablePlatforms.map((p) => ({
                    value: p,
                    label: platformMeta(p).label,
                  }))}
                />
              )}
            </FormField>
            <FormField label="Address">
              {(control) => (
                <TextInput
                  {...control}
                  density="settings"
                  type="url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://…"
                />
              )}
            </FormField>
          </div>
        </DialogModal>
      ) : null}
      {removing ? (
        <ConfirmDialog
          title={`Remove your ${platformMeta(removing.platform).label} link?`}
          message={
            <div className="flex flex-col gap-3">
              <p>It comes off your public profile right away.</p>
              <ErrorBanner
                errorSource="public-profile-section-editor"
                className=""
                error={dialogFailure?.copy}
                details={dialogFailure?.details}
              />
            </div>
          }
          confirmLabel="Remove"
          busyLabel="Removing…"
          busy={busy}
          destructive
          dataTestId="public-profile-link-remove-dialog"
          onCancel={() => {
            setAttemptFailed(false);
            setRemoveAsked(null);
          }}
          onConfirm={() => void removeLink(removing)}
        />
      ) : null}
    </>
  );
}
