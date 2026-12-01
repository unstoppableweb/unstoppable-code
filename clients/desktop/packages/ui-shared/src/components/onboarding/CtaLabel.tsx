import type { JSX } from 'react';
import { ReservedLabel } from '../../primitives/busy-layers';

/**
 * The main button's label over every other label it can take, laid in one
 * grid cell and held there unseen (`ReservedLabel` adds no text to the
 * page). The button is then the width of the longest label whichever it
 * shows, so it keeps one width from screen to screen.
 */
export function CtaLabel({
  label,
  labels,
}: {
  readonly label: string;
  /** Every label the main button takes across the flow. */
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
