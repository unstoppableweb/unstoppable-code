import Link from 'next/link';
import type { JSX } from 'react';
import { SUPPORT_INDEX_PATH } from '@/lib/support/support-paths';
import styles from '@/components/support/support-pages.module.css';

export interface SupportBreadcrumbTrailItem {
  label: string;
  href: string;
}

export interface SupportBreadcrumbProps {
  /** Ancestors after the Support root; the current page is not repeated. */
  trail?: readonly SupportBreadcrumbTrailItem[];
}

/** Visible counterpart to the BreadcrumbList structured data. */
export function SupportBreadcrumb({
  trail = [],
}: SupportBreadcrumbProps): JSX.Element {
  const items = [{ href: SUPPORT_INDEX_PATH, label: 'Support' }, ...trail];
  return (
    <nav aria-label="Breadcrumb">
      <ol
        className={`${styles.breadcrumb ?? ''} text-s`}
        data-testid="support-breadcrumb"
      >
        {items.map((item, index) => (
          <li className="flex items-center gap-2" key={item.href}>
            {index > 0 && <span aria-hidden>/</span>}
            <Link
              className={`${styles.breadcrumbLink ?? ''} font-medium`}
              href={item.href}
            >
              {item.label}
            </Link>
          </li>
        ))}
      </ol>
    </nav>
  );
}
