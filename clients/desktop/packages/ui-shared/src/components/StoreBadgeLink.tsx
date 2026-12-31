import { TextLink } from '../primitives/TextLink';
import { ControlButton } from '../primitives/Button';
import type { JSX } from 'react';

export type MobileAppStore = 'apple-app-store' | 'google-play';

export type StoreBadgeActivation =
  | { kind: 'anchor' }
  | {
      kind: 'callback';
      onActivate: (store: MobileAppStore, url: string) => void;
    };

export interface MobileAppStoreLink {
  store: MobileAppStore;
  url: string;
  badgeSrc: string;
}

const BADGE_ALT_TEXT: Record<MobileAppStore, string> = {
  'apple-app-store': 'Download on the App Store',
  'google-play': 'Get it on Google Play',
};

const BADGE_SIZE: Record<MobileAppStore, { width: number; height: number }> = {
  'apple-app-store': { width: 120, height: 40 },
  'google-play': { width: 564, height: 168 },
};

export interface StoreBadgeLinkProps {
  link: MobileAppStoreLink;
  activation: StoreBadgeActivation;
}

export function StoreBadgeLink({
  link,
  activation,
}: StoreBadgeLinkProps): JSX.Element {
  const alt = BADGE_ALT_TEXT[link.store];
  const image = (
    <img
      src={link.badgeSrc}
      alt={alt}
      {...BADGE_SIZE[link.store]}
      className="h-12 w-auto"
      draggable={false}
    />
  );

  if (activation.kind === 'anchor') {
    return (
      <TextLink
        data-testid={`store-badge-${link.store}`}
        data-dd-action-name={alt}
        href={link.url}
        target="_blank"
        rel="noreferrer noopener"
        variant="quiet"
      >
        {image}
      </TextLink>
    );
  }

  const { onActivate } = activation;
  return (
    <ControlButton
      data-testid={`store-badge-${link.store}`}
      data-dd-action-name={alt}
      type="button"
      aria-label={alt}
      onClick={() => onActivate(link.store, link.url)}
      presentation="vendor-store-badge"
    >
      {image}
    </ControlButton>
  );
}
