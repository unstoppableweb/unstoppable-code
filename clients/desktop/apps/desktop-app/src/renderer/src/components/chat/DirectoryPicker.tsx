import { ControlButton } from '@canopy/ui-shared/components';
import { PickerTrigger, Stack } from '@canopy/ui-shared/components';
import { useCallback, useId, useRef, useState, type JSX } from 'react';
import {
  COMPOSER_ROW_MENU_GAP,
  PICKER_GAP,
  Menu,
  DirectoryPickerOptionRow,
  HoverCard,
} from '@canopy/ui-shared';
import {
  ChevronDownMediumIcon,
  FolderIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { DirectoryPickerHeading } from '@canopy/ui-app';
import {
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/desktop-shared/types';
import { ComposerIconButton } from '../shared/ComposerIconButton';

export interface DirectoryPickerOption {
  id: string;
  name: string;
}

interface DirectoryPickerProps {
  currentRepoId: string | undefined;
  childRepos: DirectoryPickerOption[];
  disabled?: boolean;
  sessionLocked?: boolean;
  hideLabel?: boolean;
  capsule?: boolean;
  statusRow?: boolean;
  onSelect: (repoId: string | undefined) => void;
}

export function DirectoryPicker({
  currentRepoId,
  childRepos,
  disabled = false,
  sessionLocked = false,
  hideLabel = false,
  capsule = false,
  statusRow = false,
  onSelect,
}: DirectoryPickerProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);

  const effectiveId = currentRepoId ?? WORKSPACE_ROOT_REPO_ID;
  const currentName =
    effectiveId === WORKSPACE_ROOT_REPO_ID
      ? WORKSPACE_ROOT_REPO_NAME
      : (childRepos.find((repo) => repo.id === effectiveId)?.name ??
        effectiveId);

  const handleSelect = useCallback(
    (repoId: string): void => {
      onSelect(repoId === WORKSPACE_ROOT_REPO_ID ? undefined : repoId);
      setOpen(false);
    },
    [onSelect],
  );

  const tooltipContent = (
    <Stack gap="inline">
      <Stack gap="tight">
        <p className="text-xs font-medium fg-primary">Working directory</p>
        <p className="text-xs fg-secondary">
          The chat session runs in{' '}
          <span className="fg-primary">{currentName}</span>. It can affect which
          project-based agent commands and skills are discovered.
        </p>
      </Stack>
      {sessionLocked && (
        <p className="text-xs fg-secondary">
          Locked while this session is active — start a new chat to change it.
        </p>
      )}
    </Stack>
  );

  const triggerContents = (
    <>
      <FolderIcon size="sm" />
      {!hideLabel && <span className="truncate">{currentName}</span>}
      {!disabled && <ChevronDownMediumIcon size="sm" />}
    </>
  );

  const triggerProps = {
    onClick: (): void => {
      if (disabled) return;
      setOpen((prev) => !prev);
    },
    disabled,
    'aria-label': `Select working directory, current ${currentName}`,
    'aria-haspopup': 'listbox' as const,
    'aria-expanded': open,
    'aria-controls': open ? menuId : undefined,
  };

  return (
    <div className={statusRow ? 'relative min-w-0' : 'relative'}>
      <HoverCard
        content={tooltipContent}
        suppressed={open}
        surfacePadding="card"
        surfaceClassName="w-64"
        triggerWrapperClassName={statusRow ? 'min-w-0 max-w-full' : ''}
      >
        {statusRow ? (
          <PickerTrigger
            ref={triggerRef}
            data-testid="chat-directory-picker"
            textTrail
            className="max-w-full"
            {...triggerProps}
          >
            <FolderIcon size="sm" className="mr-0.5 shrink-0 fg-secondary" />
            <span className="min-w-0 truncate fg-primary">{currentName}</span>
          </PickerTrigger>
        ) : capsule ? (
          <ComposerIconButton
            ref={triggerRef}
            wide={hideLabel}
            autoWidth={!hideLabel}
            constrainLabel={!hideLabel}
            {...triggerProps}
          >
            {triggerContents}
          </ComposerIconButton>
        ) : (
          <ControlButton
            ref={triggerRef}
            type="button"
            presentation="bar-picker"
            appearance={{}}
            {...triggerProps}
          >
            {triggerContents}
          </ControlButton>
        )}
      </HoverCard>

      <Menu
        id={menuId}
        open={open}
        onOpenChange={setOpen}
        anchorRef={triggerRef}
        placement="top-left"
        {...(statusRow
          ? { gap: COMPOSER_ROW_MENU_GAP, alignOffset: -8 }
          : { gap: PICKER_GAP })}
        heightLimit={224}
        interaction="listbox"
        role="listbox"
        aria-label="Working directory options"
        data-testid="chat-directory-menu"
        className="w-56"
      >
        <DirectoryGroup
          currentId={effectiveId}
          options={[
            { id: WORKSPACE_ROOT_REPO_ID, name: WORKSPACE_ROOT_REPO_NAME },
            ...childRepos,
          ]}
          onSelect={handleSelect}
        />
      </Menu>
    </div>
  );
}

function DirectoryGroup({
  currentId,
  options,
  onSelect,
}: {
  currentId: string;
  options: DirectoryPickerOption[];
  onSelect: (repoId: string) => void;
}): JSX.Element {
  return (
    <div>
      <DirectoryPickerHeading />
      {options.map((option) => (
        <DirectoryPickerOptionRow
          key={option.id}
          name={option.name}
          selected={option.id === currentId}
          onSelect={(): void => {
            onSelect(option.id);
          }}
        />
      ))}
    </div>
  );
}
