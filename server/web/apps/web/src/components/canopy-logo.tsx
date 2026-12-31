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

export interface BrandLogoProps extends BrandLogoSizeProps {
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
