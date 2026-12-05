import type { ReactElement } from 'react';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import {
  HOMEPAGE_HERO_HEADLINE_LINES,
  SOCIAL_IMAGE_BODY,
  UNSTOPPABLE_SOCIAL_IMAGE_TITLE_LINES,
} from '@/lib/landing-copy';
import {
  UNSTOPPABLE_AI_LOGO_VIEW_WIDTH,
  UnstoppableFullLogo,
  UnstoppableLogoVariant,
} from '@/components/unstoppable-full-logo';
import { sourceRepositoryFor } from '@/lib/marketing-surface';
import { SocialImageSunflower } from '@/lib/social-image-sunflower';

/** Octicons `mark-github`, as vendored in `@canopy/ui-shared` `IconGithub`. */
const GITHUB_MARK_PATH =
  'M10.23 17.28c-2.97-.36-5.06-2.49-5.06-5.25 0-1.12.41-2.34 1.08-3.15-.29-.74-.25-2.31.09-2.96.9-.11 2.11.36 2.83 1.01.85-.27 1.75-.41 2.85-.41 1.1 0 2 .14 2.81.39.7-.63 1.93-1.1 2.83-.99.32.6.36 2.18.07 2.94.72.85 1.1 2 1.1 3.17 0 2.76-2.09 4.85-5.1 5.23.76.5 1.28 1.57 1.28 2.81v2.33c0 .68.56 1.06 1.24.79 4.06-1.55 7.25-5.61 7.25-10.65C23.5 6.19 18.33 1 11.98 1 5.62 1 .5 6.19.5 12.55c0 4.98 3.17 9.12 7.44 10.66.6.23 1.19-.18 1.19-.78v-1.8a2.9 2.9 0 0 1-1.08.22c-1.49 0-2.36-.8-2.99-2.31-.25-.61-.52-.96-1.03-1.03-.27-.02-.36-.14-.36-.27 0-.27.45-.47.9-.47.65 0 1.21.4 1.79 1.23.45.65.92.95 1.49.95.56 0 .92-.21 1.43-.72.38-.38.68-.72.95-.95';

/** The share card's title face; the route loads it for Unstoppable. */
export const UNSTOPPABLE_SOCIAL_IMAGE_FONT_FAMILY = 'Inter Display';

/**
 * Unstoppable's share card, after the redesigned home page (Daniil,
 * 2026-12-04): its dark ground, the header's all-white lockup, a short form
 * of the hero title in the title's face, and the open source band's
 * sunflower turned a quarter so it comes in from the right edge. Always
 * dark, as the home page is.
 */
function buildUnstoppableSocialImageCard(brand: WebBrandRuntime): ReactElement {
  const theme = brand.theme.default.dark;
  return (
    <div
      style={{
        position: 'relative',
        width: '100%',
        height: '100%',
        display: 'flex',
        backgroundColor: theme.bgBase,
        color: theme.fgPrimary,
        fontFamily: UNSTOPPABLE_SOCIAL_IMAGE_FONT_FAMILY,
      }}
    >
      {/* The page's cap, 1100 wide and 463 deep, on its side: 463 wide here,
          its flat edge on the card's right side, centred on the card's
          height so the middle 630 of its 1100 show. */}
      <SocialImageSunflower
        span={1100}
        depth={463}
        visibleSpan={630}
        ink={theme.fgPrimary}
        accent={theme.bgAccent}
        left={737}
        top={0}
      />
      <UnstoppableFullLogo
        variant={UnstoppableLogoVariant.AiSolidInk}
        // 52px tall for the lockup's 24 units; the width follows its viewBox.
        width={Math.round((UNSTOPPABLE_AI_LOGO_VIEW_WIDTH * 52) / 24)}
        height={52}
        // The mark's ink starts 4px under the lockup's top, so 68 puts it 72
        // from the card's top, as it is from the left.
        style={{ position: 'absolute', left: '72px', top: '68px' }}
      />
      {/* One row per line, so the card breaks where it was drawn to. */}
      <div
        style={{
          position: 'absolute',
          // 72 from the left to the first letter's stem and 80 from the
          // bottom to the baseline (Daniil, 2026-12-04): the box sits 3 and
          // 17 further out.
          left: '69px',
          bottom: '63px',
          display: 'flex',
          flexDirection: 'column',
          fontSize: '92px',
          lineHeight: 1.08,
          letterSpacing: '-2.76px',
        }}
      >
        {UNSTOPPABLE_SOCIAL_IMAGE_TITLE_LINES.map((line) => (
          <div key={line} style={{ display: 'flex' }}>
            {line}
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * 1200 × 630 share card for the root `opengraph-image` route. Kept free of
 * `next/og` so tests can render the tree directly. Satori only supports flex
 * layout with inline styles, so every block declares `display: 'flex'`.
 * Unstoppable has its own card (above); other brands use their resolved logo
 * and title on the light theme, with the homepage hero's copy.
 */
export function buildSocialImageCard(brand: WebBrandRuntime): ReactElement {
  if (brand.id === 'unstoppable-code') {
    return buildUnstoppableSocialImageCard(brand);
  }
  const theme = brand.theme.default.light;
  const logoDataUri = `data:image/svg+xml;base64,${Buffer.from(
    brand.assets.logoSvgContent,
  ).toString('base64')}`;

  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
        backgroundColor: theme.bgBase,
        color: theme.fgPrimary,
        padding: '64px 80px',
      }}
    >
      <div
        style={{
          display: 'flex',
          flexDirection: 'row',
          alignItems: 'center',
          gap: '24px',
          marginBottom: '30px',
        }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element -- Satori renders plain <img>; next/image is unavailable. */}
        <img
          src={logoDataUri}
          alt=""
          width={56}
          height={56}
          style={{ width: '56px', height: '56px' }}
        />
        <div style={{ display: 'flex', fontSize: '40px' }}>
          {brand.web.title}
        </div>
        {sourceRepositoryFor(brand) ? (
          <div
            style={{
              display: 'flex',
              flexDirection: 'row',
              alignItems: 'center',
              gap: '10px',
              padding: '8px 18px',
              borderRadius: '9999px',
              border: `2px solid ${theme.bgAccent}`,
              color: theme.fgSecondary,
              fontSize: '24px',
            }}
          >
            {/* Satori cannot render the shared icon component, so this inlines
                the vendored Octicons mark-github glyph behind GitHubIcon. */}
            <svg
              width={26}
              height={26}
              viewBox="-1.5 -1.5 27 27"
              fill={theme.fgSecondary}
            >
              <path d={GITHUB_MARK_PATH} />
            </svg>
            Open source
          </div>
        ) : null}
      </div>
      {/* One row per headline line, so the card breaks where the hero does. */}
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          fontSize: '64px',
          lineHeight: 1.1,
          maxWidth: '1040px',
        }}
      >
        {HOMEPAGE_HERO_HEADLINE_LINES.map((line) => (
          <div key={line} style={{ display: 'flex' }}>
            {line.trim()}
          </div>
        ))}
      </div>
      <div
        style={{
          display: 'flex',
          marginTop: '22px',
          fontSize: '26px',
          lineHeight: 1.35,
          color: theme.fgSecondary,
          maxWidth: '1040px',
        }}
      >
        {SOCIAL_IMAGE_BODY}
      </div>
      <div
        style={{
          display: 'flex',
          marginTop: '32px',
          width: '160px',
          height: '8px',
          borderRadius: '9999px',
          backgroundColor: theme.bgAccent,
        }}
      />
    </div>
  );
}
