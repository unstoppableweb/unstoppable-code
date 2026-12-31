import type { JSX } from 'react';
import { ModelProviderIcon } from '../../../../icons/ModelProviderIcon';

export interface SubagentHarnessMarkProps {
  readonly harnessId: string | undefined;
  readonly size?: number;
}

export function SubagentHarnessMark({
  harnessId,
  size = 12,
}: SubagentHarnessMarkProps): JSX.Element | null {
  if (!harnessId) return null;
  return (
    <span className="inline-flex shrink-0 items-center fg-secondary">
      <ModelProviderIcon provider={harnessId} central size={size} aria-hidden />
    </span>
  );
}
