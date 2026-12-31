'use client';

import type { ComponentPropsWithoutRef, JSX } from 'react';
import { Markdown } from './MarkdownClient';
import {
  markdownOptions,
  withSoftLineBreaks,
  type MarkdownOptions,
  type MarkdownOverrides,
} from './markdown-render';

export type DescriptionMarkdownSize = 'sm' | 'base';
export type DescriptionMarkdownTone = 'secondary' | 'primary';

export interface DescriptionMarkdownProps {
  readonly children: string;
  readonly className?: string;
  readonly size?: DescriptionMarkdownSize;
  readonly tone?: DescriptionMarkdownTone;
  readonly dataTestId?: string;
}

const DESCRIPTION_PROSE_BASE_CLASS =
  'prose [--tw-prose-bullets:var(--fg-tertiary)] [--tw-prose-counters:var(--fg-tertiary)] dark:prose-invert canopy-description-prose canopy-compact-prose max-w-prose break-words prose-li:my-0.5 prose-pre:overflow-x-auto prose-pre:bg-fg-primary/[0.06] prose-pre:fg-primary/80 prose-code:fg-primary prose-code:before:content-none prose-code:after:content-none prose-a:fg-accent prose-strong:fg-primary [&>:first-child]:mt-0 [&>:last-child]:mb-0';

const DESCRIPTION_PROSE_TONE_CLASS: Record<DescriptionMarkdownTone, string> = {
  secondary: '[--tw-prose-body:var(--fg-secondary)] fg-secondary',
  primary: '[--tw-prose-body:var(--fg-primary)] fg-primary',
};

const DESCRIPTION_PROSE_SIZE_CLASS: Record<DescriptionMarkdownSize, string> = {
  sm: 'prose-sm text-s',
  base: 'prose-base text-m',
};

function DescriptionHeading({
  children,
}: ComponentPropsWithoutRef<'h1'>): JSX.Element {
  return (
    <p data-description-heading="" className="font-semibold fg-primary">
      {children}
    </p>
  );
}

function DescriptionImage({
  alt,
}: ComponentPropsWithoutRef<'img'>): JSX.Element {
  return <>{alt ?? ''}</>;
}

const DESCRIPTION_LINK_REL = 'nofollow ugc noopener noreferrer';

const DESCRIPTION_OVERRIDES: MarkdownOverrides = {
  a: { component: 'a', props: { rel: DESCRIPTION_LINK_REL } },
  h1: DescriptionHeading,
  h2: DescriptionHeading,
  h3: DescriptionHeading,
  h4: DescriptionHeading,
  h5: DescriptionHeading,
  h6: DescriptionHeading,
  img: DescriptionImage,
};

const DESCRIPTION_MARKDOWN_OPTIONS: MarkdownOptions = withSoftLineBreaks(
  markdownOptions(DESCRIPTION_OVERRIDES),
);

export function DescriptionMarkdown({
  children,
  className,
  size = 'sm',
  tone = 'secondary',
  dataTestId,
}: DescriptionMarkdownProps): JSX.Element {
  const classes = [
    DESCRIPTION_PROSE_BASE_CLASS,
    DESCRIPTION_PROSE_SIZE_CLASS[size],
    DESCRIPTION_PROSE_TONE_CLASS[tone],
    className,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <div className={classes} data-testid={dataTestId}>
      <Markdown options={DESCRIPTION_MARKDOWN_OPTIONS}>{children}</Markdown>
    </div>
  );
}
