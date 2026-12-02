'use client';

import {
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type JSX,
  type CSSProperties,
} from 'react';
import {
  Button,
  DelayedLoadingPlaceholder,
  DetailMoreMenuRows,
  focusMenuTrigger,
  Menu,
  MENU_GAP,
  ErrorBanner,
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  SettingsRowsValue,
  Skeleton,
  TextInput,
} from '@canopy/ui-shared/components';
import {
  ALLOWED_AVATAR_MIME_TYPES,
  PROFILE_NAME_MAX_LENGTH,
  PROFILE_NAME_MIN_LENGTH,
} from '@canopy/protocol/settings/account';
import { useSettingsPrivacy } from '../host';
import { MemberAvatar } from '../organization/MemberAvatar';
import { ImagePlus, Pencil, Trash2 } from '@canopy/ui-shared/icons/AppIcons';
import { useProfileEditor } from '../organization/profile/use-profile-editor';
import { useAccountDeviceSlots } from './account-device-slots';
import type {
  AccountIdentityData,
  AccountPageDataLoad,
} from './account-page-data';
import { withPrivacyClass } from './privacy-class';
import { useFollowingDraft } from './use-following-draft';

const AVATAR_INPUT_ACCEPT = ALLOWED_AVATAR_MIME_TYPES.join(',');

/**
 * Hides a circle of the avatar under the 28px edit button, which sits 8px
 * out from the avatar's top right corner: its center is 6px in from each
 * edge, and the cut is the button's 14px radius plus a 3px gap.
 */
const AVATAR_CUTOUT_STYLE: CSSProperties = {
  maskImage:
    'radial-gradient(circle 17px at calc(100% - 6px) 6px, transparent 16.5px, black 17px)',
};

/**
 * The photo's one control: a button that opens a menu to upload a new photo
 * or, when one is set, remove it, so Remove never sits as a second button
 * beside the avatar (Daniil, 2026-11-30). With no photo set the menu would
 * hold one item, so the button opens the file picker directly.
 */
function AvatarEditMenu({
  hasImage,
  busy,
  onUpload,
  onRemove,
  trigger,
}: {
  readonly hasImage: boolean;
  readonly busy: boolean;
  readonly onUpload: () => void;
  readonly onRemove: () => void;
  /** `icon`: the pencil set into the avatar's corner; `text`: a Change button. */
  readonly trigger: 'icon' | 'text';
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const menuId = useId();
  return (
    <>
      <span ref={anchorRef} className="inline-flex">
        <Button
          size="compact"
          iconOnly={trigger === 'icon'}
          variant="secondary"
          onClick={() => {
            if (hasImage) setOpen((current) => !current);
            else onUpload();
          }}
          disabled={busy}
          aria-label="Change profile photo"
          {...(hasImage
            ? {
                'aria-haspopup': 'menu' as const,
                'aria-expanded': open,
                'aria-controls': open ? menuId : undefined,
              }
            : {})}
          data-testid="profile-avatar-edit"
        >
          {trigger === 'icon' ? <Pencil size={14} /> : 'Change'}
        </Button>
      </span>
      {hasImage ? (
        <Menu
          id={menuId}
          open={open}
          onOpenChange={setOpen}
          anchorRef={anchorRef}
          // The header's pencil sits over the name: its menu opens upward,
          // into the space over the avatar, so it never covers the name.
          placement={trigger === 'icon' ? 'top-left' : 'bottom-left'}
          gap={MENU_GAP}
          interaction="menu"
          aria-label="Profile photo"
          data-testid="profile-avatar-menu"
          className="min-w-44 max-w-64"
        >
          <DetailMoreMenuRows
            items={[
              {
                id: 'upload',
                label: 'Upload new photo',
                icon: <ImagePlus size={16} aria-hidden />,
                testId: 'profile-avatar-upload',
                onSelect: onUpload,
              },
              {
                id: 'remove',
                label: 'Remove photo',
                icon: <Trash2 size={16} aria-hidden />,
                testId: 'profile-avatar-remove',
                destructive: true,
                onSelect: onRemove,
              },
            ]}
            onClose={(): void => {
              setOpen(false);
              focusMenuTrigger(anchorRef.current);
            }}
          />
        </Menu>
      ) : null}
    </>
  );
}

export interface AccountPanelProps {
  /** Signed-in user's current display name (server session). */
  initialName: string;
  /** Signed-in user's current avatar URL, or `null` for initials. */
  initialImage: string | null;
  /** Signed-in user's sign-in email, shown read-only. */
  email: string;
  /**
   * Show the host's device row (Switch account). Off for the loading
   * skeleton's sample rows, which must not start the device's own reads.
   */
  deviceRows?: boolean;
}

/**
 * The Account page's Profile section: the signed-in person shown large
 * (photo, name, email) above the Name row, then this device's "Switch
 * account" row where the host has one. The account's role
 * is an organization fact with nothing to set, so it is not shown here.
 */
export function AccountPanel({
  initialName,
  initialImage,
  email,
  deviceRows = true,
}: AccountPanelProps): JSX.Element {
  const slots = useAccountDeviceSlots();
  return (
    <SettingsRowsSection
      ariaLabel="Profile"
      dataTestId="account-profile-section"
    >
      <ProfileSection
        initialName={initialName}
        initialImage={initialImage}
        email={email}
        after={
          slots !== null && deviceRows ? <slots.SwitchAccountRow /> : undefined
        }
      />
    </SettingsRowsSection>
  );
}

const SAMPLE_IDENTITY: AccountIdentityData = {
  initialName: 'Your name',
  initialImage: null,
  role: 'USER',
  email: 'name@example.com',
};

/**
 * The Profile section for a route that reads the identity itself (Security):
 * the sample rows under a skeleton while it loads, the load failure with
 * Try again, then the section.
 */
export function AccountProfileSection({
  identity,
}: {
  readonly identity: AccountPageDataLoad<AccountIdentityData>;
}): JSX.Element {
  if (identity.status === 'ready') {
    return (
      <AccountPanel
        initialName={identity.data.initialName}
        initialImage={identity.data.initialImage}
        email={identity.data.email}
      />
    );
  }
  if (identity.status === 'error') {
    return (
      <SettingsRowsSection title="Profile" dataTestId="account-profile-section">
        <ErrorBanner
          errorSource="account-profile-section"
          className=""
          error={identity.error.copy}
          details={identity.error.details}
          onRetry={identity.retry}
        />
      </SettingsRowsSection>
    );
  }
  return (
    <DelayedLoadingPlaceholder>
      <Skeleton loading label="Loading your profile">
        <AccountPanel
          initialName={SAMPLE_IDENTITY.initialName}
          initialImage={SAMPLE_IDENTITY.initialImage}
          email={SAMPLE_IDENTITY.email}
          deviceRows={false}
        />
      </Skeleton>
    </DelayedLoadingPlaceholder>
  );
}

/**
 * The read-only Email row: the address the user signs in with. How they sign
 * in is the Sign-in section's.
 */
export function AccountBasicsSection({
  email,
}: {
  email: string;
}): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  return (
    <SettingsRowsRow
      label="Email"
      fact
      dataTestId="account-basics-section"
      control={
        <span className={withPrivacyClass('min-w-0', blockClassName)}>
          <SettingsRowsValue dataTestId="account-email">
            {email}
          </SettingsRowsValue>
        </span>
      }
    />
  );
}

interface ProfileSectionProps {
  initialName: string;
  initialImage: string | null;
  /**
   * The sign-in email. When given, the section opens with the person shown
   * large and centered (photo with an edit button on its corner, a name you
   * edit in place, email) in place of the Photo and Name rows.
   */
  email?: string;
  /** Rows after Photo and Name in the same group. */
  after?: JSX.Element;
}

/**
 * The owner-editable Photo and Name rows, sharing the upload/commit/PATCH
 * transport ({@link useProfileEditor}) with the member profile header. Edits
 * update the rows at once and propagate site-wide on the next navigation.
 */
export function ProfileSection({
  initialName,
  initialImage,
  email,
  after,
}: ProfileSectionProps): JSX.Element {
  const [name, setName] = useState(initialName);
  const [image, setImage] = useState<string | null>(initialImage);
  // A host can paint this from the data it last read, then read again: the
  // name and photo read again (changed elsewhere) replace what is shown.
  // Compared with the last values read, not with what is shown: the same
  // values in a new render must not undo what a save here answered since.
  const [readName, setReadName] = useState(initialName);
  if (readName !== initialName) {
    setReadName(initialName);
    setName(initialName);
  }
  const [readImage, setReadImage] = useState(initialImage);
  if (readImage !== initialImage) {
    setReadImage(initialImage);
    setImage(initialImage);
  }
  // A name being typed is kept; untouched text follows the saved name.
  const [draft, setDraft] = useFollowingDraft(name);
  const editor = useProfileEditor();
  const { blockClassName } = useSettingsPrivacy();
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelNameRef = useRef(false);

  const handlePick = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    // Reset so re-picking the same file re-triggers `onChange`.
    event.target.value = '';
    if (!file) return;
    void editor.uploadAvatar(file).then((url) => {
      if (url) setImage(url);
    });
  };

  const handleRemove = (): void => {
    void editor.removeAvatar().then((ok) => {
      if (ok) setImage(null);
    });
  };

  const saveName = (): void => {
    const trimmed = draft.trim();
    if (
      trimmed.length < PROFILE_NAME_MIN_LENGTH ||
      trimmed.length > PROFILE_NAME_MAX_LENGTH
    ) {
      setDraft(name);
      return;
    }
    if (trimmed === name || editor.busy) return;
    void editor.updateName(trimmed).then((saved) => {
      if (saved) {
        setName(saved);
        setDraft(saved);
      }
    });
  };

  const handleNameSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    saveName();
  };

  return (
    <>
      {email !== undefined ? (
        <div
          className="flex flex-col items-center gap-2 pb-2 pt-8 text-center"
          data-testid="account-profile-header"
        >
          {/* The padding sets the name 12px under the avatar. */}
          <div className="relative pb-1">
            {/* The edit button's shape, plus a 3px gap, is cut out of the
                avatar, so the button reads as set into its corner. */}
            <span className="block" style={AVATAR_CUTOUT_STYLE}>
              <MemberAvatar name={name} image={image} size="2xl" />
            </span>
            <span className="absolute -right-2 -top-2">
              <AvatarEditMenu
                trigger="icon"
                hasImage={image !== null && image !== ''}
                busy={editor.busy}
                onUpload={() => inputRef.current?.click()}
                onRemove={handleRemove}
              />
            </span>
            <input
              ref={inputRef}
              type="file"
              accept={AVATAR_INPUT_ACCEPT}
              className="sr-only"
              data-testid="profile-avatar-input"
              onChange={handlePick}
            />
          </div>
          <div className="flex w-full min-w-0 flex-col items-center">
            <form
              className={withPrivacyClass('flex max-w-full', blockClassName)}
              onSubmit={handleNameSubmit}
            >
              <TextInput
                id="profile-name-input"
                inPlace
                align="center"
                required
                aria-label="Name"
                maxLength={PROFILE_NAME_MAX_LENGTH}
                value={draft}
                disabled={editor.busy}
                onChange={(event) => setDraft(event.target.value)}
                onFocus={editor.clearError}
                onKeyDown={(event) => {
                  if (event.key !== 'Escape') return;
                  // Leaving the field saves; Escape leaves without saving.
                  cancelNameRef.current = true;
                  event.currentTarget.blur();
                }}
                onBlur={() => {
                  if (cancelNameRef.current) {
                    cancelNameRef.current = false;
                    setDraft(name);
                    return;
                  }
                  saveName();
                }}
                data-testid="profile-name-input"
              />
            </form>
            <span
              // `max-w-full`: a centred line that never wraps is as wide as
              // its text, so a long address ran out of the page both ways.
              className={withPrivacyClass(
                'max-w-full truncate text-s fg-secondary',
                blockClassName,
              )}
              title={email}
              data-testid="account-email"
            >
              {email}
            </span>
          </div>
          <div className="flex w-full flex-col items-center gap-2 pt-3">
            {after}
          </div>
        </div>
      ) : null}
      {email !== undefined ? null : (
        <SettingsRowsGroup dataTestId="account-profile-rows">
          <SettingsRowsRow
            label="Photo"
            description="PNG, JPEG or GIF, shown wherever your name appears."
            dataTestId="account-photo-row"
            control={
              <>
                <MemberAvatar name={name} image={image} size="lg" />
                <AvatarEditMenu
                  trigger="text"
                  hasImage={image !== null && image !== ''}
                  busy={editor.busy}
                  onUpload={() => inputRef.current?.click()}
                  onRemove={handleRemove}
                />
                <input
                  ref={inputRef}
                  type="file"
                  accept={AVATAR_INPUT_ACCEPT}
                  className="sr-only"
                  data-testid="profile-avatar-input"
                  onChange={handlePick}
                />
              </>
            }
          />
          <SettingsRowsRow
            label="Name"
            htmlFor="profile-name-input"
            description="How you appear on your profile and in organizations."
            dataTestId="account-name-row"
            control={
              <form
                className={withPrivacyClass('w-52 shrink-0', blockClassName)}
                onSubmit={handleNameSubmit}
              >
                <TextInput
                  id="profile-name-input"
                  density="settings"
                  required
                  maxLength={PROFILE_NAME_MAX_LENGTH}
                  value={draft}
                  disabled={editor.busy}
                  onChange={(event) => setDraft(event.target.value)}
                  onFocus={editor.clearError}
                  onBlur={saveName}
                  data-testid="profile-name-input"
                />
              </form>
            }
          />
          {after}
        </SettingsRowsGroup>
      )}
      {editor.error ? (
        <ErrorBanner
          errorSource="profile-section-editor"
          className=""
          error={editor.error.copy}
          {...(editor.error.details !== undefined
            ? { details: editor.error.details }
            : {})}
        />
      ) : null}
    </>
  );
}
