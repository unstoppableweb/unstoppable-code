'use client';

import { ControlButton } from '@canopy/ui-shared/components';

import { Facebook, Linkedin, Mail } from 'lucide-react';
import { CheckIcon, CopyIcon } from '@canopy/ui-shared/icons';
import { Tooltip, useCopyToClipboard } from '@canopy/ui-shared';
import { useCallback, type JSX, type ReactNode } from 'react';
import { XIcon } from '@/components/x-icon';
import styles from '@/components/blog/article-page.module.css';

export interface ArticleShareProps {
  title: string;
  url: string;
}

interface ShareDestination {
  href: string;
  icon: ReactNode;
  label: string;
}

/** Direct sharing controls for a canonical public blog URL. */
export function ArticleShare({ title, url }: ArticleShareProps): JSX.Element {
  const destinations: readonly ShareDestination[] = [
    {
      href: `https://x.com/intent/post?${new URLSearchParams({ text: title, url }).toString()}`,
      icon: <XIcon size="lg" />,
      label: 'Share on X',
    },
    {
      href: `https://www.linkedin.com/sharing/share-offsite/?${new URLSearchParams({ url }).toString()}`,
      icon: <Linkedin aria-hidden="true" size={19} />,
      label: 'Share on LinkedIn',
    },
    {
      href: `https://www.facebook.com/sharer/sharer.php?${new URLSearchParams({ u: url }).toString()}`,
      icon: <Facebook aria-hidden="true" size={19} />,
      label: 'Share on Facebook',
    },
    {
      href: `mailto:?${new URLSearchParams({ body: url, subject: title }).toString()}`,
      icon: <Mail aria-hidden="true" size={19} />,
      label: 'Share by email',
    },
  ];

  return (
    <aside
      aria-label="Share this article"
      className={styles.shareSection}
      data-testid="blog-share-section"
    >
      <p className={styles.shareLabel}>Share this article:</p>
      <ul className={styles.shareActions}>
        {destinations.map(({ href, icon, label }) => (
          <li key={label}>
            <a
              aria-label={label}
              className={styles.shareAction}
              href={href}
              rel="noopener noreferrer"
              target="_blank"
              title={label}
            >
              {icon}
            </a>
          </li>
        ))}
        <li>
          <CopyArticleLink url={url} />
        </li>
      </ul>
    </aside>
  );
}

/**
 * The copy action in the share row. It shares the copy behavior with the
 * app's `CopyButton` but keeps the row's own chrome, the same as the share
 * links beside it.
 */
function CopyArticleLink({ url }: { url: string }): JSX.Element {
  const { copied, copy } = useCopyToClipboard();
  const handleClick = useCallback((): void => {
    void copy(url);
  }, [copy, url]);
  const name = copied ? 'Article link copied' : 'Copy article link';
  return (
    <Tooltip label={name}>
      <ControlButton
        presentation="blog-copy-link"
        type="button"
        aria-label={name}
        data-testid="blog-share-copy-link"
        onClick={handleClick}
      >
        {copied ? (
          <CheckIcon size="xl" aria-hidden="true" />
        ) : (
          <CopyIcon size="xl" />
        )}
      </ControlButton>
    </Tooltip>
  );
}
