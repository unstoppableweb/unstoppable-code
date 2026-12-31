'use client';

import type { JSX } from 'react';
import { CopyButton } from '@canopy/ui-shared/components';

interface CopyTextButtonProps {
  value: string;
  label: string;
  copiedLabel?: string;
}

export function CopyTextButton({
  value,
  label,
  copiedLabel = 'Copied',
}: CopyTextButtonProps): JSX.Element {
  return (
    <CopyButton
      value={value}
      label={label}
      ariaLabel={label}
      title={label}
      copiedLabel={copiedLabel}
      variant="secondary"
      size="compact"
      copiedDurationMs={2000}
    />
  );
}
