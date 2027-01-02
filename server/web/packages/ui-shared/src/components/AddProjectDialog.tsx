'use client';

import { useRef, useState, type JSX, type ReactNode } from 'react';
import {
  BackIcon,
  SingleRepoWorkspaceIcon,
  ProjectGitIcon,
  ProjectMarkIcon,
  projectMarks,
  RefreshIcon,
  ChevronRightMediumIcon,
  type AppIcon,
} from '../icons/AppIcons';
import { Divider, Surface } from '../primitives/Surface';
import { TabBar } from '../primitives/TabBar';
import { Tooltip } from '../primitives/Tooltip';
import type {
  ProjectAppearance,
  ProjectGlyph,
} from './project-badge-preference';
import { ColorSwatchPicker } from './ColorSwatchPicker';
import { WORKSPACE_COLOR_PALETTE } from './workspace-color-palette';
import { resolveWorkspaceBadgeBackgroundColor } from './WorkspaceKindBadge';
import { Popover } from '../primitives/Popover';
import { ControlButton, Button } from '../primitives/Button';
import { DialogModal } from '../primitives/DialogModal';
import { TextInput } from '../primitives/Field';
import { FormField } from '../primitives/FormField';
import { ListRow } from '../primitives/ListRow';
import { Inline, Stack } from '../primitives/Stack';

export interface ProjectSource {
  readonly label: string;
  readonly icon: AppIcon;
  readonly testId: string;
  readonly onSelect: () => void;
  readonly description: ReactNode;
  readonly disabled?: boolean;
  readonly action?: ReactNode;
}

export interface AddProjectDialogProps {
  readonly children: ReactNode;
  readonly onClose: () => void;
  readonly busy: boolean;
  readonly scopeName?: string;
  readonly titleId?: string;
  readonly dataTestId: string;
  readonly back?: { readonly onSelect: () => void; readonly testId: string };
  readonly stepTitle?: string;
  readonly footer?: ReactNode;
  readonly projectForm?: boolean;
}

export function AddProjectDialog({
  children,
  scopeName,
  busy,
  onClose,
  titleId,
  dataTestId,
  back,
  stepTitle,
  projectForm,
  footer,
}: AddProjectDialogProps): JSX.Element {
  const title =
    stepTitle ?? (scopeName ? `Add project to ${scopeName}` : 'Add project');
  return (
    <DialogModal
      title={
        back ? (
          <Inline as="span">
            <Button
              type="button"
              variant="ghost"
              size="compact"
              iconOnly
              aria-label="Back"
              data-testid={back.testId}
              onClick={back.onSelect}
              disabled={busy}
              autoFocus
            >
              <BackIcon size="md" />
            </Button>
            {title}
          </Inline>
        ) : (
          title
        )
      }
      titleId={titleId}
      dataTestId={dataTestId}
      onClose={onClose}
      closeButtonDisabled={busy}
      closeOnBackdrop={!busy}
      trapFocus
      headerBorder={false}
      maxWidth={projectForm ? 'md' : stepTitle ? 'xl' : 'lg'}
      maxHeight={projectForm ? 'min(640px, 100%)' : undefined}
      motion={projectForm ? 'stack-base' : 'default'}
      footer={footer}
    >
      {projectForm ? (
        <div className="flex flex-col gap-4 pt-2 pb-1">{children}</div>
      ) : (
        children
      )}
    </DialogModal>
  );
}

export function ProjectSources({
  sources,
  autoFocus = true,
}: {
  readonly sources: readonly ProjectSource[];
  readonly autoFocus?: boolean;
}): JSX.Element | null {
  const [lastAction, setLastAction] = useState<string>();
  if (sources.length === 0) return null;
  const first = sources.find((source) => !source.disabled);
  const previous = sources.find(
    (source) => source.testId === lastAction && !source.disabled,
  );
  return (
    <Stack gap="tight">
      {sources.map((source) => (
        <ListRow
          key={source.testId}
          size="lg"
          type="button"
          icon={<source.icon size="xl" />}
          data-testid={source.testId}
          data-dialog-initial-focus={
            autoFocus && source === first ? '' : undefined
          }
          autoFocus={
            autoFocus &&
            lastAction !== undefined &&
            source === (previous ?? first)
          }
          onClick={() => {
            setLastAction(source.testId);
            source.onSelect();
          }}
          disabled={source.disabled}
          description={
            <span className="block whitespace-normal text-pretty">
              {source.description}
            </span>
          }
          actions={source.action}
          actionsReveal={false}
          trailing={
            source.disabled ? null : <ChevronRightMediumIcon size="md" />
          }
        >
          <span className="font-medium">{source.label}</span>
        </ListRow>
      ))}
    </Stack>
  );
}

export interface ProjectNameInputProps {
  readonly id: string;
  readonly testId: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly disabled: boolean;
  readonly maxLength?: number;
  readonly color?: string;
  readonly appearance?: ProjectAppearance;
  readonly onAppearanceChange?: (choice: ProjectAppearance) => void;
}

const palette = WORKSPACE_COLOR_PALETTE.map((value) => ({
  value,
  label: value,
  color: resolveWorkspaceBadgeBackgroundColor(value),
})).filter(
  (entry, index, all) =>
    all.findIndex((other) => other.color === entry.color) === index,
);

export function OptionalProjectLabel({
  children,
}: {
  readonly children: string;
}): JSX.Element {
  return (
    <span className="inline-flex items-baseline gap-1 pb-0.5">
      {children}
      <span className="text-xs font-normal fg-tertiary">(optional)</span>
    </span>
  );
}

const glyphs: readonly ProjectGlyph[] = ['folder', ...projectMarks];

export function ProjectGlyphTile({
  glyph = 'folder',
  backgroundColor,
}: {
  readonly glyph?: ProjectGlyph;
  readonly backgroundColor: string;
}): JSX.Element {
  return (
    <span
      data-project-glyph={glyph}
      className="inline-flex size-6 items-center justify-center rounded-field-button-md text-white"
      style={{ backgroundColor }}
    >
      {glyph === 'folder' ? (
        <SingleRepoWorkspaceIcon size="md" />
      ) : (
        <ProjectMarkIcon mark={glyph} size="md" />
      )}
    </span>
  );
}

export function ProjectIconPicker({
  choice,
  backgroundColor,
  onChange,
}: {
  readonly choice: ProjectAppearance;
  readonly backgroundColor: string;
  readonly onChange: (choice: ProjectAppearance) => void;
}): JSX.Element {
  const selected = choice.glyph ?? 'folder';
  return (
    <Stack gap="inline" data-canopy-escape-boundary="true">
      <div className="grid w-max grid-cols-6 gap-2 pointer-coarse:gap-4">
        {glyphs.map((glyph) => {
          const label = glyph[0].toUpperCase() + glyph.slice(1);
          return (
            <Tooltip key={glyph} label={label} tone="inverse" delay="long">
              <Button
                type="button"
                aria-label={label}
                aria-pressed={selected === glyph}
                stateFill={false}
                variant="ghost"
                size="compact"
                iconOnly
                iconShape="nested-menu"
                onClick={() => onChange({ ...choice, glyph })}
              >
                {selected === glyph ? (
                  <ProjectGlyphTile
                    glyph={glyph}
                    backgroundColor={backgroundColor}
                  />
                ) : glyph === 'folder' ? (
                  <SingleRepoWorkspaceIcon size="md" />
                ) : (
                  <ProjectMarkIcon mark={glyph} size="md" />
                )}
              </Button>
            </Tooltip>
          );
        })}
        <Tooltip label="Reset to automatic" tone="inverse" delay="long">
          <Button
            type="button"
            aria-label="Reset to automatic"
            variant="ghost"
            size="compact"
            iconOnly
            iconShape="nested-menu"
            onClick={() => onChange({})}
          >
            <RefreshIcon size="md" />
          </Button>
        </Tooltip>
      </div>
      <Divider aria-hidden />
      <ColorSwatchPicker
        size="icon-grid"
        palette={palette}
        value={palette.find((entry) => entry.color === backgroundColor)?.value}
        onChange={(color) => onChange({ ...choice, color })}
      />
    </Stack>
  );
}

export function ProjectNameInput({
  id,
  testId,
  color,
  appearance = {},
  onAppearanceChange,
  onChange,
  ...props
}: ProjectNameInputProps): JSX.Element {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const backgroundColor = resolveWorkspaceBadgeBackgroundColor(
    appearance.color ?? color,
  );
  const icon = (
    <ProjectGlyphTile
      glyph={appearance.glyph}
      backgroundColor={backgroundColor}
    />
  );
  return (
    <FormField
      id={id}
      label={<span className="inline-block pb-1">Name</span>}
      dataTestId={`${testId}-field`}
    >
      <TextInput
        {...props}
        id={id}
        autoFocus
        placeholder="Project name"
        aria-label="Project name"
        required
        leading={
          <span className="-ml-2 inline-flex h-7 w-8 pr-1 items-center justify-center pointer-coarse:-ml-1">
            {onAppearanceChange ? (
              <>
                <ControlButton
                  type="button"
                  ref={anchor}
                  presentation="search-field-endcap"
                  appearance={{ nest: 'field-md', tone: 'ghost' }}
                  aria-label="Project icon"
                  aria-expanded={open}
                  aria-haspopup="dialog"
                  disabled={props.disabled}
                  onClick={() => setOpen(!open)}
                >
                  {icon}
                </ControlButton>
                <Popover
                  anchorRef={anchor}
                  returnFocusRef={anchor}
                  open={open}
                  onOpenChange={setOpen}
                  width="content"
                  placement="bottom-left"
                  aria-label="Project icon"
                  containEvents
                >
                  <ProjectIconPicker
                    choice={appearance}
                    backgroundColor={backgroundColor}
                    onChange={onAppearanceChange}
                  />
                </Popover>
              </>
            ) : (
              icon
            )}
          </span>
        }
        data-dialog-initial-focus=""
        data-testid={testId}
        onChange={(event) => onChange(event.target.value)}
      />
    </FormField>
  );
}

export function ProjectRepositoryInput({
  id,
  value,
  onChange,
  onAdd,
  onBrowse,
  disabled,
  browseTestId,
  addLabel = 'Add',
  maxLength,
  placeholder,
  label = 'GitHub',
  localGit,
  children,
}: {
  readonly id: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onAdd: () => void;
  readonly onBrowse?: () => void;
  readonly disabled: boolean;
  readonly browseTestId?: string;
  readonly addLabel?: string;
  readonly maxLength?: number;
  readonly label?: string;
  readonly localGit?:
    | {
        readonly selected: boolean;
        readonly plainFolder?: boolean;
        readonly gitCheckFailed?: boolean;
        readonly hasSources?: boolean;
        readonly onChange: (selected: boolean) => void;
      }
    | undefined;
  readonly children?: ReactNode;
  readonly placeholder?: string;
}): JSX.Element {
  const adding = Boolean(value.trim());
  const input = (
    <TextInput
      id={id}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      disabled={disabled}
      autoComplete="off"
      spellCheck={false}
      maxLength={maxLength}
      aria-label={localGit ? 'Git repository URL (optional)' : undefined}
      placeholder={
        placeholder ??
        (localGit ? 'Paste a Git URL (optional)' : 'Paste a Git URL')
      }
      onKeyDown={(event) => {
        if (event.key === 'Enter' && adding && !event.nativeEvent.isComposing) {
          event.preventDefault();
          onAdd();
        }
      }}
      trailing={
        !disabled && (adding || onBrowse) ? (
          <span className="text-xs font-medium">
            <Button
              type="button"
              variant="link"
              touchArea="expanded"
              data-testid={adding ? undefined : browseTestId}
              onClick={adding ? onAdd : onBrowse}
            >
              {adding ? addLabel : 'Browse'}
            </Button>
          </span>
        ) : null
      }
    />
  );
  if (!localGit) {
    const field = (
      <FormField
        id={id}
        label={<OptionalProjectLabel>{label}</OptionalProjectLabel>}
      >
        {input}
      </FormField>
    );
    return children ? (
      <Stack gap="inline">
        {field}
        {children}
      </Stack>
    ) : (
      field
    );
  }
  const existingTab = id + '-existing-tab';
  const createTab = id + '-create-tab';
  const existingPanel = id + '-existing-panel';
  const createPanel = id + '-create-panel';
  return (
    <div className="@container/git flex flex-col gap-2.5">
      <TabBar
        label="Git repository"
        density="field"
        items={[
          {
            id: 'existing',
            label: 'Existing Git',
            tabId: existingTab,
            disabledReason: localGit.plainFolder
              ? 'Remove this folder to add a Git repository.'
              : undefined,
            panelId: existingPanel,
          },
          {
            id: 'create',
            label: 'Create new',
            dataTestId: 'add-workspace-init-git',
            tabId: createTab,
            disabledReason: localGit.hasSources
              ? 'Remove the selected sources to create a new repository.'
              : undefined,
            panelId: createPanel,
          },
        ]}
        value={localGit.selected ? 'create' : 'existing'}
        onChange={(next) => localGit.onChange(next === 'create')}
      />
      <div
        role="tabpanel"
        id={existingPanel}
        aria-labelledby={existingTab}
        hidden={localGit.selected}
      >
        <Stack gap="inline">
          {localGit.plainFolder ? (
            <Surface variant="depth" padding="section-compact">
              <div
                role="status"
                className="flex min-h-5 items-center gap-2 text-xs fg-secondary pointer-coarse:min-h-7"
              >
                <ProjectGitIcon size="md" />
                {localGit.gitCheckFailed
                  ? 'Couldn’t check Git. You can add this folder on its own.'
                  : 'This folder doesn’t use Git.'}
              </div>
            </Surface>
          ) : (
            input
          )}
          {children}
        </Stack>
      </div>
      <div
        role="tabpanel"
        id={createPanel}
        aria-labelledby={createTab}
        hidden={!localGit.selected}
        tabIndex={0}
      >
        <Surface variant="depth" padding="section-compact">
          <div className="flex min-h-5 items-center gap-2 text-xs text-pretty fg-secondary pointer-coarse:min-h-7">
            <span className="flex shrink-0">
              <ProjectGitIcon size="md" />
            </span>
            <span className="@max-[22rem]/git:hidden">
              A new Git repo will be created on this computer.
            </span>
            <span className="hidden @max-[22rem]/git:inline">
              Creates a local Git repository.
            </span>
          </div>
        </Surface>
      </div>
    </div>
  );
}
