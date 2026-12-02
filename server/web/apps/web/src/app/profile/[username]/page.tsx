import type { JSX } from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { PublicPageShell } from '@/components/profile/PublicPageShell';
import { PublicProfileBody } from '@/components/profile/PublicProfileBody';
import { ProfileCta } from '@/components/profile/ProfileCta';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { getRequestOrigin } from '@/lib/request-origin';
import { buildBrandMetadata } from '@/lib/metadata';
import { PROFILE_PUBLIC_PATH } from '@/lib/account-api-contracts';
import { RouteJsonLd } from '@/components/seo/json-ld';
import { buildProfilePageJsonLd } from '@/lib/seo/structured-data';
import {
  loadProfileCtaVariant,
  loadPublicProfile,
  loadPublicProfileSharedItems,
} from './profile-page-data';

interface PageParams {
  params: Promise<{ username: string }>;
}

export async function generateMetadata({
  params,
}: PageParams): Promise<Metadata> {
  const { username } = await params;
  const [profile, brand, origin] = await Promise.all([
    loadPublicProfile(username),
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  if (!profile) {
    // Fail-closed: unknown and unpublished must be indistinguishable.
    return buildBrandMetadata({
      brand,
      origin,
      canonicalScope: 'app',
      index: false,
      follow: false,
    });
  }
  return buildBrandMetadata({
    brand,
    origin,
    title: profile.identity.name,
    description: profile.identity.bio ?? undefined,
    canonicalPath: PROFILE_PUBLIC_PATH(profile.identity.username),
    canonicalScope: 'app',
    // The profile's stats card, from the sibling `opengraph-image.tsx`.
    segmentImageFile: true,
  });
}

/**
 * Public opt-in profile page. Always renders (the page is public); the
 * surrounding chrome is session-aware via {@link PublicPageShell}, while the
 * profile body stays identical for signed-in and signed-out viewers. Every
 * negative path is a fail-closed `notFound()`.
 */
export default async function PublicProfilePage({
  params,
}: PageParams): Promise<JSX.Element> {
  const { username } = await params;
  const [profile, sharedItems, brand, origin, ctaVariant] = await Promise.all([
    loadPublicProfile(username),
    // Every reusable type the owner shares publicly. Like the CTA below, it
    // never decides whether the page 404s.
    loadPublicProfileSharedItems(username),
    getBrandForCurrentRequest(),
    getRequestOrigin(),
    // Viewer-state only. Never allowed to influence whether the page 404s — the
    // `notFound()` fail-closed path below stays keyed on `profile` alone.
    loadProfileCtaVariant(),
  ]);
  if (!profile) {
    notFound();
  }

  const profileUrl = new URL(
    PROFILE_PUBLIC_PATH(profile.identity.username),
    origin,
  ).toString();
  const badgeUrl = new URL(
    `${PROFILE_PUBLIC_PATH(profile.identity.username)}/badge.svg`,
    origin,
  ).toString();
  const badgeMarkdown = `[![${profile.identity.name} on ${origin.host}](${badgeUrl})](${profileUrl})`;

  return (
    <PublicPageShell>
      <RouteJsonLd
        entities={[
          buildProfilePageJsonLd({
            eligible: true,
            canonicalPath: PROFILE_PUBLIC_PATH(profile.identity.username),
            canonicalScope: 'app',
            name: profile.identity.name,
            bio: profile.identity.bio,
          }),
        ]}
      />
      <PublicProfileBody
        profile={profile}
        sharedItems={sharedItems ?? profile.sharedItems}
        profileUrl={profileUrl}
        badgeMarkdown={badgeMarkdown}
        brandDisplayName={brand.displayName}
      />
      {ctaVariant !== 'none' && (
        <ProfileCta variant={ctaVariant} brandDisplayName={brand.displayName} />
      )}
    </PublicPageShell>
  );
}
