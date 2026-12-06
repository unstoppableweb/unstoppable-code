import type { JSX } from 'react';
import { Markdown, Stack } from '@canopy/ui-shared/components';
import type { MarkdownOptions } from '@canopy/ui-shared/components/Markdown';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import {
  INLINE_PLAN_MARKDOWN_OPTIONS,
  PLAN_MARKDOWN_OPTIONS,
  stripPlanTitleLine,
} from './plan-markdown';

interface PlanCardPreviewProps {
  readonly title: string;
  readonly content: string | undefined;
  /** Labels the card's own button, when the card opens the plan. */
  readonly titleId?: string;
  /** A host's own Markdown policy for this plan, such as a paired one's. */
  readonly titleOptions?: MarkdownOptions;
  readonly bodyOptions?: MarkdownOptions;
  readonly bodyTestId?: string;
  readonly className?: string;
}

/**
 * A plan card's title and its first lines, the same on desktop and web
 * (CAN-8960). The title can come from the plan's own text, so it is masked
 * in session replay, and the body is kept out of it.
 */
export function PlanCardPreview({
  title,
  content,
  titleId,
  titleOptions = INLINE_PLAN_MARKDOWN_OPTIONS,
  bodyOptions = PLAN_MARKDOWN_OPTIONS,
  bodyTestId,
  className,
}: PlanCardPreviewProps): JSX.Element {
  const body = stripPlanTitleLine(content);
  return (
    <Stack gap="tight" className={className}>
      <div
        className={`${REPLAY_MASK_CLASS} truncate text-s font-semibold fg-primary`}
        id={titleId}
      >
        <Markdown options={titleOptions}>{title}</Markdown>
      </div>
      {body && (
        <div
          className={`${REPLAY_BLOCK_CLASS} prose prose-sm [--tw-prose-body:var(--fg-primary)] dark:prose-invert line-clamp-3 max-w-none text-xs leading-5 fg-secondary prose-p:my-0 prose-pre:my-0 prose-code:fg-success prose-code:before:content-none prose-code:after:content-none prose-headings:text-xs prose-headings:fg-primary/80 prose-strong:fg-primary/80 prose-li:my-0`}
          // Datadog replays web Remote Control and ignores the class above.
          data-dd-privacy="hidden"
          data-testid={bodyTestId}
        >
          <Markdown options={bodyOptions}>{body}</Markdown>
        </div>
      )}
    </Stack>
  );
}
