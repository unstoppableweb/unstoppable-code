import {
  forwardRef,
  type CSSProperties,
  type JSX,
  type ReactNode,
} from 'react';
import { Badge, ListRow, ListRowStatic } from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

export type PipelineStepKind = 'action' | 'script' | 'incomplete';

const KIND_LABEL: Readonly<Record<PipelineStepKind, string>> = {
  action: 'Action',
  script: 'Script',
  incomplete: 'Incomplete',
};

export interface PipelineStepRowProps {
  readonly name: string;
  readonly kind: PipelineStepKind;
  readonly summary: string;
  readonly onSelect?: () => void;
  readonly selected?: boolean;
  readonly actions?: ReactNode;
  readonly style?: CSSProperties;
  readonly 'data-testid'?: string;
}

export const PipelineStepRow = forwardRef<HTMLDivElement, PipelineStepRowProps>(
  function PipelineStepRow(
    {
      name,
      kind,
      summary,
      onSelect,
      selected = false,
      actions,
      style,
      'data-testid': testId,
    },
    ref,
  ): JSX.Element {
    const label = (
      <span className="flex min-w-0 items-center gap-2">
        <span className="truncate" title={name}>
          {name}
        </span>
        <Badge tone={kind === 'incomplete' ? 'warning' : 'neutral'}>
          {KIND_LABEL[kind]}
        </Badge>
      </span>
    );
    const description = <span className={REPLAY_BLOCK_CLASS}>{summary}</span>;
    return (
      <div ref={ref} style={style} data-testid={testId}>
        {onSelect ? (
          <ListRow
            selected={selected}
            aria-current={selected ? 'true' : undefined}
            onClick={onSelect}
            description={description}
            actions={actions}
            actionsReveal={false}
            focusInset
          >
            {label}
          </ListRow>
        ) : (
          <ListRowStatic description={description} actions={actions}>
            {label}
          </ListRowStatic>
        )}
      </div>
    );
  },
);
