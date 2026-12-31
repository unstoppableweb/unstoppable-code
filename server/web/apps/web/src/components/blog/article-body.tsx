import type { JSX } from 'react';
import {
  DocumentProse,
  ServerMarkdown as Markdown,
  markdownOptions,
} from '@canopy/ui-shared/components/Markdown';

const BLOG_MARKDOWN_OPTIONS = markdownOptions();

export interface ArticleBodyProps {
  body: string;
  testId?: string;
}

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
