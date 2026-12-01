'use client';

import type { JSX } from 'react';
import { ComposerPickerPlaceholder } from '@canopy/ui-shared/components';
import { CoworkWorkspaceIcon } from '@canopy/ui-shared/icons';

/**
 * The composer's footer row, shared verbatim by every host that mounts one.
 *
 * `min-h-10` is the load-bearing part: the row is height-locked across the
 * guest handoff and across New Task's waiting/settled branch flip, so the
 * composer's box cannot change size when its contents swap. A constant rather
 * than three copies, following the precedent
 * `COMPOSER_HERO_CHROME_ROW_CLASSNAME` already sets for the chrome row.
 */
export const COMPOSER_FOOTER_ROW_CLASSNAME =
  'flex min-h-10 flex-wrap items-center gap-2';

export interface ComposerWorkspacePlaceholderProps {
  readonly label: string;
  readonly testId: string;
}

/**
 * A static, non-interactive stand-in for the workspace picker, used wherever
 * the workspace is already decided (the guest's first project, or New Task's
 * pre-settled row). The slot being OCCUPIED is the point: an absent pill now
 * and a present one a second later is the layout pop these surfaces exist to
 * remove.
 */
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
