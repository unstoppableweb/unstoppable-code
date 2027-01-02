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
  readonly titleId?: string;
  readonly titleOptions?: MarkdownOptions;
  readonly titleAsText?: boolean;
  readonly bodyAsText?: boolean;
  readonly bodyOptions?: MarkdownOptions;
  readonly bodyTestId?: string;
  readonly className?: string;
}

export function PlanCardPreview({
  title,
  content,
  titleId,
  titleOptions = INLINE_PLAN_MARKDOWN_OPTIONS,
  titleAsText = false,
  bodyAsText = false,
  bodyOptions = PLAN_MARKDOWN_OPTIONS,
  bodyTestId,
  className,
}: PlanCardPreviewProps): JSX.Element {
  const body = stripPlanTitleLine(content, { keepIndent: bodyAsText });
  return (
    <Stack gap="tight" className={className}>
      <div
        className={`${REPLAY_MASK_CLASS} truncate text-s font-medium fg-primary`}
        id={titleId}
      >
        {titleAsText ? (
          title
        ) : (
          <Markdown options={titleOptions}>{title}</Markdown>
        )}
      </div>
      {body && (
        <div
          className={`${REPLAY_BLOCK_CLASS} ${bodyAsText ? 'whitespace-pre-wrap ' : ''}prose prose-sm [--tw-prose-body:var(--fg-primary)] dark:prose-invert line-clamp-3 max-w-none text-xs leading-5 fg-secondary prose-p:my-0 prose-pre:my-0 prose-code:fg-success prose-code:before:content-none prose-code:after:content-none prose-headings:text-xs prose-headings:fg-primary/80 prose-strong:fg-primary/80 prose-li:my-0`}
          data-dd-privacy="hidden"
          data-testid={bodyTestId}
        >
          {bodyAsText ? (
            body
          ) : (
            <Markdown options={bodyOptions}>{body}</Markdown>
          )}
        </div>
      )}
    </Stack>
  );
}
