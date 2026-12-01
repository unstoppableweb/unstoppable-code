import type { JSX } from 'react';
import { ServiceAccountsPanel } from '@/components/admin/service-accounts-panel';

/**
 * Service accounts tab of the Admin area. The admin layout owns the guard and
 * chrome; this page renders only the client management panel.
 */
export default function ServiceAccountsPage(): JSX.Element {
  return <ServiceAccountsPanel />;
}
