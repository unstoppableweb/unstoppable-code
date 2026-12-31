import { type JSX } from 'react';

import { Markdown, type MarkdownProps } from './Markdown';
import { EmptyStateText, ErrorBanner } from '../primitives/StatusBlocks';
import { CenteredLoadingSpinner } from '../primitives/CenteredLoadingSpinner';
import { DelayedLoadingPlaceholder } from './DelayedLoadingPlaceholder';
import { DocumentProse } from './DocumentProse';
import { Divider } from '../primitives/Surface';
import {
  FrontmatterBlock,
  visibleFrontmatterEntries,
} from './FrontmatterBlock';

export type FrontmatterValue = unknown;

export interface MarkdownFrontmatterContentProps {
  readonly markdownOptions?: MarkdownProps['options'];
  readonly loading: boolean;
  readonly error: string;
  readonly errorDetails?: string;
  readonly content: {
    readonly frontmatter: Record<string, FrontmatterValue>;
    readonly body: string;
  } | null;
  readonly emptyText: string;
  readonly onRetry?: () => void;
}

export function MarkdownFrontmatterContent({
  markdownOptions,
  loading,
  error,
  errorDetails,
  content,
  emptyText,
  onRetry,
}: MarkdownFrontmatterContentProps): JSX.Element {
  const frontmatterEntries = content
    ? visibleFrontmatterEntries(content.frontmatter)
    : [];

  return (
    <>
      {loading && (
        <DelayedLoadingPlaceholder>
          <CenteredLoadingSpinner spacing="section" />
        </DelayedLoadingPlaceholder>
      )}
      <ErrorBanner
        errorSource="markdown-frontmatter"
        error={error}
        {...(errorDetails ? { details: errorDetails } : {})}
        onRetry={onRetry}
      />
      {content && !loading && (
        <div className="flex flex-col gap-4">
          {frontmatterEntries.length > 0 && (
            <FrontmatterBlock frontmatter={content.frontmatter} />
          )}
          {frontmatterEntries.length > 0 && content.body.trim() && <Divider />}
          {content.body.trim() && (
            <DocumentProse variant="archive">
              <Markdown options={markdownOptions}>{content.body}</Markdown>
            </DocumentProse>
          )}
          {!content.body.trim() && frontmatterEntries.length === 0 && (
            <p className="py-8 text-center text-s">
              <EmptyStateText title={emptyText} tone="secondary" />
            </p>
          )}
        </div>
      )}
    </>
  );
}
