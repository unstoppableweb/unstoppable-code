import type { ComponentType, JSX, ReactNode } from 'react';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { DisplayAvatar } from '../primitives/DisplayAvatar';

export type ReferenceHoverCardIcon = ComponentType<{
  className?: string;
  size?: 'sm';
  exactSize?: boolean;
}>;

export interface ReferenceHoverCardProps {
  readonly icon: ReferenceHoverCardIcon | null;
  readonly ink?: string;
  readonly leadInk?: string;
  readonly lead: ReactNode;
  readonly context?: readonly ReactNode[];
  readonly trailing?: ReactNode;
  readonly title?: ReactNode;
  readonly detail?: ReactNode;
  readonly note?: ReactNode;
  readonly person?: string;
  readonly personImage?: string | null;
  readonly facts?: readonly ReactNode[];
  readonly testId?: string;
  readonly replayBlock?: boolean;
  readonly layout?: string;
}

function PersonSilhouette(): JSX.Element {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className="size-full fill-current opacity-16"
    >
      <circle cx="8" cy="6" r="3" />
      <ellipse cx="8" cy="16" rx="6" ry="5" />
    </svg>
  );
}

export function ReferenceHoverCardFact({
  children,
  testId,
}: {
  readonly children: ReactNode;
  readonly testId?: string;
}): JSX.Element {
  return (
    <span
      className="inline-flex h-5 shrink-0 items-center rounded-sm bg-muted px-1.5 fg-secondary"
      data-testid={testId}
    >
      {children}
    </span>
  );
}

export function ReferenceHoverCard({
  icon: Icon,
  ink,
  leadInk,
  lead,
  context = [],
  trailing,
  title,
  detail,
  note,
  person,
  personImage,
  facts = [],
  testId,
  replayBlock = true,
  layout,
}: ReferenceHoverCardProps): JSX.Element {
  const replay = replayBlock ? `${REPLAY_BLOCK_CLASS} ` : '';
  const hasFooter = person !== undefined || facts.length > 0;
  return (
    <div
      className="flex min-w-0 flex-col gap-2 px-0.5 pt-1 pb-1.5 text-xs"
      data-testid={testId}
      data-layout={layout}
    >
      <div className="flex h-4 min-w-0 items-center gap-2 fg-tertiary">
        <span
          className={`inline-flex min-w-0 items-center gap-2 ${ink ?? 'fg-primary'}`}
        >
          <span
            className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm"
            skullet-block=""
          >
            {Icon ? <Icon size="sm" /> : null}
          </span>
          <span className={`truncate ${leadInk ?? ''}`}>{lead}</span>
        </span>
        {context.map((item, index) => (
          <span key={index} className="min-w-0 truncate">
            {item}
          </span>
        ))}
        {trailing ? <span className="ml-auto shrink-0">{trailing}</span> : null}
      </div>
      {title ? (
        <p className={`${replay}line-clamp-2 break-words fg-primary`}>
          {title}
        </p>
      ) : null}
      {detail ? (
        <p className={`${replay}line-clamp-3 break-words fg-tertiary`}>
          {detail}
        </p>
      ) : null}
      {note}
      {hasFooter ? (
        <div className="flex min-w-0 items-center gap-2 pt-4">
          {person ? (
            <span className="flex min-w-0 flex-1 items-center gap-2 fg-secondary">
              <DisplayAvatar
                name={person}
                image={personImage}
                size="xs"
                glyph={<PersonSilhouette />}
              />
              <span className={`${replay}truncate`}>{person}</span>
            </span>
          ) : null}
          {facts.length > 0 ? (
            <span className="ml-auto flex shrink-0 items-center gap-2">
              {facts}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
