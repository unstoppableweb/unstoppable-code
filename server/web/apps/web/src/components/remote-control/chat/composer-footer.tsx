'use client';

import type { JSX } from 'react';
import { ComposerPickerPlaceholder } from '@canopy/ui-shared/components';
import { CoworkWorkspaceIcon } from '@canopy/ui-shared/icons';

export const COMPOSER_FOOTER_ROW_CLASSNAME =
  'flex min-h-10 flex-wrap items-center gap-2';

export interface ComposerWorkspacePlaceholderProps {
  readonly label: string;
  readonly testId: string;
}

export function ComposerWorkspacePlaceholder({
  label,
  testId,
}: ComposerWorkspacePlaceholderProps): JSX.Element {
  return (
    <ComposerPickerPlaceholder testId={testId}>
      <CoworkWorkspaceIcon
        size="xl"
        aria-hidden="true"
        className="shrink-0 fg-accent"
      />
      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
    </ComposerPickerPlaceholder>
  );
}
