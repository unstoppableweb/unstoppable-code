import type { JSX } from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { LIVE_COLLABORATION_JOIN_PATH_PREFIX } from '@canopy/protocol';
import { isUuid } from '@canopy/protocol/uuid';
import { PublicPageShell } from '@/components/profile/PublicPageShell';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { buildBrandMetadata } from '@/lib/metadata';
import { getRequestOrigin } from '@/lib/request-origin';
import { JoinLiveCollaboration } from './join-live-collaboration';

interface JoinLiveCollaborationPageProps {
  params: Promise<{ shareId: string }>;
}

export async function generateMetadata({
  params,
}: JoinLiveCollaborationPageProps): Promise<Metadata> {
  const [{ shareId }, brand, origin] = await Promise.all([
    params,
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  return buildBrandMetadata({
    brand,
    origin,
    title: 'Join live collaboration',
    url: new URL(
      `${LIVE_COLLABORATION_JOIN_PATH_PREFIX}/${encodeURIComponent(shareId)}`,
      origin,
    ),
    index: false,
    follow: false,
  });
}

export default async function JoinLiveCollaborationPage({
  params,
}: JoinLiveCollaborationPageProps): Promise<JSX.Element> {
  const { shareId } = await params;
  if (!isUuid(shareId)) notFound();
  const brand = await getBrandForCurrentRequest();
  return (
    <PublicPageShell>
      <JoinLiveCollaboration
        scheme={brand.internalName}
        shareId={shareId.toLowerCase()}
      />
    </PublicPageShell>
  );
}
