'use client';

// ---------------------------------------------------------------------------
// The composer hero's legal footnote.
//
// Extracted so the two documents either side of the guest handoff cannot drift.
// `ComposerHeroLayout` reserves a fixed band for this footnote whether or not
// one renders, precisely so the composer's centring rectangle is identical
// across that navigation — and the band was doing that job for a footnote that
// existed on only one side of it. A guest saw the agreement; the signed-in
// first-run surface it navigated into showed an empty 56px gap.
//
// Same component, same copy, same brand lookup on both sides now. If this text
// changes, it changes once.
//
// Scoped to the FIRST-RUN surfaces on purpose. This is stated where the consent
// happens — the composer is the gesture that accepts it — so it belongs on the
// screen someone lands on, not pinned under every New Task composer an
// established user opens for the hundredth time.
// ---------------------------------------------------------------------------

import type { JSX } from 'react';
import Link from 'next/link';
import { LEGAL_ROUTES } from '@/lib/legal-routes';
import { useBrand } from '@/components/brand-provider';

export interface ComposerLegalFootnoteProps {
  /** Surface-specific test id, so each hero keeps its existing probe. */
  readonly testId: string;
}

export function ComposerLegalFootnote({
  testId,
}: ComposerLegalFootnoteProps): JSX.Element {
  // Never hard-code the product name: this surface ships under more than one
  // brand, and the agreement has to name the one the visitor is actually on.
  const brand = useBrand();
  return (
    // Quiet by design: present and readable, never competing with the composer
    // above it. No `mt-*` — the hero hangs this out of flow in a reserved band,
    // so a margin here would only shrink the centring rectangle again.
    <footer className="text-center text-xs fg-secondary" data-testid={testId}>
      By messaging {brand.displayName}, you agree to our{' '}
      <Link
        // Legal pages are rarely opened from here; prefetching both on every
        // New Task paint spent two requests on the first screen.
        prefetch={false}
        href={LEGAL_ROUTES.terms}
        className="underline underline-offset-2 transition-colors hover:fg-primary"
      >
        Terms
      </Link>{' '}
      and{' '}
      <Link
        prefetch={false}
        href={LEGAL_ROUTES.privacy}
        className="underline underline-offset-2 transition-colors hover:fg-primary"
      >
        Privacy Policy
      </Link>
      .
    </footer>
  );
}
