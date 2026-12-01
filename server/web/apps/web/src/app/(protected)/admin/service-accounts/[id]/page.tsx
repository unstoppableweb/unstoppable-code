import type { JSX } from 'react';
import { ServiceAccountDetailPanel } from '@/components/admin/service-account-detail-panel';

/**
 * Detail page for a single service account. Passes the route's public UUID
 * through to the client panel, which loads the account and its API keys.
 */
export default async function ServiceAccountDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<JSX.Element> {
  const { id } = await params;
  return <ServiceAccountDetailPanel accountId={id} />;
}
