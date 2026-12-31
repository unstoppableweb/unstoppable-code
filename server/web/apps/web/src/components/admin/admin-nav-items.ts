import { Bot, LayoutDashboard } from 'lucide-react';
import { pathSegments } from '@/components/settings-nav/settings-path';

export type AdminNavKey = 'overview' | 'service-accounts';

export interface AdminNavItem {
  readonly key: AdminNavKey;
  readonly label: string;
  readonly href: string;
  readonly icon: typeof LayoutDashboard;
}

export const ADMIN_NAV_ITEMS: readonly AdminNavItem[] = [
  { key: 'overview', label: 'Overview', href: '/admin', icon: LayoutDashboard },
  {
    key: 'service-accounts',
    label: 'Service accounts',
    href: '/admin/service-accounts',
    icon: Bot,
  },
];

export function matchAdminNavKey(
  pathname: string | null | undefined,
): AdminNavKey | null {
  const [root, section] = pathSegments(pathname);
  if (root !== 'admin') return null;
  if (section === undefined || section === 'pending-accounts')
    return 'overview';
  return section === 'service-accounts' ? 'service-accounts' : null;
}
