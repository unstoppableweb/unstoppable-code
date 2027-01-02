import type { JSX } from 'react';
import { Badge } from '@canopy/ui-shared/primitives/Badge';
import { brandText } from '@/lib/brand';

export const TERMINAL_DEFAULT_SHELL_TOOLTIP = `This shell will be used for interactive scripts invoked by ${brandText.appName}.`;

export function TerminalDefaultShellNote({
  testId,
  focusable = false,
}: {
  testId: string;
  focusable?: boolean;
}): JSX.Element {
  return (
    <span
      role="note"
      aria-label="Default shell"
      tabIndex={focusable ? 0 : undefined}
      data-testid={testId}
      className={`inline-flex shrink-0${focusable ? ' focus-ring' : ''}`}
    >
      <Badge>Default</Badge>
    </span>
  );
}
