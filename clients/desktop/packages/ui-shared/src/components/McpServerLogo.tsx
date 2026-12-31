import { useState, type JSX, type ReactNode } from 'react';
import { McpServerIcon } from '../icons/AppIcons';
import { imageReferrerPolicyFor } from '../lib/first-party-image-referrer';
import { useLogoOpaqueEdges } from '../lib/logo-edge-opacity';
import {
  MCP_BRAND_LOGOS,
  MCP_FLOATING_BRAND_LOGOS,
  tileBrandMark,
} from '../lib/mcp-brand-logos';

const LOGO_PLATE_CLASSNAME = 'bg-[#f4f4f5]';

const AVATAR_CHROME_CLASSNAME =
  'ring-[length:var(--border-hairline)] ring-line-secondary';

export interface McpServerLogoProps {
  curatedKey?: string;
  logoUrl?: string;
  bundledLogo?: string;
  brandMark?: boolean;
  size: number;
  fallback?: 'icon' | 'monogram';
  name?: string;
  shape?: 'circle' | 'squircle' | 'tile';
  fit?: 'cover' | 'contain';
  chrome?: 'default' | 'transparent';
  className?: string;
  imgTestId?: string;
  fallbackTestId?: string;
  useRemoteLogo?: (logoUrl: string | undefined) => string | null | undefined;
  renderBrandMark?: (size: number) => ReactNode;
  plate?: boolean;
}

export function McpServerLogo({
  plate = false,
  curatedKey,
  logoUrl,
  bundledLogo,
  brandMark = false,
  size,
  fallback = 'icon',
  name,
  shape = 'circle',
  fit = 'cover',
  chrome = 'default',
  className = '',
  imgTestId,
  fallbackTestId,
  useRemoteLogo = (): undefined => undefined,
  renderBrandMark,
}: McpServerLogoProps): JSX.Element {
  const curatedLogo =
    curatedKey !== undefined &&
    Object.prototype.hasOwnProperty.call(MCP_BRAND_LOGOS, curatedKey)
      ? chrome === 'transparent'
        ? MCP_FLOATING_BRAND_LOGOS[curatedKey]
        : MCP_BRAND_LOGOS[curatedKey]
      : undefined;
  const localLogo =
    shape === 'tile' && (bundledLogo ?? curatedLogo) !== undefined
      ? tileBrandMark(bundledLogo ?? curatedLogo ?? '')
      : (bundledLogo ?? curatedLogo);
  const remoteLogo = useRemoteLogo(
    localLogo === undefined ? logoUrl : undefined,
  );
  const src = localLogo ?? remoteLogo ?? undefined;
  const platesEnabled = plate === true;
  const opaqueEdges = useLogoOpaqueEdges(
    platesEnabled && localLogo === undefined ? (src ?? undefined) : undefined,
  );
  const radiusClassName =
    shape === 'squircle'
      ? 'rounded-xl'
      : shape === 'tile'
        ? ''
        : 'rounded-full';
  const radiusStyle = shape === 'tile' ? { borderRadius: '22%' } : undefined;
  const chromeClassName =
    chrome === 'transparent' ? '' : AVATAR_CHROME_CLASSNAME;
  const backgroundClassName =
    chrome === 'transparent' ? 'bg-transparent' : 'bg-subtle';
  if (brandMark && renderBrandMark) {
    return (
      <span
        className={`flex shrink-0 items-center justify-center ${radiusClassName} ${backgroundClassName} fg-primary ${chromeClassName} ${className}`}
        style={{ width: size, height: size, ...radiusStyle }}
      >
        {renderBrandMark(Math.round(size * 0.62))}
      </span>
    );
  }
  const letter = name?.trim().charAt(0).toUpperCase() ?? '';
  const fallbackTile = (
    <span
      className={`flex shrink-0 items-center justify-center ${radiusClassName} ${backgroundClassName} ${chromeClassName} ${className}`}
      style={{ width: size, height: size, ...radiusStyle }}
    >
      {fallback === 'monogram' && letter.length > 0 ? (
        <span
          className="select-none font-medium leading-none fg-secondary"
          style={{ fontSize: Math.round(size * 0.5) }}
          data-testid={fallbackTestId}
        >
          {letter}
        </span>
      ) : (
        <McpServerIcon
          size={Math.round(size * 0.7) > 16 ? 'xl' : 'sm'}
          className="shrink-0 fg-secondary"
          data-testid={fallbackTestId}
        />
      )}
    </span>
  );
  if (!src) return fallbackTile;
  if (
    platesEnabled &&
    !opaqueEdges &&
    localLogo === undefined &&
    chrome !== 'transparent'
  ) {
    const padding = Math.max(1, Math.round(size * 0.06));
    return (
      <McpLogoImage
        key={src}
        src={src}
        size={size - padding * 2}
        className="shrink-0 object-contain"
        imgTestId={imgTestId}
        fallback={fallbackTile}
        plate={{
          className: `flex shrink-0 items-center justify-center overflow-hidden ${LOGO_PLATE_CLASSNAME} ${radiusClassName} ${chromeClassName} ${className}`,
          size,
          radiusStyle,
        }}
      />
    );
  }
  return (
    <McpLogoImage
      key={src}
      src={src}
      size={size}
      className={`shrink-0 ${radiusClassName} ${fit === 'contain' && !(platesEnabled && opaqueEdges) ? 'object-contain' : 'object-cover'} ${chromeClassName} ${className}`}
      radiusStyle={radiusStyle}
      imgTestId={imgTestId}
      fallback={fallbackTile}
    />
  );
}

function McpLogoImage({
  src,
  size,
  className,
  imgTestId,
  fallback,
  plate,
  radiusStyle,
}: {
  src: string;
  size: number;
  className: string;
  imgTestId?: string;
  fallback: JSX.Element;
  plate?: {
    readonly className: string;
    readonly size: number;
    readonly radiusStyle?: { readonly borderRadius: string };
  };
  radiusStyle?: { readonly borderRadius: string };
}): JSX.Element {
  const [broken, setBroken] = useState(false);
  const [loaded, setLoaded] = useState(false);
  if (broken) return fallback;
  const image = (
    <img
      ref={(node): void => {
        if (node?.complete && node.naturalWidth > 0) setLoaded(true);
      }}
      src={src}
      alt=""
      draggable={false}
      loading="lazy"
      decoding="async"
      referrerPolicy={imageReferrerPolicyFor(src)}
      onLoad={() => setLoaded(true)}
      onError={() => setBroken(true)}
      style={{ width: size, height: size, ...radiusStyle }}
      className={`${className} ${loaded ? '' : plate === undefined ? 'bg-subtle' : 'opacity-0'}`}
      data-testid={imgTestId}
      data-logo-loading={loaded ? undefined : ''}
    />
  );
  if (plate === undefined) return image;
  return (
    <span
      data-logo-plate=""
      className={
        loaded
          ? plate.className
          : plate.className.replace(LOGO_PLATE_CLASSNAME, 'bg-subtle')
      }
      style={{ width: plate.size, height: plate.size, ...plate.radiusStyle }}
    >
      {image}
    </span>
  );
}
