import type { JSX } from 'react';
import { ReservedLabel } from '../../primitives/busy-layers';

export function CtaLabel({
  label,
  labels,
}: {
  readonly label: string;
  readonly labels: readonly string[];
}): JSX.Element {
  return (
    <span className="inline-grid">
      <span className="col-start-1 row-start-1 text-center">{label}</span>
      {labels
        .filter((other) => other !== label)
        .map((other) => (
          <span
            key={other}
            className="invisible col-start-1 row-start-1 text-center"
          >
            <ReservedLabel label={other} />
          </span>
        ))}
    </span>
  );
}
