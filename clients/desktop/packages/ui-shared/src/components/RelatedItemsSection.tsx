import { ListRow } from '../primitives/ListRow';
import type { JSX, ReactNode } from 'react';
import type { UnifiedEntryKind } from '@canopy/protocol/unified-entry';
import { CUSTOMIZE_ROW_GRID_CLASS } from '../lib/customize-grid';
import { McpServerLogo } from './McpServerLogo';
import { MarketplaceTypeLabel } from './MarketplaceTypeLabel';
import { Heading } from '../primitives/Heading';
import { Badge } from '../primitives/Badge';
import { PipelineSourceLabel } from './EntrySourceLabel';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';

export interface RelatedItemRow {
  key: string;
  icon?: string;
  title: string;
  subtitle?: string;
  badge?: string;
  sourceLabel?: string;
  kind?: UnifiedEntryKind;
  reason?: string;
  privateTitle?: boolean;
  logo?: ReactNode;
  subtitleReplayClass?: string;
  reasonInline?: boolean;
  onOpen: () => void;
}

interface RelatedItemsSectionProps {
  title: string;
  description?: string;
  emptyLabel: string;
  items: RelatedItemRow[];
  loading?: boolean;
  testId: string;
  presentation?: 'cards' | 'list';
  hideWhenEmpty?: boolean;
  footer?: ReactNode;
}

function relatedItemDescription(
  item: RelatedItemRow,
  list: boolean,
): ReactNode {
  const reason = list && !item.reasonInline ? undefined : item.reason;
  if (!item.subtitle && !reason) return undefined;
  return (
    <>
      {item.subtitle && (
        <span className={item.subtitleReplayClass}>{item.subtitle}</span>
      )}
      {item.subtitle && reason && ' · '}
      {reason}
    </>
  );
}

export function RelatedItemsSection({
  title,
  description,
  emptyLabel,
  items,
  loading = false,
  testId,
  presentation = 'cards',
  hideWhenEmpty = false,
  footer,
}: RelatedItemsSectionProps): JSX.Element {
  if (hideWhenEmpty && items.length === 0) return <></>;
  const list = presentation === 'list';
  return (
    <section data-testid={testId} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <Heading level={3} variant="title">
          {title}
        </Heading>
        {description && <p className="text-xs fg-secondary">{description}</p>}
      </div>
      {loading ? null : items.length === 0 ? (
        <p className="text-xs fg-secondary" data-testid={`${testId}-empty`}>
          {emptyLabel}
        </p>
      ) : (
        <div className="@container">
          <div
            data-testid={`${testId}-rows`}
            className={list ? CUSTOMIZE_ROW_GRID_CLASS : 'flex flex-col gap-2'}
          >
            {items.map((item) => (
              <ListRow
                key={item.key}
                size="lg"
                onClick={item.onOpen}
                data-testid={`${testId}-item-${item.key}`}
                icon={
                  item.icon !== undefined ? (
                    <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent-subtle text-m">
                      {item.icon || '⚡'}
                    </span>
                  ) : list ? (
                    <span
                      data-testid={`${testId}-item-${item.key}-avatar`}
                      className={`flex${item.privateTitle ? ` ${REPLAY_MASK_CLASS}` : ''}`}
                    >
                      {item.logo ?? (
                        <McpServerLogo
                          size={28}
                          fallback="monogram"
                          name={item.title}
                          shape="circle"
                          fit="contain"
                        />
                      )}
                    </span>
                  ) : undefined
                }
                description={relatedItemDescription(item, list)}
              >
                <span
                  className={`flex min-w-0 items-center ${list ? 'gap-1.5' : 'gap-2'}`}
                >
                  <span
                    className={`min-w-0 truncate font-medium${item.privateTitle ? ` ${REPLAY_MASK_CLASS}` : ''}`}
                  >
                    {item.title}
                  </span>
                  {item.badge && item.kind && (
                    <MarketplaceTypeLabel kind={item.kind} label={item.badge} />
                  )}
                  {item.badge &&
                    !item.kind &&
                    (list ? (
                      <span className="shrink-0 text-xs fg-secondary">
                        {item.badge}
                      </span>
                    ) : (
                      <Badge>{item.badge}</Badge>
                    ))}
                  {item.sourceLabel && (
                    <PipelineSourceLabel>
                      {item.sourceLabel}
                    </PipelineSourceLabel>
                  )}
                </span>
              </ListRow>
            ))}
          </div>
        </div>
      )}
      {footer}
    </section>
  );
}
