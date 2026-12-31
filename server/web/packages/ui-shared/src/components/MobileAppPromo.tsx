import type { JSX } from 'react';
import { Button } from '../primitives/Button';
import {
  StoreBadgeLink,
  type MobileAppStoreLink,
  type StoreBadgeActivation,
} from './StoreBadgeLink';
import { Heading } from '../primitives/Heading';
import { Stack } from '../primitives/Stack';

export type MobileAppPromoVariant = 'section' | 'inline';

export interface MobileAppPromoProps {
  brandDisplayName: string;
  links: readonly MobileAppStoreLink[];
  activation: StoreBadgeActivation;
  variant?: MobileAppPromoVariant;
  heading?: string;
  description?: string;
  onDismiss?: () => void;
  'data-testid'?: string;
}

export function defaultMobileAppPromoHeading(brandDisplayName: string): string {
  return `Take ${brandDisplayName} with you`;
}

export const DEFAULT_MOBILE_APP_PROMO_DESCRIPTION =
  'Monitor your agents, review activity, and manage your projects from your phone.';

export function MobileAppPromo({
  brandDisplayName,
  links,
  activation,
  variant = 'section',
  heading,
  description,
  onDismiss,
  'data-testid': dataTestId,
}: MobileAppPromoProps): JSX.Element | null {
  if (links.length === 0) {
    return null;
  }

  const resolvedHeading =
    heading ?? defaultMobileAppPromoHeading(brandDisplayName);

  const isSection = variant === 'section';

  return (
    <section
      data-testid={dataTestId ?? 'mobile-app-promo'}
      className={
        isSection
          ? 'relative w-full rounded-xl border border-line-accent/40 bg-card p-8'
          : 'relative w-full'
      }
    >
      {onDismiss && (
        <span className="absolute right-3 top-3">
          <Button
            variant="ghost"
            size="compact"
            data-testid="mobile-app-promo-dismiss"
            onClick={onDismiss}
          >
            Not now
          </Button>
        </span>
      )}
      <Stack gap={isSection ? 'block' : 'item'}>
        <Stack gap={isSection ? 'inline' : 'tight'}>
          <Heading level={2} variant={isSection ? 'page' : 'title'}>
            {resolvedHeading}
          </Heading>
          <p
            className={
              isSection
                ? 'mx-auto w-full max-w-xl text-s fg-secondary'
                : 'text-xs fg-secondary'
            }
          >
            {description ?? DEFAULT_MOBILE_APP_PROMO_DESCRIPTION}
          </p>
        </Stack>
        <div
          className={`flex flex-wrap items-center gap-3 ${
            isSection ? 'justify-center' : ''
          }`}
        >
          {links.map((link) => (
            <StoreBadgeLink
              key={link.store}
              link={link}
              activation={activation}
            />
          ))}
        </div>
      </Stack>
      <p className="sr-only">{`${brandDisplayName} mobile apps`}</p>
    </section>
  );
}
