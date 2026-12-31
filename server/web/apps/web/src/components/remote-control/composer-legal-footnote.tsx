'use client';

import type { JSX } from 'react';
import Link from 'next/link';
import { LEGAL_ROUTES } from '@/lib/legal-routes';
import { useBrand } from '@/components/brand-provider';

export interface ComposerLegalFootnoteProps {
  readonly testId: string;
}

export function ComposerLegalFootnote({
  testId,
}: ComposerLegalFootnoteProps): JSX.Element {
  const brand = useBrand();
  return (
    <footer className="text-center text-xs fg-secondary" data-testid={testId}>
      By messaging {brand.displayName}, you agree to our{' '}
      <Link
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
