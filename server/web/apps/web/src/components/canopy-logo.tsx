'use client';

import type { JSX } from 'react';
import {
  brandLogoWrapperProps,
  type BrandLogoSizeProps,
} from '@canopy/ui-shared/lib';
import {
  useBrandOptional,
  type ClientBrandRuntime,
} from '@/components/brand-provider';

/**
 * BrandLogo renders the active web brand's logo through the shared
 * `brandLogoWrapperProps`, the same wrapper the desktop `BrandLogo` renders.
 *
 * The web brand runtime (`@canopy/brand/web`) exposes inline SVG markup at
 * `brand.assets.logoSvgContent` (NOT `logoSvg`).
 *
 * Most call sites do not need to pass `brand` explicitly — when omitted, the
 * component reads it from `BrandProvider` context (populated in
 * `app/layout.tsx`). Server components that resolve the brand themselves can
 * pass it through as a prop.
 */
export interface BrandLogoProps extends BrandLogoSizeProps {
  /** Optional override; falls back to context. */
  brand?: ClientBrandRuntime;
}

const DEFAULT_SIZE = 32;

export function BrandLogo({
  brand: brandProp,
  ...sizeProps
}: BrandLogoProps): JSX.Element {
  const brandFromContext = useBrandOptional();
  const brand = brandProp ?? brandFromContext;
  if (!brand) {
    throw new Error(
      '<BrandLogo /> requires a brand. Pass `brand` explicitly or render inside a <BrandProvider>.',
    );
  }

  return (
    <span
      {...brandLogoWrapperProps({
        ...sizeProps,
        svgContent: brand.assets.logoSvgContent,
        displayName: brand.displayName,
        defaultSize: DEFAULT_SIZE,
      })}
    />
  );
}
