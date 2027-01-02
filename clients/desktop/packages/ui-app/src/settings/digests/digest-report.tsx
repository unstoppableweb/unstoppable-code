'use client';

import type { ComponentPropsWithoutRef, JSX } from 'react';
import type { DigestReportData } from '@canopy/protocol/settings';
import { Markdown, markdownOptions } from '@canopy/ui-shared';
import { TextLink } from '@canopy/ui-shared/components';
import type { MarkdownOverrides } from '@canopy/ui-shared';
import { GITHUB_PR_URL_PATTERN } from '@canopy/protocol/settings/digest-report';
import { DigestReportFrame } from './digest-report-frame';

export type DigestLinkPolicy = 'interactive' | 'inert';

function inertImage({ alt }: ComponentPropsWithoutRef<'img'>): JSX.Element {
  return <span>{alt}</span>;
}

const DIGEST_MARKDOWN_COMPONENTS: MarkdownOverrides = {
  a({ children }): JSX.Element {
    return <span>{children}</span>;
  },
  img: inertImage,
};
const DIGEST_MARKDOWN_OPTIONS = markdownOptions(DIGEST_MARKDOWN_COMPONENTS);

const INTERACTIVE_MARKDOWN_COMPONENTS: MarkdownOverrides = {
  img: inertImage,
  a({ children, href }: ComponentPropsWithoutRef<'a'>): JSX.Element {
    return typeof href === 'string' && GITHUB_PR_URL_PATTERN.test(href) ? (
      <TextLink
        variant="inline"
        href={href}
        target="_blank"
        rel="noreferrer noopener"
      >
        {children}
      </TextLink>
    ) : (
      <span>{children}</span>
    );
  },
};
const INTERACTIVE_MARKDOWN_OPTIONS = markdownOptions(
  INTERACTIVE_MARKDOWN_COMPONENTS,
);

export type { DigestReportData };

interface DigestReportProps {
  digest: DigestReportData;
  linkPolicy?: DigestLinkPolicy;
  orgId?: string | null;
}

export function DigestReport({
  digest,
  linkPolicy = 'inert',
  orgId = null,
}: DigestReportProps): JSX.Element {
  const interactive = linkPolicy === 'interactive';
  const markdownOpts = interactive
    ? INTERACTIVE_MARKDOWN_OPTIONS
    : DIGEST_MARKDOWN_OPTIONS;
  return (
    <DigestReportFrame
      digest={digest}
      memberLinksOrgId={interactive ? orgId : null}
      renderMarkdown={(markdown) => (
        <Markdown options={markdownOpts}>{markdown}</Markdown>
      )}
    />
  );
}
