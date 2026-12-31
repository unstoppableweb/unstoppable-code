import type { JSX, ReactNode } from 'react';
import { GitHubIcon } from './AppIcons';
import { XBrandIcon } from './XBrandIcon';
import { ICON_SIZE_PX, isIconSize, type IconSize } from './icon-size';

/**
 * Social-platform glyphs for public profile links. The outline marks keep
 * the stroke geometry (24px grid, 2px round stroke) the profile pages have
 * always drawn, so moving them here changes no pixels.
 */

/** Platform glyph props: a size and an optional decorative flag. */
export interface PlatformIconProps {
  size?: IconSize | number;
  'aria-hidden'?: boolean | 'true';
}

/** Any platform glyph, brand mark or outline. */
export type PlatformIcon = (props: PlatformIconProps) => ReactNode;

function OutlineGlyph({
  size = 24,
  'aria-hidden': ariaHidden,
  children,
}: PlatformIconProps & { children: ReactNode }): JSX.Element {
  const dimension = isIconSize(size) ? ICON_SIZE_PX[size] : size;
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={dimension}
      height={dimension}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={ariaHidden}
    >
      {children}
    </svg>
  );
}

/** Outline GitHub mark for profile links. */
export function GitHubOutlineIcon(props: PlatformIconProps): JSX.Element {
  return (
    <OutlineGlyph {...props}>
      <path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4" />
      <path d="M9 18c-4.51 2-5-2-7-2" />
    </OutlineGlyph>
  );
}

/** Outline LinkedIn mark for profile links. */
export function LinkedInOutlineIcon(props: PlatformIconProps): JSX.Element {
  return (
    <OutlineGlyph {...props}>
      <path d="M16 8a6 6 0 0 1 6 6v7h-4v-7a2 2 0 0 0-2-2 2 2 0 0 0-2 2v7h-4v-7a6 6 0 0 1 6-6z" />
      <rect width="4" height="12" x="2" y="9" />
      <circle cx="4" cy="4" r="2" />
    </OutlineGlyph>
  );
}

/** Outline YouTube mark for profile links. */
export function YouTubeOutlineIcon(props: PlatformIconProps): JSX.Element {
  return (
    <OutlineGlyph {...props}>
      <path d="M2.5 17a24.12 24.12 0 0 1 0-10 2 2 0 0 1 1.4-1.4 49.56 49.56 0 0 1 16.2 0A2 2 0 0 1 21.5 7a24.12 24.12 0 0 1 0 10 2 2 0 0 1-1.4 1.4 49.55 49.55 0 0 1-16.2 0A2 2 0 0 1 2.5 17" />
      <path d="m10 15 5-3-5-3z" />
    </OutlineGlyph>
  );
}

/** Outline globe for website links and unknown platforms. */
export function GlobeOutlineIcon(props: PlatformIconProps): JSX.Element {
  return (
    <OutlineGlyph {...props}>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" />
      <path d="M2 12h20" />
    </OutlineGlyph>
  );
}

/** GitHub's own mark, as the app draws it everywhere else. */
function GitHubBrandIcon({
  size = 24,
  'aria-hidden': ariaHidden,
}: PlatformIconProps): JSX.Element {
  return <GitHubIcon size={size} aria-hidden={ariaHidden} />;
}

export interface PlatformMeta {
  icon: PlatformIcon;
  label: string;
}

/**
 * Icon + accessible label per social platform. Single source shared by the
 * public profile header and the account link editor so the two never drift.
 * Keyed by the `ProfileSocialPlatform` values; unknown keys fall back to a globe.
 */
const PLATFORM_META: Record<string, PlatformMeta> = {
  x: { icon: XBrandIcon, label: 'X' },
  github: { icon: GitHubBrandIcon, label: 'GitHub' },
  linkedin: { icon: LinkedInOutlineIcon, label: 'LinkedIn' },
  youtube: { icon: YouTubeOutlineIcon, label: 'YouTube' },
  website: { icon: GlobeOutlineIcon, label: 'Website' },
};

export function platformMeta(key: string): PlatformMeta {
  return PLATFORM_META[key] ?? { icon: GlobeOutlineIcon, label: key };
}
