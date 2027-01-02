import type { CSSProperties } from 'react';

const SVG_OPEN_TAG_PATTERN = /<svg\b([^>]*)>/i;
const SVG_SIZE_ATTR_PATTERN =
  /\s(?:width|height)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi;
const SVG_PRESERVE_ASPECT_RATIO_ATTR_PATTERN = /\spreserveAspectRatio\s*=/i;
const SVG_STYLE_ATTR_PATTERN = /\sstyle\s*=\s*("[^"]*"|'[^']*')/i;

export function toCssLength(
  value: number | string | undefined,
): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'number' ? `${value}px` : value;
}

function appendDisplayBlockStyle(attributes: string): string {
  if (!SVG_STYLE_ATTR_PATTERN.test(attributes)) {
    return `${attributes} style="display:block"`;
  }

  return attributes.replace(
    SVG_STYLE_ATTR_PATTERN,
    (_styleAttribute, quotedValue: string) => {
      const quote = quotedValue[0];
      const styleValue = quotedValue.slice(1, -1).trim();
      const separator =
        styleValue.length > 0 && !styleValue.endsWith(';') ? ';' : '';
      return ` style=${quote}${styleValue}${separator}display:block${quote}`;
    },
  );
}

export function fitSvgToWrapper(svgMarkup: string): string {
  return svgMarkup.replace(
    SVG_OPEN_TAG_PATTERN,
    (_svgTag, rawAttributes: string) => {
      let attributes = rawAttributes.replace(SVG_SIZE_ATTR_PATTERN, '');
      attributes = appendDisplayBlockStyle(attributes);

      if (!SVG_PRESERVE_ASPECT_RATIO_ATTR_PATTERN.test(attributes)) {
        attributes += ' preserveAspectRatio="xMidYMid meet"';
      }

      attributes += ' width="100%" height="100%"';
      return `<svg ${attributes.trim()}>`;
    },
  );
}

export interface BrandLogoSizeProps {
  className?: string;
  size?: number;
  width?: number | string;
  height?: number | string;
  style?: CSSProperties;
  ['aria-hidden']?: boolean;
  ['aria-label']?: string;
  ['data-testid']?: string;
}

export interface BrandLogoWrapperInput extends BrandLogoSizeProps {
  svgContent: string;
  displayName: string;
  defaultSize: number;
}

export type BrandLogoWrapperProps = {
  className: string;
  style: CSSProperties;
  'data-testid': string | undefined;
  dangerouslySetInnerHTML: { __html: string };
} & ({ 'aria-hidden': true } | { role: 'img'; 'aria-label': string });

const BRAND_LOGO_WRAPPER_CLASS_NAME =
  'inline-flex flex-none items-center justify-center overflow-hidden leading-0';

export function brandLogoWrapperProps({
  svgContent,
  displayName,
  defaultSize,
  className,
  size,
  width,
  height,
  style,
  'aria-hidden': ariaHidden,
  'aria-label': ariaLabelOverride,
  'data-testid': dataTestId,
}: BrandLogoWrapperInput): BrandLogoWrapperProps {
  const resolvedWidth =
    toCssLength(width) ?? toCssLength(size) ?? `${defaultSize}px`;
  const resolvedHeight =
    toCssLength(height) ?? toCssLength(size) ?? `${defaultSize}px`;
  const base = {
    className: className
      ? `${BRAND_LOGO_WRAPPER_CLASS_NAME} ${className}`
      : BRAND_LOGO_WRAPPER_CLASS_NAME,
    style: { width: resolvedWidth, height: resolvedHeight, ...style },
    'data-testid': dataTestId,
    dangerouslySetInnerHTML: { __html: fitSvgToWrapper(svgContent) },
  };
  if (ariaHidden) return { ...base, 'aria-hidden': true };
  return {
    ...base,
    role: 'img',
    'aria-label': ariaLabelOverride ?? `${displayName} logo`,
  };
}
