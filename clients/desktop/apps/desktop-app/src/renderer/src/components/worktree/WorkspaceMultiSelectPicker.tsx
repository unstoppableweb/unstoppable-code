import type { JSX } from 'react';
import {
  WorkspaceMultiSelectPicker as SharedWorkspaceMultiSelectPicker,
  type WorkspaceMultiSelectPickerProps,
  type WorkspacePickerOption as SharedWorkspacePickerOption,
} from '@canopy/ui-app/code/shell/WorkspaceMultiSelectPicker';
import { ProjectIcon } from '../shared/ProjectIcon';

export interface WorkspacePickerOption extends SharedWorkspacePickerOption {
  readonly repoPath?: string;
}

export function renderDesktopWorkspaceOption(
  option: WorkspacePickerOption,
): JSX.Element {
  return (
    <ProjectIcon
      workspaceId={option.id}
      kind={option.isMultiRepo ? 'multi-repo' : 'single-repo'}
      temporary={option.temporary === true}
      color={option.color}
      repoPath={option.repoPath}
    />
  );
}

export function WorkspaceMultiSelectPicker(
  props: Omit<
    WorkspaceMultiSelectPickerProps<WorkspacePickerOption>,
    'renderOptionIcon'
  >,
): JSX.Element {
  return (
    <SharedWorkspaceMultiSelectPicker
      {...props}
      renderOptionIcon={renderDesktopWorkspaceOption}
    />
  );
}
