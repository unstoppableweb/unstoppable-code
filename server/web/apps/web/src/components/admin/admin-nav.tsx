'use client';

import type { JSX } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ScrollableTabStrip } from '@/components/team/ScrollableTabStrip';
import {
  ADMIN_NAV_ITEMS,
  matchAdminNavKey,
} from '@/components/admin/admin-nav-items';

/**
 * Route-based tab strip for the Admin pages (Overview / Service accounts),
 * mirroring the account page tabs. Active state is derived from the current
 * pathname so each tab is a real, deep-linkable route rather than client-only
 * state.
 */
export function AdminNav(): JSX.Element {
  const pathname = usePathname();
  // Unknown admin sub-routes keep the strip's historical Overview fallback.
  const active = matchAdminNavKey(pathname) ?? 'overview';

  return (
    <ScrollableTabStrip className="border-b">
      <nav
        className="flex gap-1"
        data-testid="admin-tabs"
        aria-label="Admin views"
      >
        {ADMIN_NAV_ITEMS.map((tab) => {
          const isActive = tab.key === active;
          const Icon = tab.icon;
          return (
            <Link
              key={tab.key}
              href={tab.href}
              data-testid={`admin-tab-${tab.key}`}
              aria-current={isActive ? 'page' : undefined}
              className={`-mb-px inline-flex shrink-0 items-center gap-2 whitespace-nowrap border-b-2 px-3 py-2 text-s font-medium transition-colors ${
                isActive
                  ? 'border-fg-primary fg-primary'
                  : 'border-transparent fg-secondary hover:fg-primary'
              }`}
            >
              <Icon size={14} />
              {tab.label}
            </Link>
          );
        })}
      </nav>
    </ScrollableTabStrip>
  );
}
