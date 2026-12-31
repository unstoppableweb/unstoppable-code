'use client';

import {
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type JSX,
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
import { AccountProfileHeaderLayout } from './account-profile-header';
import { AccountProfileSkeleton } from './account-page-skeleton';
import { withPrivacyClass } from './privacy-class';
import { useFollowingDraft } from './use-following-draft';

const AVATAR_INPUT_ACCEPT = ALLOWED_AVATAR_MIME_TYPES.join(',');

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
  initialName: string;
  initialImage: string | null;
  email: string;
}

export function AccountPanel({
  initialName,
  initialImage,
  email,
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
        after={slots !== null ? <slots.SwitchAccountRow /> : undefined}
      />
    </SettingsRowsSection>
  );
}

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
      <AccountProfileSkeleton />
    </DelayedLoadingPlaceholder>
  );
}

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
  email?: string;
  after?: JSX.Element;
}

export function ProfileSection({
  initialName,
  initialImage,
  email,
  after,
}: ProfileSectionProps): JSX.Element {
  const [name, setName] = useState(initialName);
  const [image, setImage] = useState<string | null>(initialImage);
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
  const [draft, setDraft] = useFollowingDraft(name);
  const editor = useProfileEditor();
  const { blockClassName } = useSettingsPrivacy();
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelNameRef = useRef(false);

  const handlePick = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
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
        <AccountProfileHeaderLayout
          avatar={<MemberAvatar name={name} image={image} size="2xl" />}
          avatarEdit={
            <>
              <AvatarEditMenu
                trigger="icon"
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
          onNameSubmit={handleNameSubmit}
          nameInput={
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
          }
          email={email}
          after={after}
        />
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
