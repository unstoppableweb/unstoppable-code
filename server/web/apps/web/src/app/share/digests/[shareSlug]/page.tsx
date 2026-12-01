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
  // Constant context key: `shareSlug` is the bearer capability for this whole
  // report, and LaunchDarkly transmits and retains evaluation-event context
  // keys. Passing the slug here would export the capability to a third party.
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

/** Anonymous capability page containing the complete shared report. */
export default async function DigestSharePage({
  params,
}: DigestSharePageProps): Promise<JSX.Element> {
  const { shareSlug } = await params;
  const digest = await loadVisibleSharedDigest(shareSlug);
  if (!digest) notFound();

  return (
    <PublicPageShell>
      {/*
        `article`, not `main`: `PublicPageShell` already renders the page's
        `<main>`, and a nested landmark is a spec violation that leaves screen
        readers with two "main" regions — on a page whose entire audience is
        anonymous link visitors. Matches the sibling skill share lander.
      */}
      <article
        className="mx-auto w-full max-w-3xl px-4 py-12 sm:px-6 lg:px-8"
        data-testid="digest-share-page"
      >
        {/*
          Explicit even though `'inert'` is the default: an anonymous viewer
          must never get a live link into a private repo or a member profile
          URL, so the guarantee is stated at the surface that needs it.
        */}
        <DigestReport digest={digest} linkPolicy="inert" />
      </article>
    </PublicPageShell>
  );
}
