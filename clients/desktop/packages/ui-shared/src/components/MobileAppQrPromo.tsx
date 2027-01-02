'use client';

import { Stack } from '../primitives/Stack';
import { type JSX, type ReactNode, useState } from 'react';
import { StyledQrCode, type QrMatrix } from './StyledQrCode';
import {
  StoreBadgeLink,
  type MobileAppStore,
  type MobileAppStoreLink,
  type StoreBadgeActivation,
} from './StoreBadgeLink';
import { SegmentedControl } from '../primitives/SegmentedControl';
import { Surface } from '../primitives/Surface';
import {
  DEFAULT_MOBILE_APP_PROMO_DESCRIPTION,
  defaultMobileAppPromoHeading,
} from './MobileAppPromo';

export interface MobileAppQrLink extends MobileAppStoreLink {
  qrSrc?: string;
}

const STORE_DISPLAY_NAME: Record<MobileAppStore, string> = {
  'apple-app-store': 'App Store',
  'google-play': 'Google Play',
};

const STORE_PLATFORM_NAME: Record<MobileAppStore, string> = {
  'apple-app-store': 'iOS',
  'google-play': 'Android',
};

const STORE_TAB_SLUG: Record<MobileAppStore, string> = {
  'apple-app-store': 'app-store',
  'google-play': 'play',
};

export interface MobileAppQrPromoProps {
  brandDisplayName: string;
  links: readonly MobileAppQrLink[];
  activation: StoreBadgeActivation;
  heading?: string;
  description?: string;
  density?: 'regular' | 'compact';
  anyStoreQr?: QrMatrix;
  qrCenter?: ReactNode;
  wideHeading?: string;
  'data-testid'?: string;
}

export function MobileAppQrPromo({
  brandDisplayName,
  links,
  activation,
  heading,
  description,
  density = 'regular',
  anyStoreQr,
  qrCenter,
  wideHeading,
  'data-testid': dataTestId,
}: MobileAppQrPromoProps): JSX.Element | null {
  const [selectedStore, setSelectedStore] = useState<MobileAppStore | null>(
    links[0]?.store ?? null,
  );
  if (links.length === 0) {
    return null;
  }

  const selected =
    links.find((link) => link.store === selectedStore) ?? links[0];
  const qrImage = selected.qrSrc ? (
    <img
      data-testid="mobile-app-qr"
      data-store={selected.store}
      src={selected.qrSrc}
      alt={`QR code linking to ${brandDisplayName} on the ${
        STORE_DISPLAY_NAME[selected.store]
      }`}
      className={density === 'compact' ? 'h-18 w-18' : 'h-36 w-36'}
      draggable={false}
    />
  ) : null;

  if (density === 'compact') {
    const anyStoreCode =
      anyStoreQr !== undefined ? (
        <Surface variant="pairing-code-nested" className="shrink-0">
          <div className="h-18 w-18">
            <StyledQrCode
              data-testid="mobile-app-qr"
              matrix={anyStoreQr}
              label={`QR code linking to ${brandDisplayName} for iPhone and Android`}
              center={qrCenter}
            />
          </div>
        </Surface>
      ) : null;
    return (
      <div
        data-testid={dataTestId ?? 'mobile-app-qr-promo'}
        data-density="compact"
        className="@container flex w-full items-center gap-4 p-1"
      >
        {anyStoreCode ??
          (qrImage && (
            <Surface variant="pairing-code" className="shrink-0">
              {qrImage}
            </Surface>
          ))}
        <div className="flex min-w-0 flex-1 flex-col items-start gap-2 pr-3 text-left">
          <Stack gap="tight">
            <p className="whitespace-pre-line text-xs font-medium fg-primary">
              {wideHeading === undefined ? (
                (heading ?? defaultMobileAppPromoHeading(brandDisplayName))
              ) : (
                <>
                  <span className="@3xs:hidden">
                    {heading ?? defaultMobileAppPromoHeading(brandDisplayName)}
                  </span>
                  <span className="hidden @3xs:inline">{wideHeading}</span>
                </>
              )}
            </p>
            {description !== undefined && (
              <p className="text-xs fg-secondary">{description}</p>
            )}
          </Stack>
          {anyStoreCode === null && links.length > 1 && (
            <SegmentedControl
              label="Choose a store"
              width="content"
              value={selected.store}
              options={links.map((link) => ({
                value: link.store,
                label: STORE_PLATFORM_NAME[link.store],
                dataTestId: `mobile-app-qr-tab-${STORE_TAB_SLUG[link.store]}`,
              }))}
              onChange={setSelectedStore}
            />
          )}
          {anyStoreCode === null && !qrImage && (
            <StoreBadgeLink link={selected} activation={activation} />
          )}
        </div>
      </div>
    );
  }

  const resolvedHeading =
    heading ?? defaultMobileAppPromoHeading(brandDisplayName);

  return (
    <div
      data-testid={dataTestId ?? 'mobile-app-qr-promo'}
      className="flex w-64 flex-col items-center gap-3 p-4 text-center"
    >
      <Stack gap="tight">
        <p className="text-s font-semibold fg-primary">{resolvedHeading}</p>
        <p className="text-xs fg-secondary">
          {description ?? DEFAULT_MOBILE_APP_PROMO_DESCRIPTION}
        </p>
      </Stack>

      {links.length > 1 && (
        <SegmentedControl
          label="Choose a store"
          width="content"
          value={selected.store}
          options={links.map((link) => ({
            value: link.store,
            label: STORE_DISPLAY_NAME[link.store],
            dataTestId: `mobile-app-qr-tab-${STORE_TAB_SLUG[link.store]}`,
          }))}
          onChange={setSelectedStore}
        />
      )}

      {qrImage && <Surface variant="pairing-code">{qrImage}</Surface>}

      <StoreBadgeLink link={selected} activation={activation} />
    </div>
  );
}
