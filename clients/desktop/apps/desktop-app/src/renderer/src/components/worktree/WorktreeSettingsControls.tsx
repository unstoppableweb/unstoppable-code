import { SplitButton } from '@canopy/ui-shared/primitives';
import { Stack, Heading, Surface } from '@canopy/ui-shared/components';
import {
  Button,
  HoverCard,
  SegmentedControl,
  type SegmentedControlOption,
} from '@canopy/ui-shared/components';
import { useId, useRef, type JSX, type ReactNode } from 'react';
import {
  Picker,
  PickerOption,
  PickerOptionCheck,
  PickerOptionContent,
  PickerOptionDescription,
  PickerOptionLabel,
  PickerOptionLeading,
  PickerTrigger,
  PickerTriggerChevron,
} from '@canopy/ui-shared';
import type {
  WorktreeData,
  WorkspaceSettingsDataResponse,
} from '@canopy/desktop-shared/types';
import { CopyButton, LoadingSpinner } from '../shared';
import { ToggleField } from '../pipeline/shared/ToggleField';
import type {
  AddToWorktreeFeedback,
  AddToWorktreeTarget,
} from './worktree-settings-controls-state';
import { TeardownFailureDialog } from './TeardownFailureDialog';
import { TeardownFailedError } from '@/stores/projectsStore';
import { brandText } from '@/lib/brand';
import {
  BranchIcon,
  RocketLaunchIcon,
  Link as AppCatalogLink,
  QuestionMarkIcon as AppCatalogQuestionMarkIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import { workspaceHealthIssueClassName } from './workspace-health-styles';

export type SettingsScope = 'source' | 'local';

export const SCRIPT_SETTINGS_ICON: ReactNode = <RocketLaunchIcon size="sm" />;

export const HOOK_SETTINGS_ICON: ReactNode = (
  <AppCatalogLink width="14" height="14" />
);

const SOURCE_LOCAL_OPTIONS: readonly SegmentedControlOption<SettingsScope>[] = [
  { value: 'source', label: 'Source controlled' },
  { value: 'local', label: 'Local override' },
];

interface SourceLocalToggleProps {
  mode: SettingsScope;
  onChange: (next: SettingsScope) => void;
  trailing?: ReactNode;
}

export function SourceLocalToggle({
  mode,
  onChange,
  trailing,
}: SourceLocalToggleProps): JSX.Element {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <SegmentedControl<SettingsScope>
        label="Settings source"
        value={mode}
        width="content"
        options={SOURCE_LOCAL_OPTIONS}
        onChange={onChange}
      />
      {trailing}
    </div>
  );
}

const SETTINGS_HELP_CONTENT: ReactNode = (
  <Stack gap="inline">
    <p className="text-xs fg-primary">
      Project configuration can be source controlled or overridden locally.
      Local overrides always take priority.
    </p>
    <p className="text-xs fg-secondary">
      Select a worktree to view and edit the configuration present in that
      worktree. The default branch is used as a reference only and any source
      controlled edits must be applied via a worktree.
    </p>
  </Stack>
);

interface SaveLocalButtonProps {
  disabled: boolean;
  isSaving: boolean;
  onClick: () => void;
}

export function SaveLocalButton({
  disabled,
  isSaving,
  onClick,
}: SaveLocalButtonProps): JSX.Element {
  return (
    <Button
      variant="primary"
      size="compact"
      onClick={onClick}
      disabled={disabled}
    >
      {isSaving ? 'Saving…' : 'Save local'}
    </Button>
  );
}

export {
  SettingsDangerConfirmBlock,
  SettingsTabBar,
} from '@canopy/ui-shared/components';
export type {
  SettingsDangerConfirmBlockProps,
  SettingsTab,
  SettingsTabBarProps,
} from '@canopy/ui-shared/components';

type DriftWorktreeInfo = Pick<WorktreeData, 'displayName' | 'branchName'>;

interface WorkspaceHealthIssuesBlockProps {
  healthData: WorkspaceSettingsDataResponse | null;
  driftWorktree?: DriftWorktreeInfo | undefined;
}

export function WorkspaceHealthIssuesBlock({
  healthData,
  driftWorktree,
}: WorkspaceHealthIssuesBlockProps): JSX.Element | null {
  if (!healthData || healthData.driftIssues.length === 0) {
    return null;
  }
  return (
    <>
      <Surface variant="subtle" padding="default">
        <div className="flex flex-col gap-2 text-s">
          <Stack gap="item">
            <Stack gap="tight">
              <div className="font-medium fg-primary">Project health</div>
              <div className="text-xs fg-secondary">
                Checks that the repos {brandText.appName} tracks for this
                project match the project config file below.
              </div>
            </Stack>
            {driftWorktree && (
              <div className="text-xs fg-secondary">
                Worktree{' '}
                <span className="font-medium fg-primary">
                  {worktreeNameOf(driftWorktree)}
                </span>{' '}
                · Branch{' '}
                <span className="font-medium fg-primary">
                  {driftWorktree.branchName}
                </span>
              </div>
            )}
          </Stack>
          {healthData.driftTargetPath && (
            <div className="break-all text-xs fg-secondary">
              {healthData.driftTargetPath}
            </div>
          )}
        </div>
      </Surface>
      <Stack gap="inline">
        {healthData.driftIssues.map((issue) => (
          <Surface
            variant="outline"
            key={`${issue.code}-${issue.repoId ?? 'workspace'}`}
          >
            <div
              className={`flex flex-col gap-1 px-3 py-2 text-xs ${workspaceHealthIssueClassName(issue.blocking)}`}
            >
              <div className="font-medium">
                {issue.blocking ? 'Blocking issue' : 'Warning'}
              </div>
              <div>{issue.message}</div>
            </div>
          </Surface>
        ))}
      </Stack>
    </>
  );
}

type SourceWorktreeOption = Pick<
  WorktreeData,
  'uuid' | 'displayName' | 'branchName'
>;

interface SourceWorktreePickerProps {
  selectedWorktreeId: string | undefined;
  onChange: (next: string | undefined) => void;
  worktrees: ReadonlyArray<SourceWorktreeOption>;
  open: boolean;
  onOpenChange: (next: boolean) => void;
  helpTooltipId: string;
}

export function SourceWorktreePicker({
  selectedWorktreeId,
  onChange,
  worktrees,
  open,
  onOpenChange,
  helpTooltipId,
}: SourceWorktreePickerProps): JSX.Element {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const setOpen = (next: boolean | ((prev: boolean) => boolean)): void => {
    onOpenChange(typeof next === 'function' ? next(open) : next);
  };

  const selected = selectedWorktreeId
    ? worktrees.find((wt) => wt.uuid === selectedWorktreeId)
    : undefined;
  return (
    <div className="flex items-center gap-2">
      <div className="relative">
        <PickerTrigger
          ref={anchorRef}
          onClick={() => onOpenChange(!open)}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          data-testid="source-worktree-picker-trigger"
          variant="field"
          className="max-w-72"
        >
          <BranchIcon size="sm" className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">
            {selectedWorktreeId
              ? (selected?.branchName ??
                selected?.displayName ??
                selectedWorktreeId)
              : 'Default branch'}
          </span>
          <PickerTriggerChevron open={open} />
        </PickerTrigger>
        <Picker
          id={menuId}
          open={open}
          onOpenChange={setOpen}
          anchorRef={anchorRef}
          placement="top-left"
          heightLimit={320}
          interaction="listbox"
          role="listbox"
          aria-label="Source worktree options"
          data-testid="source-worktree-picker-menu"
        >
          <PickerOption
            role="option"
            aria-selected={!selectedWorktreeId}
            data-testid="source-worktree-picker-default-option"
            onClick={() => {
              onChange(undefined);
              onOpenChange(false);
            }}
            selected={!selectedWorktreeId}
          >
            <PickerOptionLeading>
              <BranchIcon size="md" />
            </PickerOptionLeading>
            <PickerOptionContent>
              <PickerOptionLabel>Default branch</PickerOptionLabel>
            </PickerOptionContent>
            <PickerOptionCheck selected={!selectedWorktreeId} />
          </PickerOption>
          {worktrees.map((worktree) => (
            <PickerOption
              key={worktree.uuid}
              role="option"
              aria-selected={selectedWorktreeId === worktree.uuid}
              data-testid={`source-worktree-picker-option-${worktree.uuid}`}
              onClick={() => {
                onChange(worktree.uuid);
                onOpenChange(false);
              }}
              selected={selectedWorktreeId === worktree.uuid}
            >
              <PickerOptionLeading>
                <BranchIcon size="md" />
              </PickerOptionLeading>
              <PickerOptionContent>
                <PickerOptionLabel>{worktree.branchName}</PickerOptionLabel>
                <PickerOptionDescription>
                  {worktree.displayName}
                </PickerOptionDescription>
              </PickerOptionContent>
              <PickerOptionCheck
                selected={selectedWorktreeId === worktree.uuid}
              />
            </PickerOption>
          ))}
        </Picker>
      </div>
      <HoverCard
        id={helpTooltipId}
        content={SETTINGS_HELP_CONTENT}
        surfacePadding="card"
        surfaceClassName="w-72"
      >
        <Button
          variant="ghost"
          size="compact"
          iconOnly
          aria-label="Project configuration help"
        >
          <AppCatalogQuestionMarkIcon size="sm" />
        </Button>
      </HoverCard>
    </div>
  );
}

interface AddToWorktreeActionControlsProps {
  show: boolean;
  sourceInspectWorktreeId: string | undefined;
  worktrees: ReadonlyArray<SourceWorktreeOption>;
  feedback: AddToWorktreeFeedback;
  buttonLabel: ReactNode;
  disabled: boolean;
  existingDropdownOpen: boolean;
  onExistingDropdownOpenChange: (next: boolean) => void;
  onAddToWorktree: (target: AddToWorktreeTarget) => void;
}

export function AddToWorktreeActionControls({
  show,
  sourceInspectWorktreeId,
  worktrees,
  feedback,
  buttonLabel,
  disabled,
  existingDropdownOpen,
  onExistingDropdownOpenChange,
  onAddToWorktree,
}: AddToWorktreeActionControlsProps): JSX.Element | null {
  const existingTriggerRef = useRef<HTMLButtonElement>(null);

  if (!show) {
    return null;
  }

  const canChooseExisting = !sourceInspectWorktreeId && worktrees.length > 0;
  const applyLabel = (
    <>
      {feedback.phase === 'applying' && <LoadingSpinner />}
      {buttonLabel}
    </>
  );

  return (
    <div className="relative">
      {canChooseExisting ? (
        <SplitButton
          ref={existingTriggerRef}
          variant="primary"
          size="sm"
          disabled={disabled}
          onClick={() => onAddToWorktree({ mode: 'new' })}
          menuLabel="Select an existing worktree"
          menuKind="listbox"
          menuOpen={existingDropdownOpen}
          onMenuToggle={() =>
            onExistingDropdownOpenChange(!existingDropdownOpen)
          }
          menuTestId="add-to-existing-worktree-trigger"
        >
          {applyLabel}
        </SplitButton>
      ) : (
        <Button
          variant="primary"
          size="sm"
          disabled={disabled}
          onClick={() =>
            onAddToWorktree(
              sourceInspectWorktreeId
                ? { mode: 'existing', worktreeId: sourceInspectWorktreeId }
                : { mode: 'new' },
            )
          }
        >
          {applyLabel}
        </Button>
      )}
      {canChooseExisting && (
        <Picker
          open={existingDropdownOpen}
          onOpenChange={onExistingDropdownOpenChange}
          anchorRef={existingTriggerRef}
          placement="top-right"
          heightLimit={256}
          interaction="listbox"
          role="listbox"
          aria-label="Existing worktrees"
          data-testid="add-to-existing-worktree-menu"
        >
          {worktrees.map((wt) => (
            <PickerOption
              key={wt.uuid}
              role="option"
              aria-selected={false}
              data-testid={`add-to-existing-worktree-option-${wt.uuid}`}
              onClick={() => {
                onExistingDropdownOpenChange(false);
                onAddToWorktree({
                  mode: 'existing',
                  worktreeId: wt.uuid,
                });
              }}
            >
              <PickerOptionLeading>
                <BranchIcon size="md" />
              </PickerOptionLeading>
              <PickerOptionContent>
                <PickerOptionLabel>{wt.branchName}</PickerOptionLabel>
                <PickerOptionDescription>
                  {wt.displayName}
                </PickerOptionDescription>
              </PickerOptionContent>
              <PickerOptionCheck selected={false} />
            </PickerOption>
          ))}
        </Picker>
      )}
    </div>
  );
}

interface SettingsDirectoryCardProps {
  path: string;
}

export function SettingsDirectoryCard({
  path,
}: SettingsDirectoryCardProps): JSX.Element {
  const dirPath = path.replace(/\/+$/, '');
  return (
    <Surface variant="outline" gap="tight" padding="default">
      <div className="flex items-center justify-between gap-2">
        <Heading level={3} variant="title">
          Directory
        </Heading>
        <CopyButton
          value={dirPath}
          ariaLabel="Copy directory path"
          title="Copy directory path"
        />
      </div>
      <p
        className="truncate font-mono text-xs fg-secondary"
        style={{ direction: 'rtl', textAlign: 'left' }}
        title={dirPath}
      >
        {`\u200E${dirPath}`}
      </p>
    </Surface>
  );
}

interface AlwaysShowWorkspaceCardProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  workspaceKind?: 'code' | 'cowork';
}

export function AlwaysShowWorkspaceCard({
  checked,
  onChange,
  workspaceKind = 'code',
}: AlwaysShowWorkspaceCardProps): JSX.Element {
  return (
    <Surface variant="outline" padding="default">
      <div className="flex items-center justify-between">
        <Stack gap="tight">
          <Heading level={3} variant="title">
            Always show project
          </Heading>
          <p className="text-xs fg-secondary">
            Keep the project in the worktree panel even when there are no{' '}
            {workspaceKind === 'cowork' ? 'work entries' : 'active worktrees'}
          </p>
        </Stack>
        <ToggleField
          checked={checked}
          onChange={onChange}
          label="Always show project"
        />
      </div>
    </Surface>
  );
}

interface SettingsTeardownFailureDialogProps {
  error: TeardownFailedError | null;
  isRetrying: boolean;
  archiveWorktree: (projectId: string, worktreeId: string) => Promise<void>;
  forceArchiveWorktree: (
    projectId: string,
    worktreeId: string,
  ) => Promise<void>;
  onRetryDelete: () => Promise<void>;
  onRetryingChange: (retrying: boolean) => void;
  onErrorChange: (error: TeardownFailedError | null) => void;
  onFailure: (message: string) => void;
}

const DELETE_WORKTREE_FAILED = "Couldn't delete the worktree. Try again.";

export function SettingsTeardownFailureDialog({
  error,
  isRetrying,
  archiveWorktree,
  forceArchiveWorktree,
  onRetryDelete,
  onRetryingChange,
  onErrorChange,
  onFailure,
}: SettingsTeardownFailureDialogProps): JSX.Element | null {
  if (!error) {
    return null;
  }

  const reportFailure = (cause: unknown): void => {
    if (cause instanceof TeardownFailedError) {
      onErrorChange(cause);
      return;
    }
    onFailure(
      cause instanceof Error && cause.message.trim() !== ''
        ? cause.message
        : DELETE_WORKTREE_FAILED,
    );
  };

  return (
    <TeardownFailureDialog
      error={error}
      isRetrying={isRetrying}
      onRetry={(): void => {
        onRetryingChange(true);
        onErrorChange(null);
        void archiveWorktree(error.projectId, error.worktreeId)
          .then(() => onRetryDelete())
          .catch(reportFailure)
          .finally(() => onRetryingChange(false));
      }}
      onSkipTeardown={(): void => {
        onErrorChange(null);
        void forceArchiveWorktree(error.projectId, error.worktreeId)
          .then(() => onRetryDelete())
          .catch(reportFailure);
      }}
      onCancel={(): void => onErrorChange(null)}
    />
  );
}
