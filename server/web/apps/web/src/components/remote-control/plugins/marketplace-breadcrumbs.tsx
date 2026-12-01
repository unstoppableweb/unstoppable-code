import { CustomizeBreadcrumbs } from '@canopy/ui-shared/components';
import type { JSX } from 'react';
import Link from 'next/link';

interface MarketplaceBreadcrumbsProps {
  items: readonly { label: string; href?: string; privateLabel?: boolean }[];
}

/** The shared Customize breadcrumb with Next.js links, as desktop renders it. */
export function MarketplaceBreadcrumbs({
  items,
}: MarketplaceBreadcrumbsProps): JSX.Element {
  return (
    <CustomizeBreadcrumbs
      testId="plugins-category-breadcrumbs"
      items={items.map((item, index) => ({
        key: `${index}:${item.label}`,
        label: item.label,
        ...(item.href ? { href: item.href } : {}),
        ...(item.privateLabel ? { privateLabel: true } : {}),
        ...(index === 0 && items.length > 1
          ? { testId: 'plugins-category-breadcrumb-root' }
          : {}),
      }))}
      renderLink={({ href, className, testId, children }) => (
        <Link href={href} className={className} data-testid={testId}>
          {children}
        </Link>
      )}
    />
  );
}
