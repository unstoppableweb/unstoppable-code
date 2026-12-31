'use client';

import type { JSX } from 'react';

export function SharedArtifactListEmpty({
  label,
}: {
  readonly label: string;
}): JSX.Element {
  return (
    <p className="text-s fg-secondary" data-testid="shared-artifact-list-empty">
      {label}
    </p>
  );
}
