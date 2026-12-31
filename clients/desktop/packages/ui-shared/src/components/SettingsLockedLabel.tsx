import type { JSX } from 'react';
import { Badge } from '../primitives/Badge';
import { Lock } from '../icons/AppIcons';

export function SettingsLockedLabel({
  label,
  reason,
  dataTestId,
}: {
  readonly label: string;
  readonly reason: string | null;
  readonly dataTestId?: string;
}): JSX.Element {
  if (!reason) {
    return <>{label}</>;
  }
  return (
    <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1">
      <span>{label}</span>
      <Badge
        icon={Lock}
        muted
        className="min-w-0 max-w-full"
        data-testid={dataTestId}
      >
        <span className="min-w-0 truncate" title={reason}>
          {reason}
        </span>
      </Badge>
    </span>
  );
}
