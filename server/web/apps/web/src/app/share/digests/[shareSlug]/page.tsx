import { cache, type JSX } from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { digestSharePath } from '@canopy/protocol/digests';
import { PublicPageShell } from '@/components/profile/PublicPageShell';
import { DigestReport } from '@/components/digests/digest-report';
import { formatDigestPeriod } from '@/components/digests/digest-format';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { isDigestsEnabled } from '@/lib/feature-flags/digests';
import { buildBrandMetadata } from '@/lib/metadata';
import { getRequestOrigin } from '@/lib/request-origin';
import {
  DigestReadError,
  loadSharedDigest,
} from '@/lib/digests/digest-read-service';

interface DigestSharePageProps {
  params: Promise<{ shareSlug: string }>;
}

const loadVisibleSharedDigest = cache(async (shareSlug: string) => {
  if (!(await isDigestsEnabled('digest-share-page'))) return null;
  try {
    return await loadSharedDigest(shareSlug);
  } catch (error) {
    if (error instanceof DigestReadError) return null;
    throw error;
  }
});

export async function generateMetadata({
  params,
}: DigestSharePageProps): Promise<Metadata> {
  const { shareSlug } = await params;
  const [digest, brand, origin] = await Promise.all([
    loadVisibleSharedDigest(shareSlug),
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  const description = digest
    ? `${formatDigestPeriod(digest.periodStart, digest.periodEnd)} work digest`
    : undefined;
  return buildBrandMetadata({
    brand,
    origin,
    ...(digest?.headline ? { title: digest.headline } : {}),
    ...(description ? { description } : {}),
    url: new URL(digestSharePath(shareSlug), origin),
    index: false,
    follow: false,
  });
}

export default async function DigestSharePage({
  params,
}: DigestSharePageProps): Promise<JSX.Element> {
  const { shareSlug } = await params;
  const digest = await loadVisibleSharedDigest(shareSlug);
  if (!digest) notFound();

  return (
    <PublicPageShell>
      <article
        className="mx-auto w-full max-w-3xl px-4 py-12 sm:px-6 lg:px-8"
        data-testid="digest-share-page"
      >
        <DigestReport digest={digest} linkPolicy="inert" />
      </article>
    </PublicPageShell>
  );
}
