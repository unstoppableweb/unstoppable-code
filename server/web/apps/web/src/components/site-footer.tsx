import type { JSX } from 'react';
import Link from 'next/link';
import { COPYRIGHT_HOLDER } from '@/lib/landing-copy';
import { LEGAL_ROUTES } from '@/lib/legal-routes';
import { Surface } from '@canopy/ui-shared/primitives/Surface';

const LEGAL_LINKS = [
  { href: LEGAL_ROUTES.terms, label: 'Terms of Service' },
  { href: LEGAL_ROUTES.privacy, label: 'Privacy Policy' },
] as const;

/**
 * Shared site footer used by the landing and the legal pages. The copyright
 * always credits {@link COPYRIGHT_HOLDER} (the operating company) rather than
 * the per-brand `author`, so whitelabel brands still attribute ownership to the
 * company that runs the service.
 */
export function SiteFooter(): JSX.Element {
  return (
    <Surface variant="section" boundary="top">
      <footer className="">
        <div className="mx-auto flex w-full max-w-6xl flex-col items-center gap-3 px-4 py-6 text-s fg-secondary sm:flex-row sm:justify-between sm:px-6 lg:px-8">
          <p suppressHydrationWarning>
            © {new Date().getFullYear()} {COPYRIGHT_HOLDER}. All rights
            reserved.
          </p>
          <nav className="flex items-center gap-5">
            {LEGAL_LINKS.map(({ href, label }) => (
              <Link
                key={href}
                href={href}
                className="transition-colors hover:fg-primary"
              >
                {label}
              </Link>
            ))}
          </nav>
        </div>
      </footer>
    </Surface>
  );
}
