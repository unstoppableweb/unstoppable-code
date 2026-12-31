import { Tooltip } from '../primitives/Tooltip';

import type { JSX, ReactNode } from 'react';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { ChoiceField } from '../primitives/Choice';
import {
  SPACE_ROLE_GAP_CLASS,
  Stack,
  type SpaceRole,
} from '../primitives/Stack';

const LAYOUT_CLASS = {
  selection: 'gap-2 py-1',
  queue: 'justify-between gap-4 py-3',
} as const;

const INDENT_CLASS = {
  none: '',
  group: 'pl-6',
  worktree: 'pl-12',
} as const;

export interface InterruptedSessionRowSelection {
  readonly id: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly onChange: () => void;
  readonly describedBy?: string;
  readonly testId?: string;
}

export interface InterruptedSessionRowProps {
  title: string;
  selection?: InterruptedSessionRowSelection;
  titleId?: string;
  replayMaskTitle?: boolean;
  context?: ReactNode;
  replayMaskContext?: boolean;
  metadata?: ReactNode;
  metadataId?: string;
  metadataTestId?: string;
  secondaryMetadata?: ReactNode;
  replayMaskSecondaryMetadata?: boolean;
  children?: ReactNode;
  childrenGap?: SpaceRole;
  leading?: ReactNode;
  trailing?: ReactNode;
  disabled?: boolean;
  layout?: keyof typeof LAYOUT_CLASS;
  indent?: keyof typeof INDENT_CLASS;
  as?: 'div' | 'li';
  role?: string;
  'aria-live'?: 'off' | 'polite' | 'assertive';
  separated?: boolean;
  'data-testid'?: string;
}

export function InterruptedSessionRow({
  title,
  selection,
  titleId,
  replayMaskTitle = false,
  context,
  replayMaskContext = false,
  metadata,
  metadataId,
  metadataTestId,
  secondaryMetadata,
  replayMaskSecondaryMetadata = false,
  children,
  childrenGap,
  leading,
  trailing,
  disabled = false,
  layout = 'selection',
  indent = 'none',
  as: Element = 'div',
  role,
  'aria-live': ariaLive,
  separated = false,
  'data-testid': testId,
}: InterruptedSessionRowProps): JSX.Element {
  const titleClass = `block truncate text-s ${disabled ? 'fg-secondary' : 'fg-primary'} ${replayMaskTitle ? REPLAY_MASK_CLASS : ''}`;
  const titleTooltip = replayMaskTitle ? undefined : title;
  const titleContent = selection ? (
    <ChoiceField
      id={selection.id}
      checked={selection.checked}
      disabled={selection.disabled}
      onChange={selection.onChange}
      aria-describedby={selection.describedBy}
      data-testid={selection.testId}
      label={
        <Tooltip
          label={titleTooltip}
          clamp
          replayBlock
          disabled={!titleTooltip}
          className="min-w-0 max-w-full"
          allowShrink
        >
          <span id={titleId} className={titleClass}>
            {title}
          </span>
        </Tooltip>
      }
    />
  ) : (
    <Tooltip
      label={titleTooltip}
      clamp
      replayBlock
      disabled={!titleTooltip}
      className="min-w-0 max-w-full"
      allowShrink
    >
      <span tabIndex={0} id={titleId} className={titleClass}>
        {title}
      </span>
    </Tooltip>
  );
  const metadataContent = (
    <>
      {context ? (
        <p
          title={
            !replayMaskContext && typeof context === 'string'
              ? context
              : undefined
          }
          className={`truncate text-xs fg-secondary ${replayMaskContext ? REPLAY_MASK_CLASS : ''}`}
        >
          {context}
        </p>
      ) : null}
      {metadata ? (
        <p
          id={metadataId}
          data-testid={metadataTestId}
          className="text-xs text-pretty fg-secondary"
        >
          {metadata}
        </p>
      ) : null}
      {secondaryMetadata ? (
        <p
          className={`break-words text-xs text-pretty fg-secondary ${replayMaskSecondaryMetadata ? REPLAY_MASK_CLASS : ''}`}
        >
          {secondaryMetadata}
        </p>
      ) : null}
    </>
  );
  return (
    <Element
      data-testid={testId}
      role={role}
      aria-live={ariaLive}
      className={`flex items-start ${LAYOUT_CLASS[layout]} ${INDENT_CLASS[indent]}${separated ? ' border-t' : ''}`}
    >
      {selection ? null : leading}
      <div className="min-w-0 flex-1">
        {childrenGap === undefined ? (
          <>
            {titleContent}
            <div className={selection ? 'pl-6' : undefined}>
              {metadataContent}
              {children}
            </div>
          </>
        ) : (
          <Stack gap={childrenGap}>
            <div>
              {titleContent}
              <div className={selection ? 'pl-6' : undefined}>
                {metadataContent}
              </div>
            </div>
            <div
              className={`flex flex-col ${SPACE_ROLE_GAP_CLASS[childrenGap]} empty:hidden ${selection ? 'pl-6' : ''}`}
            >
              {children}
            </div>
          </Stack>
        )}
      </div>
      {trailing}
    </Element>
  );
}
