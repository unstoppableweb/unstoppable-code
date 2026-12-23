import { MemoryEvidenceQuote } from '@canopy/ui-shared/components';
import { memo, type JSX } from 'react';
import type {
  ExplorerFact,
  ExplorerRankedFact,
} from '@canopy/protocol/settings/organization-memory';
import { withPrivacyClass } from '../account/privacy-class';
import { useSettingsPrivacy } from '../host';
import { ListRow, ListRowStatic } from '@canopy/ui-shared/components';
import { Badge } from '@canopy/ui-shared/primitives/Badge';

interface FactCardProps {
  fact: ExplorerFact | ExplorerRankedFact;
  onSelect?: (factId: string) => void;
}

function isRanked(
  fact: ExplorerFact | ExplorerRankedFact,
): fact is ExplorerRankedFact {
  return 'score' in fact;
}

// Memoized: list views append pages by replacing the array while keeping the
// same fact object references, so unchanged cards skip re-rendering as long as
// callers pass a stable onSelect (see the useCallback in fact-corpus-view).
function FactCardComponent({ fact, onSelect }: FactCardProps): JSX.Element {
  const { blockClassName } = useSettingsPrivacy();
  const badges = (
    <span className="flex flex-wrap items-center gap-2 text-xs">
      <Badge tone={fact.liveness === 'live' ? 'success' : 'warning'}>
        {fact.liveness === 'live' ? 'LIVE' : 'SUPERSEDED'}
      </Badge>
      <Badge>{fact.evidenceType}</Badge>
      {isRanked(fact) && (
        <span className="ml-auto tabular-nums fg-secondary">
          score {fact.score.toFixed(3)}
        </span>
      )}
    </span>
  );
  const body = (
    <span className="flex flex-col gap-3 pt-1.5 pb-0.5 whitespace-normal">
      <span className="flex flex-col gap-2">
        <span
          className={withPrivacyClass(
            'line-clamp-4 text-s leading-6 fg-primary',
            blockClassName,
          )}
        >
          {fact.factText}
        </span>
        {fact.evidenceQuote !== null && (
          <MemoryEvidenceQuote compact blockReplay={blockClassName !== ''}>
            “{fact.evidenceQuote}”
          </MemoryEvidenceQuote>
        )}
      </span>
      {fact.entities.length > 0 && (
        <span className="flex flex-wrap gap-1.5">
          {fact.entities.map((entity) => (
            <span
              key={entity.id}
              className={blockClassName === '' ? undefined : blockClassName}
            >
              <Badge>{entity.canonicalName}</Badge>
            </span>
          ))}
        </span>
      )}
      <time dateTime={fact.createdAt} className="block fg-tertiary">
        {new Date(fact.createdAt).toLocaleString()}
      </time>
    </span>
  );

  return (
    <article data-testid={`memory-fact-${fact.id}`}>
      {onSelect === undefined ? (
        <ListRowStatic description={body}>{badges}</ListRowStatic>
      ) : (
        <ListRow
          data-settings-control="row"
          description={body}
          onClick={() => onSelect(fact.id)}
        >
          {badges}
        </ListRow>
      )}
    </article>
  );
}

export const FactCard = memo(FactCardComponent);
