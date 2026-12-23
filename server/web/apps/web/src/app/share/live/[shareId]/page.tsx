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
    // A personal invitation link: never for a search index.
    index: false,
    follow: false,
  });
}

/**
 * Where the live collaboration invite email's Join lands (CAN-10741): it
 * hands the share to the desktop app, which opens it only when the signed-in
 * person's own "Collaborating with you" list holds it. The page reads
 * nothing about the share, so it says nothing about whether an id names one,
 * and it needs no web session: the person may be signed in only on desktop.
 */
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
