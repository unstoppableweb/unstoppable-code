import { Fragment, type JSX } from 'react';
import type { TurnOutcomeCounts } from '@canopy/protocol/remote-control/shell';
import {
  formatTurnOutcomeLabel,
  turnOutcomeEntries,
} from './turn-outcome-label';

export function TurnOutcomeWords({
  outcomes,
  recoveredFailed,
  leadingSeparator = true,
  entryTestIdPrefix,
}: {
  outcomes: TurnOutcomeCounts;
  recoveredFailed?: number;
  leadingSeparator?: boolean;
  entryTestIdPrefix?: string;
}): JSX.Element {
  return (
    <span data-turn-outcome-words="">
      {turnOutcomeEntries(outcomes).map((entry, index) => (
        <Fragment key={entry.key}>
          {index > 0 && ' '}
          <span
            className="inline-block"
            data-turn-outcome={entry.key}
            data-testid={
              entryTestIdPrefix === undefined
                ? undefined
                : `${entryTestIdPrefix}-${entry.key}`
            }
          >
            {(index > 0 || leadingSeparator) && (
              <>
                <span aria-hidden="true" data-turn-separator="">
                  ·
                </span>{' '}
              </>
            )}
            {formatTurnOutcomeLabel(entry.key, entry.count, recoveredFailed)}
          </span>
        </Fragment>
      ))}
    </span>
  );
}
