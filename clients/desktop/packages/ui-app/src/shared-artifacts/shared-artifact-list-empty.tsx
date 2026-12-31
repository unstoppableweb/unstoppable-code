'use client';

import type { JSX } from 'react';

/**
 * An artifact list's empty line. Its loading state draws the same line
 * inside `Skeleton`, the usual answer and about a first row's height. Light
 * so settings route skeletons can draw it before the list loads.
 */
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
