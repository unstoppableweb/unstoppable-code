import type { JSX } from 'react';
import { Badge } from '../primitives/Badge';
import { Tooltip } from '../primitives/Tooltip';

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
