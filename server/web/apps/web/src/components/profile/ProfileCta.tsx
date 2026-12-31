import { Surface } from '@canopy/ui-shared/primitives/Surface';
import type { JSX } from 'react';
import Link from 'next/link';
import { DOWNLOAD_PAGE_HREF } from '@/components/site-header';
import { ACCOUNT_PUBLIC_PROFILE_PATH } from '@/lib/account-api-contracts';
import type { ProfileCtaVariant } from '@/lib/profile/profile-cta-variant';

interface ProfileCtaProps {
  variant: Exclude<ProfileCtaVariant, 'none'>;
  brandDisplayName: string;
}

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
  const regionLabel = isDownload
    ? `Get ${brandDisplayName}`
    : 'Enable your public profile';

  return (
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
