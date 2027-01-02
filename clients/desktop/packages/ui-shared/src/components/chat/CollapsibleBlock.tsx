import { REPLAY_BLOCK_CLASS } from '../../lib/replay-privacy';
import { useState, type JSX, type ReactNode } from 'react';
import { LightbulbIcon } from '../../icons/AppIcons';
import { STEP_ROW_BODY_CLASS, StepRow } from './StepRow';

function blockedHeadline(headline: string | undefined): ReactNode {
  return headline === undefined ? undefined : (
    <span className={REPLAY_BLOCK_CLASS}>{headline}</span>
  );
}

export interface CollapsibleBlockProps {
  forceExpanded?: boolean;
  label: string;
  content: string;
  icon?: ReactNode;
  running?: boolean;
  doneLabel?: string;
}

const HEADLINE_PATTERN = /^\s*\*\*([^*\n]+)\*\*\s*$/gm;

export function thinkingHeadline(content: string): string | undefined {
  let headline: string | undefined;
  for (const match of content.matchAll(HEADLINE_PATTERN)) {
    const text = match[1]?.trim();
    if (text) headline = text;
  }
  return headline;
}

export function CollapsibleBlockBody({
  content,
  nested = false,
}: {
  content: string;
  nested?: boolean;
}): JSX.Element {
  return (
    <div
      className={`${REPLAY_BLOCK_CLASS} ${nested ? 'pb-1 text-s' : STEP_ROW_BODY_CLASS} max-h-75 overflow-auto whitespace-pre-wrap break-words fg-tertiary`}
      data-chat-reveal-body=""
      data-testid="chat-thought-text"
    >
      {content.trim()}
    </div>
  );
}

export function CollapsibleBlock({
  label,
  content,
  icon,
  forceExpanded = false,
  running = false,
  doneLabel,
}: CollapsibleBlockProps): JSX.Element {
  const [open, setIsOpen] = useState(false);
  const isOpen = forceExpanded || open;

  return (
    <div data-chat-disclosure="">
      <StepRow
        step
        icon={icon ?? <LightbulbIcon />}
        label={
          running
            ? (blockedHeadline(thinkingHeadline(content)) ?? label)
            : (doneLabel ?? label)
        }
        running={running}
        expandable
        isOpen={isOpen}
        onToggle={(): void => setIsOpen((prev) => !prev)}
      />
      {isOpen && <CollapsibleBlockBody content={content} />}
    </div>
  );
}
