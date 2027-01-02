import { memo, type JSX } from 'react';
import {
  ComposerAccessPicker,
  type ComposerAccessPickerProps,
  type ComposerAccessOption,
  type MenuItemIconTone,
} from '@canopy/ui-shared';
import {
  ApprovalAskIcon,
  ApprovalAutoIcon,
  ShieldAccessIcon,
  type AppIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  APPROVAL_MODES,
  type ApprovalMode,
} from '@canopy/desktop-shared/types';
import {
  APPROVAL_MODE_DESCRIPTIONS,
  APPROVAL_MODE_MENU_LABELS,
} from './approval-mode-labels';

export type ApprovalModePickerProps = Omit<
  ComposerAccessPickerProps<ApprovalMode>,
  'options'
>;

const APPROVAL_MODE_ICONS: Record<ApprovalMode, AppIcon> = {
  ask: ApprovalAskIcon,
  auto: ApprovalAutoIcon,
  'full-access': ShieldAccessIcon,
};

const APPROVAL_MODE_COLOR_CLASSES: Record<ApprovalMode, string> = {
  ask: 'fg-secondary',
  auto: 'fg-secondary',
  'full-access': 'fg-destructive',
};

const APPROVAL_MODE_ICON_TONES: Record<ApprovalMode, MenuItemIconTone> = {
  ask: 'secondary',
  auto: 'secondary',
  'full-access': 'destructive',
};

const OPTIONS: readonly ComposerAccessOption<ApprovalMode>[] =
  APPROVAL_MODES.map((value) => ({
    value,
    label: APPROVAL_MODE_MENU_LABELS[value],
    description: APPROVAL_MODE_DESCRIPTIONS[value],
    icon: APPROVAL_MODE_ICONS[value],
    tone: APPROVAL_MODE_ICON_TONES[value],
    className: APPROVAL_MODE_COLOR_CLASSES[value],
  }));

export const ApprovalModePicker = memo(function ApprovalModePicker(
  props: ApprovalModePickerProps,
): JSX.Element {
  return <ComposerAccessPicker {...props} options={OPTIONS} />;
});
