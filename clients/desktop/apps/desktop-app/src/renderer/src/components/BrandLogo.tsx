import type { JSX } from 'react';
import {
  brandLogoWrapperProps,
  type BrandLogoSizeProps,
} from '@canopy/ui-shared/lib';
import { brand } from '@/lib/brand';

const DEFAULT_SIZE = 24;

export function BrandLogo(props: BrandLogoSizeProps = {}): JSX.Element {
  return (
    <span
      {...brandLogoWrapperProps({
        ...props,
        svgContent: brand.assets.logoSvg,
        displayName: brand.displayName,
        defaultSize: DEFAULT_SIZE,
      })}
    />
  );
}
