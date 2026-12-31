'use client';

import type { ComponentPropsWithoutRef, JSX } from 'react';
import type { DigestReportData } from '@canopy/protocol/settings';
import { Markdown, markdownOptions } from '@canopy/ui-shared';
import { TextLink } from '@canopy/ui-shared/components';
import type { MarkdownOverrides } from '@canopy/ui-shared';
import { GITHUB_PR_URL_PATTERN } from '@canopy/protocol/settings/digest-report';
import { DigestReportFrame } from './digest-report-frame';

/**
 * Whether this surface may render navigable links.
 *
 * `'inert'` is the default so a new surface that forgets to choose fails
 * closed: the public share page must never hand an anonymous viewer a live
 * link into a private repo, nor a member profile URL.
 */
export type DigestLinkPolicy = 'interactive' | 'inert';

// Digest bodies are first-party generated content, but the narrative is written
// by an LLM over user data, so anchors are rendered as inert text rather than
// navigable ones — the same treatment the shared plan view gives plan bodies.
/**
 * Images are neutralized on BOTH link policies, not just the inert one.
 *
 * Unlike an anchor, an `<img>` needs no click to leak: rendering one issues an
 * external request the moment the page paints, which for the anonymous share
 * page means an arbitrary third party learns a viewer opened the digest. The
 * assembly-time strip in `model-text.ts` removes embed syntax, but that is a
 * text transform over untrusted input and a miss there should not become a
 * network request — so the render layer refuses to build an `img` element at
 * all. This override, not the strip, is the actual boundary for embeds.
 *
 * Nothing legitimate is lost: no digest section ever emits an image.
 */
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

/**
 * Only an exact GitHub pull-request URL is allowed through on an authenticated
 * surface.
 *
 * Shared with `model-text` rather than redeclared so the two layers cannot
 * drift: that module decides what may be WRITTEN into a stored body (it
 * validates `prUrl` before emitting an anchor at all), and this check decides
 * what may become NAVIGABLE at render time. Same shape, enforced twice.
 */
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

/** The report fields every digest surface renders (`@canopy/protocol/settings`). */
export type { DigestReportData };

interface DigestReportProps {
  digest: DigestReportData;
  /**
   * Defaults to `'inert'` so a surface that forgets to opt in cannot leak a
   * live link. The public share page relies on this default being safe.
   */
  linkPolicy?: DigestLinkPolicy;
  /**
   * Organization id used to build member profile hrefs in the Team list. Only
   * the protected org digest page supplies it; without it the rows render as
   * plain text.
   */
  orgId?: string | null;
}

/**
 * Full digest report: period header, headline metric strip, and the assembled
 * markdown body. Client component only because the shared `Markdown` renderer
 * is a client component; all data is passed in from the page. The headline,
 * body and contributor names carry the host's replay block class.
 *
 * The executive summary is deliberately NOT rendered separately here. It is
 * already the first section of `bodyMarkdown` (assembled server-side from the
 * model's `sections`), and duplicating it would show the same two paragraphs
 * twice. The email is the surface that carries the summary alone.
 */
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
