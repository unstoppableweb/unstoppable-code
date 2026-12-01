import type { JSX } from 'react';
import {
  DocumentProse,
  ServerMarkdown as Markdown,
  markdownOptions,
} from '@canopy/ui-shared/components/Markdown';

const BLOG_MARKDOWN_OPTIONS = markdownOptions();

// Theme-aware prose container, matching the shared skill/plan viewers.

export interface ArticleBodyProps {
  /** Raw markdown body from the compiled content module. */
  body: string;
  /** Route-test hook; each markdown silo passes its own. */
  testId?: string;
}

/**
 * Server-rendered post body.
 *
 * Rendered on the server (no client boundary) so the article text is present in
 * the initial HTML for crawlers and for readers with JS disabled.
 */
export function ArticleBody({
  body,
  testId = 'blog-article-body',
}: ArticleBodyProps): JSX.Element {
  return (
    <DocumentProse variant="article" data-testid={testId}>
      <Markdown options={BLOG_MARKDOWN_OPTIONS}>{body}</Markdown>
    </DocumentProse>
  );
}
