import { Surface } from '@canopy/ui-shared/primitives/Surface';
import type { JSX } from 'react';
import Link from 'next/link';
import { DOWNLOAD_PAGE_HREF } from '@/components/site-header';
import { ACCOUNT_PUBLIC_PROFILE_PATH } from '@/lib/account-api-contracts';
import type { ProfileCtaVariant } from '@/lib/profile/profile-cta-variant';

interface ProfileCtaProps {
  /**
   * Viewer state resolved server-side by `loadProfileCtaVariant`. Derived from
   * `ProfileCtaVariant` so a new variant cannot be added without the compiler
   * pointing here. The `'none'` variant never reaches this component — the page
   * skips rendering it.
   */
  variant: Exclude<ProfileCtaVariant, 'none'>;
  brandDisplayName: string;
}

/**
 * Bottom-of-page conversion band for the public profile page, above the footer.
 *
 * Scoped to `/profile/[username]` only: it is rendered as a sibling of
 * `PublicProfileBody` inside `PublicPageShell` rather than inside either one, so
 * the body keeps its "identical for signed-in and signed-out viewers" contract
 * and the CTA does not leak onto the other two routes that share the shell.
 *
 * Deliberately quiet — no heading, slug plus a single button — so it stays
 * subordinate to the profile owner's own stat hero. The accent fill is what
 * carries the emphasis: it is the only accent-filled *call to action* on the
 * page (the stats-window tabs also use `bg-accent`, but as a selection
 * indicator rather than a competing action).
 */
export function ProfileCta({
  variant,
  brandDisplayName,
}: ProfileCtaProps): JSX.Element {
  const isDownload = variant === 'download';
  const slug = isDownload
    ? `Orchestrate your own agents with ${brandDisplayName} and build a profile like this one.`
    : `Enable your ${brandDisplayName} profile to see how you stack up.`;
  const label = isDownload
    ? `Get ${brandDisplayName} free`
    : 'Enable your profile';
  const href = isDownload ? DOWNLOAD_PAGE_HREF : ACCOUNT_PUBLIC_PROFILE_PATH;
  // Names the landmark for screen readers; without it the `<section>` is not
  // exposed as a region at all.
  const regionLabel = isDownload
    ? `Get ${brandDisplayName}`
    : 'Enable your public profile';

  return (
    // `relative z-10` is load-bearing for a brand without a marketing surface:
    // there `PublicPageShell` paints a `<GlyphBackdrop glow />` as a positioned
    // sibling inside `<main>`, and without this stacking context the glyph
    // field bleeds through the band. The marketing shell has no backdrop.
    // `PublicProfileBody` carries the same class for the same reason.
    //
    // No `border-b` — the footer already draws its own top divider.
    // `pt-12 pb-16` rather than `py-16` because `PublicProfileBody` already ends
    // in `py-16`, which would otherwise stack into ~128px of dead space.
    <Surface
      as="section"
      variant="tinted-panel"
      boundary="top"
      className="relative z-10"
      aria-label={regionLabel}
      data-testid="public-profile-cta"
      data-cta-variant={variant}
    >
      <div className="mx-auto flex w-full max-w-6xl flex-col items-center gap-5 px-4 pt-12 pb-16 text-center sm:px-6 lg:px-8">
        <p className="max-w-xl text-lg font-medium sm:text-xl">{slug}</p>
        <Link
          href={href}
          data-dd-action-name={isDownload ? label : undefined}
          className="inline-flex items-center justify-center rounded-md bg-accent px-5 py-3 text-m font-semibold fg-emphasis transition-colors hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-line-focus focus-visible:ring-offset-2 focus-visible:ring-offset-base"
        >
          {label}
        </Link>
      </div>
    </Surface>
  );
}
