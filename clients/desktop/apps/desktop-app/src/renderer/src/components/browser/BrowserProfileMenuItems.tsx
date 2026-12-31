import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import {
  BrowserProfileDot,
  MenuDivider,
  MenuItem,
  MenuItemIcon,
  MenuLabel,
  Notice,
} from '@canopy/ui-shared/components';
import { CheckIcon, SettingsIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  AUTOCAPTURE_IGNORE_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import type { BrowserSessionSnapshot } from '@canopy/desktop-shared/types';
import type {
  BrowserProfileRecord,
  BrowserProfileSelection,
  BrowserTaskSlot,
} from '@canopy/protocol/browser-profiles';
import {
  browserProfileDisplayName,
  collidingProfileNames,
  compareProfileNames,
  profileNameQualifier,
  TASK_ONLY_PROFILE_LABEL,
  UNAVAILABLE_PROFILE_LABEL,
} from '@/lib/browserProfileNames';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import { useNavigationStore } from '@/stores/navigationStore';

interface BrowserProfileMenuItemsProps {
  readonly snapshot: BrowserSessionSnapshot;
  readonly switching: boolean;
  readonly onSwitch: (selection: BrowserProfileSelection) => void;
  readonly onLateDefaultFailure: (failure: InlineFailure | null) => void;
  readonly onDone: () => void;
}

interface SharedRow {
  readonly profileId: string;
  readonly name: string;
  readonly color?: string | undefined;
  readonly qualifier?: string | undefined;
}

function sameSelection(
  a: BrowserProfileSelection,
  b: BrowserProfileSelection,
): boolean {
  return a.kind === 'named'
    ? b.kind === 'named' && a.profileId === b.profileId
    : b.kind === 'task';
}

export function BrowserProfileMenuItems({
  snapshot,
  switching,
  onSwitch,
  onLateDefaultFailure,
  onDone,
}: BrowserProfileMenuItemsProps): JSX.Element {
  const { projectId, worktreeId } = snapshot;
  const [profiles, setProfiles] = useState<readonly BrowserProfileRecord[]>();
  const [slot, setSlot] = useState<BrowserTaskSlot>();
  const [openedDefault, setOpenedDefault] = useState<BrowserProfileSelection>();
  const [failure, setFailure] = useState<string>();
  const [savingDefault, setSavingDefault] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let canceled = false;
    window.api.browser.profiles
      .list({ named: true })
      .then((page) => {
        if (!canceled)
          setProfiles([...page.profiles].sort(compareProfileNames));
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (!canceled) setFailure("Couldn't load your shared profiles.");
      });
    window.api.browser.profiles
      .context({ projectId, worktreeId })
      .then((context) => {
        if (canceled) return;
        setSlot(context);
        setOpenedDefault(context.defaultSelection);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
      });
    return (): void => {
      canceled = true;
    };
  }, [projectId, worktreeId]);

  const current: BrowserProfileSelection =
    snapshot.profile?.selection.kind === 'named'
      ? { kind: 'named', profileId: snapshot.profile.resolvedProfileId }
      : { kind: 'task' };
  const colliding = collidingProfileNames(profiles ?? []);
  const currentIsMissing =
    profiles !== undefined &&
    current.kind === 'named' &&
    !profiles.some((profile) => profile.profileId === current.profileId);

  const choose = (selection: BrowserProfileSelection): void => {
    onDone();
    if (!sameSelection(selection, current)) onSwitch(selection);
  };

  const isDefault =
    slot !== undefined && sameSelection(slot.defaultSelection, current);
  const offersDefault =
    openedDefault !== undefined &&
    !currentIsMissing &&
    (current.kind === 'named' || openedDefault.kind === 'named');
  const cannotUntick =
    isDefault &&
    current.kind === 'task' &&
    openedDefault?.kind === 'named' &&
    profiles !== undefined &&
    !profiles.some((profile) => profile.profileId === openedDefault.profileId);
  const toggleDefault = (): void => {
    if (!slot || !openedDefault || savingDefault || cannotUntick) return;
    const unticked: BrowserProfileSelection =
      current.kind === 'task' ? openedDefault : { kind: 'task' };
    setSavingDefault(true);
    setFailure(undefined);
    onLateDefaultFailure(null);
    window.api.browser.profiles
      .setDefault({
        projectId,
        worktreeId,
        operationId: crypto.randomUUID(),
        incarnationId: slot.incarnationId,
        expectedMetadataRevision: slot.metadataRevision,
        selection: isDefault ? unticked : current,
      })
      .then(setSlot)
      .catch((error: unknown) => {
        const message = "Couldn't change the profile for new tabs.";
        if (mounted.current) {
          reportClientAppError(error);
          setFailure(message);
          return;
        }
        const appError = toAppError(resolveClientAppError(error));
        onLateDefaultFailure(
          appError ? inlineFailure(appError, message) : { error: message },
        );
      })
      .finally(() => setSavingDefault(false));
  };

  const check = (checked: boolean): JSX.Element => (
    <MenuItemIcon tone="secondary">
      {checked ? <CheckIcon /> : null}
    </MenuItemIcon>
  );
  const currentRow: SharedRow[] =
    current.kind === 'named'
      ? [
          {
            profileId: current.profileId,
            name: currentIsMissing
              ? UNAVAILABLE_PROFILE_LABEL
              : browserProfileDisplayName(snapshot),
            color: snapshot.profileInfo?.color,
          },
        ]
      : [];
  const sharedRows: SharedRow[] = [
    ...(profiles === undefined || currentIsMissing ? currentRow : []),
    ...(profiles ?? []).map((profile) => ({
      profileId: profile.profileId,
      name: profile.displayName,
      color: profile.color,
      qualifier: profileNameQualifier(profile, colliding),
    })),
  ];
  const sharedRow = (row: SharedRow): JSX.Element => {
    const selection: BrowserProfileSelection = {
      kind: 'named',
      profileId: row.profileId,
    };
    const checked = sameSelection(selection, current);
    return (
      <PrivateRow key={row.profileId}>
        <MenuItem
          role="menuitemradio"
          aria-checked={checked}
          disabled={switching}
          data-testid={`browser-profile-option-${row.profileId}`}
          onClick={(): void => choose(selection)}
        >
          {check(checked)}
          <BrowserProfileDot {...(row.color ? { color: row.color } : {})} />
          <span className={`min-w-0 flex-1 truncate ${REPLAY_MASK_CLASS}`}>
            {row.name}
          </span>
          {row.qualifier ? (
            <span className={`shrink-0 fg-tertiary ${REPLAY_MASK_CLASS}`}>
              {row.qualifier}
            </span>
          ) : null}
        </MenuItem>
      </PrivateRow>
    );
  };

  return (
    <>
      <MenuLabel>Logins for this tab</MenuLabel>
      <p className="px-2 pb-1 text-xs text-pretty fg-tertiary">
        Switching reloads the page. Unsaved changes may be lost.
      </p>
      <MenuItem
        role="menuitemradio"
        aria-checked={current.kind === 'task'}
        multiline
        disabled={switching}
        data-testid="browser-profile-option-task"
        onClick={(): void => choose({ kind: 'task' })}
      >
        {check(current.kind === 'task')}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate">{TASK_ONLY_PROFILE_LABEL}</span>
          <span className="truncate text-xs fg-tertiary">
            {"Other tasks can't use them"}
          </span>
        </span>
      </MenuItem>
      {sharedRows.length > 0 ? (
        <>
          <MenuDivider />
          <MenuLabel>Shared across tasks</MenuLabel>
          {sharedRows.map(sharedRow)}
        </>
      ) : null}
      <MenuDivider />
      {offersDefault ? (
        <MenuItem
          role="menuitemcheckbox"
          aria-checked={isDefault}
          aria-busy={savingDefault}
          aria-disabled={cannotUntick || undefined}
          data-testid="browser-profile-new-tabs"
          onClick={(event): void => {
            event.preventDefault();
            toggleDefault();
          }}
        >
          {check(isDefault)}
          <span className="min-w-0 flex-1 truncate">
            Use for new tabs in this task
          </span>
        </MenuItem>
      ) : null}
      <MenuItem
        data-testid="browser-profile-settings"
        onClick={(): void => {
          onDone();
          useNavigationStore.getState().openSettings('browser');
        }}
      >
        <MenuItemIcon>
          <SettingsIcon />
        </MenuItemIcon>
        <span className="min-w-0 flex-1 truncate">Manage profiles</span>
      </MenuItem>
      {failure === undefined ? null : (
        <Notice
          intent="destructive"
          shape="menu"
          surface="none"
          errorSource="browser-profile-menu"
          errorRecordingDisabled
          data-testid="browser-profile-menu-error"
        >
          {failure}
        </Notice>
      )}
    </>
  );
}

function PrivateRow({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <div role="none" className={`contents ${AUTOCAPTURE_IGNORE_CLASS}`}>
      {children}
    </div>
  );
}
