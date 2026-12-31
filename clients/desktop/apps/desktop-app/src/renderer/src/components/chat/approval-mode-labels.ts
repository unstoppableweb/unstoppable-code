import type { ApprovalMode } from '@canopy/desktop-shared/types';

export const APPROVAL_MODE_MENU_LABELS: Record<ApprovalMode, string> = {
  ask: 'Ask',
  auto: 'Accept edits',
  'full-access': 'Full access',
};

export const APPROVAL_MODE_PROSE_LABELS: Record<ApprovalMode, string> = {
  ask: 'Ask',
  auto: 'Accept edits',
  'full-access': 'Full access',
};

export const APPROVAL_MODE_DESCRIPTIONS: Record<ApprovalMode, string> = {
  ask: 'Ask before running tools',
  auto: 'Read and edit project files without asking',
  'full-access': 'Skip approvals and safety rules',
};
