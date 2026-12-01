import { Bot, LayoutDashboard } from 'lucide-react';
import { pathSegments } from '@/components/settings-nav/settings-path';

export type AdminNavKey = 'overview' | 'service-accounts';

export interface AdminNavItem {
  readonly key: AdminNavKey;
  readonly label: string;
  readonly href: string;
  readonly icon: typeof LayoutDashboard;
}

/** Shared by the Admin tab strip and the settings rail. */
export const ADMIN_NAV_ITEMS: readonly AdminNavItem[] = [
  { key: 'overview', label: 'Overview', href: '/admin', icon: LayoutDashboard },
  {
    key: 'service-accounts',
    label: 'Service accounts',
    href: '/admin/service-accounts',
    icon: Bot,
  },
];

/**
 * The admin item a route belongs to. Service-account details sit below Service
 * accounts. Pending accounts, shown only under closed sign-up and so absent
 * from the tab strip, sits below Overview (CAN-8123). `null` outside `/admin`
 * and for unknown admin sub-routes.
 */
export function matchAdminNavKey(
  pathname: string | null | undefined,
): AdminNavKey | null {
  const [root, section] = pathSegments(pathname);
  if (root !== 'admin') return null;
  if (section === undefined || section === 'pending-accounts')
    return 'overview';
  return section === 'service-accounts' ? 'service-accounts' : null;
}
