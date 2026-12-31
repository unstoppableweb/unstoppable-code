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

/** A store listing plus, when generation succeeded, its QR code image. */
export interface MobileAppQrLink extends MobileAppStoreLink {
  /** Data URI encoding {@link MobileAppStoreLink.url}. Absent on failure. */
  qrSrc?: string;
}

/** Human-readable store names used by the toggle and the QR alt text. */
const STORE_DISPLAY_NAME: Record<MobileAppStore, string> = {
  'apple-app-store': 'App Store',
  'google-play': 'Google Play',
};

/** Short platform names for the compact card's narrow store toggle. */
const STORE_PLATFORM_NAME: Record<MobileAppStore, string> = {
  'apple-app-store': 'iOS',
  'google-play': 'Android',
};

/** Short slug used in test ids so specs do not depend on the full store key. */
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
  /**
   * `compact` is a short horizontal card for the desktop sidebar prompt: a
   * small code on the left, and the heading, optional description and
   * (without `anyStoreQr`) a short iOS / Android toggle beside it. The store badge only stands in when the
   * code failed to encode: the code is what a desktop visitor needs, and a
   * badge beside it opens the listing on the wrong device.
   */
  density?: 'regular' | 'compact';
  /**
   * Compact only: a code whose link sends each phone to its own store (the
   * brand's `/app` short link), drawn as the styled code. When present it
   * replaces the per-store codes and the toggle, so one code serves both
   * phones. Encode it at error correction Q when passing `qrCenter`.
   */
  anyStoreQr?: QrMatrix;
  /** The brand mark in the styled code's cleared centre (a 24-unit box). */
  qrCenter?: ReactNode;
  /**
   * Compact only: a longer heading for a card wide enough to fit it (16rem
   * and up); narrower cards keep `heading`. Compact headings keep their own
   * line breaks (`\n`), so a caller can fix where they split.
   */
  wideHeading?: string;
  'data-testid'?: string;
}

/**
 * Rich popover body promoting the brand's mobile apps: copy, a store toggle,
 * one scannable QR code, and the selected store's official badge.
 *
 * **The toggle selects the whole surface, not just the code.** Exactly one QR
 * and exactly one badge are mounted at a time, both for the selected store.
 * Two codes side by side leave the user guessing which one to point a phone
 * at, and a camera can lock onto whichever it finds first; a badge for the
 * store the user did not choose reads as a competing call to action next to
 * the code for the one they did. The segmented toggle makes the choice
 * explicit; with a single-store brand it is not rendered at all, so there is
 * no dead affordance.
 *
 * QR generation deliberately lives outside this component — it is host-specific
 * (the desktop renderer's `useStoreQrCodes`) and would drag a Node/browser
 * encoder into what is otherwise a pure display package. Callers pass finished
 * data URIs; a missing one just hides the tile.
 */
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
  // Seeded to the brand's first declared link so single-store brands need no
  // toggle. Hooks run before the empty-links bail-out below.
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
    // The code on the left, the copy and the store choice beside it, sized
    // to a sidebar card. The copy is centred on the code, below the card's
    // top trailing corner where its floating minimize button sits. The badge
    // only stands in when the code failed to encode.
    const anyStoreCode =
      anyStoreQr !== undefined ? (
        // Black on the white pairing tile in every color mode: phone cameras
        // read a dark-on-light code most reliably.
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
        // A size container, so the heading can lengthen when the card
        // is wide.
        className="@container flex w-full items-center gap-4 p-1"
      >
        {/* Both the styled code and the per-store fallback sit on the
            white pairing tile. */}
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

      {/* The shared SegmentedControl in its default toggle semantics (a
          labelled group of `aria-pressed` buttons), deliberately NOT
          `semantics="tabs"`. Tabs would owe a `role="tabpanel"` and roving
          `tabIndex` plus arrow-key navigation, and their `aria-controls`
          would dangle whenever generation failed and the tile below is not
          rendered. */}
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

      {/* White tile regardless of color mode: a QR inverted by a dark surface
          is unreliable for phone cameras. Skipped entirely when generation
          failed for this store — the badges below still work. */}
      {qrImage && <Surface variant="pairing-code">{qrImage}</Surface>}

      {/* One badge, matching the toggle. The popover has already asked the
          user to pick a store; showing the other one's badge underneath the
          chosen store's QR code re-opens that question and reads as a second,
          competing call to action. The badge is the click path to the same
          listing the code above points at — switching the toggle switches
          both. It survives a failed QR encode, where it becomes the only way
          through for that store. */}
      <StoreBadgeLink link={selected} activation={activation} />
    </div>
  );
}
