import Link from 'next/link';
import type { JSX } from 'react';
import { MarketingPhotoAvatar } from '@/components/marketing-photo-avatar';
import type { BlogAuthor } from '@/content/blog/authors';
import { formatBlogDate } from '@/lib/blog/blog-presentation';

export interface AuthorBylineProps {
  authorId: string;
  author: BlogAuthor | undefined;
  /** Publication date in `YYYY-MM-DD` form. */
  date: string;
  /** Revision date, rendered only when the post has been updated. */
  updated?: string;
  /** Renders the author bio beneath the name. Used on the article page. */
  showBio?: boolean;
}

/**
 * Author attribution line.
 *
 * `author` is optional because the registry is hand-maintained: the content
 * generator rejects unknown ids at build time, but a byline that throws on a
 * missing entry would take a whole page down for a registry typo. Degrading to
 * the date alone keeps the article readable.
 */
export function AuthorByline({
  author,
  authorId,
  date,
  showBio = false,
  updated,
}: AuthorBylineProps): JSX.Element {
  return (
    <div
      className="flex items-center gap-3"
      data-testid={`blog-author-byline-${authorId}`}
    >
      {author !== undefined && (
        <MarketingPhotoAvatar
          name={author.name}
          src={author.avatar}
          size="xl"
        />
      )}
      <div className="flex flex-col gap-0.5 text-s">
        {author !== undefined && (
          <Link
            className="fg-primary font-medium no-underline"
            href={`/blog/authors/${authorId}`}
          >
            {author.name}
          </Link>
        )}
        <p className="fg-secondary m-0">
          {author !== undefined && <span>{author.title} · </span>}
          <time dateTime={date}>{formatBlogDate(date)}</time>
          {updated !== undefined && (
            <span>
              {' · Updated '}
              <time dateTime={updated}>{formatBlogDate(updated)}</time>
            </span>
          )}
        </p>
        {showBio && author !== undefined && author.bio !== undefined && (
          <p className="fg-secondary m-0">{author.bio}</p>
        )}
      </div>
    </div>
  );
}
