import type { JSX } from 'react';
import { ServiceAccountDetailPanel } from '@/components/admin/service-account-detail-panel';

export default async function ServiceAccountDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<JSX.Element> {
  const { id } = await params;
  return <ServiceAccountDetailPanel accountId={id} />;
}
