import type { JSX } from 'react';
import { Badge } from '../primitives/Badge';
import { Tooltip } from '../primitives/Tooltip';

/**
 * After the name of something that is still a Labs feature (a provider on
 * Settings, Providers): the neutral `Badge` with the word, and a tooltip
 * that says what being in Labs means. The thing is listed where it belongs,
 * with what has shipped, so the badge is what tells them apart.
 */
export function LabsBadge({
  'data-testid': testId,
}: {
  'data-testid'?: string;
}): JSX.Element {
  return (
    <Tooltip label="Still being built. It may change or go away.">
      <Badge data-testid={testId}>Labs</Badge>
    </Tooltip>
  );
}
