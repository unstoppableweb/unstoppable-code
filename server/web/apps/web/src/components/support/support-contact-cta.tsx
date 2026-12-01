import Link from 'next/link';
import type { JSX } from 'react';
import { findPublishedSupportArticle } from '@/lib/support/support-corpus';
import { supportArticlePath } from '@/lib/support/support-paths';
import styles from '@/components/support/support-pages.module.css';

const CONTACT_ARTICLE = {
  category: 'troubleshooting',
  slug: 'contact-support',
} as const;

export interface SupportContactCtaProps {
  /**
   * The brand's support inbox (`supportContactEmail`). Null omits the call to
   * action: its only purpose is that address (CAN-7958).
   */
  email: string | null;
  /**
   * Hides the link to the contact article, for the contact article itself.
   */
  hideMoreLink?: boolean;
}

/**
 * Closing call to action on every help-center page. It sits after the
 * self-serve content so search and articles stay the first stop, and the
 * support inbox is the fallback.
 */
export function SupportContactCta({
  email,
  hideMoreLink = false,
}: SupportContactCtaProps): JSX.Element | null {
  if (email === null) return null;
  const contactArticle = hideMoreLink
    ? undefined
    : findPublishedSupportArticle(
        CONTACT_ARTICLE.category,
        CONTACT_ARTICLE.slug,
      );
  return (
    <section
      aria-labelledby="support-contact-heading"
      className={styles.contactCta}
      data-testid="support-contact-cta"
    >
      <div>
        <h2
          className={`${styles.sectionHeading ?? ''} ${styles.contactHeading ?? ''} text-lg font-medium`}
          id="support-contact-heading"
        >
          Still need help?
        </h2>
        <p className={`${styles.contactBody ?? ''} text-m leading-relaxed`}>
          {'Email our support team at '}
          <span className={styles.contactAddress}>{email}</span>
          {' and we’ll help you sort it out.'}
        </p>
      </div>
      <div className={styles.contactActions}>
        <a
          className={`${styles.contactButton ?? ''} text-s font-medium`}
          data-testid="support-contact-email-link"
          href={`mailto:${email}`}
        >
          Email support
        </a>
        {contactArticle !== undefined && (
          <Link
            className={`${styles.contactMoreLink ?? ''} text-s font-medium`}
            data-testid="support-contact-more-link"
            href={supportArticlePath(contactArticle)}
          >
            More ways to reach us
          </Link>
        )}
      </div>
    </section>
  );
}
