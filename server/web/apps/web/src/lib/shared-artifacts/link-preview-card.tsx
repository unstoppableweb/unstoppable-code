import type { ReactElement } from 'react';
import type { WebBrandRuntime } from '@canopy/protocol/brand';

/**
 * The share page's 1200 × 630 unfurl cards, free of `next/og` so a test can
 * render the tree directly. Satori lays out flex boxes with inline styles
 * only, so every block declares `display: 'flex'`.
 *
 * Slack crops a card to a square thumbnail from its middle, and larger
 * previews (iMessage, X, LinkedIn, Discord) show all of it, so everything
 * that matters sits in the middle third.
 */

const TITLE_MAX_CHARACTERS = 90;

/**
 * Characters the card can draw from `next/og`'s built-in font alone. For any
 * other glyph `next/og` fetches a font or emoji image during the render
 * (Google Fonts, jsdelivr), with no timeout, into a cache that never
 * shrinks, and a failed emoji fetch fails the render. Measured: Basic Latin,
 * Latin-1, Latin Extended-A, Cyrillic and the punctuation listed draw with
 * no fetch; Greek, CJK, Arabic, arrows and emoji fetch.
 */
const DRAWABLE_PUNCTUATION = new Set(
  Array.from('\u2013\u2014\u2018\u2019\u201c\u201d\u2022\u2026\u20ac\u2122'),
);

function isDrawable(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return (
    (code >= 0x20 && code <= 0x7e) ||
    (code >= 0xa0 && code <= 0x17f) ||
    (code >= 0x400 && code <= 0x4ff) ||
    DRAWABLE_PUNCTUATION.has(character)
  );
}

/**
 * The title as the card can draw it: undrawable characters dropped, spaces
 * collapsed, and at most `TITLE_MAX_CHARACTERS` code points (never cutting
 * a surrogate pair). Empty when nothing drawable is left.
 */
export function drawableCardTitle(title: string): string {
  const characters = Array.from(
    Array.from(title).filter(isDrawable).join('').replace(/\s+/g, ' ').trim(),
  );
  if (characters.length <= TITLE_MAX_CHARACTERS) return characters.join('');
  return `${characters
    .slice(0, TITLE_MAX_CHARACTERS - 1)
    .join('')
    .trimEnd()}\u2026`;
}

/**
 * Light for every brand: the brand mark is drawn in dark ink, which a dark
 * ground would hide.
 */
function cardTheme(brand: WebBrandRuntime) {
  return brand.theme.default.light;
}

function logoDataUri(brand: WebBrandRuntime): string {
  return `data:image/svg+xml;base64,${Buffer.from(
    brand.assets.logoSvgContent,
  ).toString('base64')}`;
}

/** The poster as a data URI, with how to fit it into the window. */
export interface SharedArtifactCardPoster {
  readonly dataUri: string;
  /**
   * `cover` for a screen capture (a page, site or document), cropped from
   * its top; `contain` for an image or a PDF page, shown whole.
   */
  readonly fit: 'cover' | 'contain';
}

/**
 * A public artifact's card: its poster in a window that runs off the
 * card's bottom edge, as if the page were open on screen. The title is in
 * the unfurl's own text beside it, so the card doesn't repeat it.
 */
function posterCard(
  brand: WebBrandRuntime,
  poster: SharedArtifactCardPoster,
): ReactElement {
  const theme = cardTheme(brand);
  return (
    <div
      style={{
        position: 'relative',
        width: '100%',
        height: '100%',
        display: 'flex',
        backgroundColor: theme.bgSecondary,
      }}
    >
      <div
        style={{
          position: 'absolute',
          left: '80px',
          top: '56px',
          // 16:10, the capture's own shape, running 86px past the bottom.
          width: '1040px',
          height: '650px',
          display: 'flex',
          overflow: 'hidden',
          borderRadius: '20px',
          border: `2px solid ${theme.border}`,
          backgroundColor: theme.bgBase,
        }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element -- Satori renders plain <img>; next/image is unavailable. */}
        <img
          src={poster.dataUri}
          alt=""
          width={1040}
          height={650}
          style={{
            width: '1040px',
            height: '650px',
            objectFit: poster.fit,
            objectPosition: poster.fit === 'cover' ? 'top' : 'center',
          }}
        />
      </div>
    </div>
  );
}

/**
 * A card without a poster: the brand mark, the title and a short line,
 * centred. Text is drawn in `next/og`'s built-in font (the caller passes no
 * fonts), and the title only from characters it covers. Used for a public artifact with no poster (none captured, or a
 * format the renderer can't decode) and, as "Shared artifact", for every
 * link that isn't public.
 */
function textCard(
  brand: WebBrandRuntime,
  title: string,
  caption: string,
): ReactElement {
  const theme = cardTheme(brand);
  // A title with nothing drawable shows the caption in its place.
  const drawable = drawableCardTitle(title);
  const heading = drawable === '' ? caption : drawable;
  return (
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.bgBase,
        color: theme.fgPrimary,
        padding: '72px 120px',
        textAlign: 'center',
      }}
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- Satori renders plain <img>; next/image is unavailable. */}
      <img
        src={logoDataUri(brand)}
        alt=""
        width={72}
        height={72}
        style={{ width: '72px', height: '72px', marginBottom: '40px' }}
      />
      <div
        style={{
          display: 'flex',
          justifyContent: 'center',
          fontSize: '60px',
          fontWeight: 600,
          lineHeight: 1.15,
          maxWidth: '960px',
        }}
      >
        {heading}
      </div>
      {drawable === '' ? null : (
        <div
          style={{
            display: 'flex',
            marginTop: '24px',
            fontSize: '30px',
            color: theme.fgSecondary,
          }}
        >
          {caption}
        </div>
      )}
    </div>
  );
}

/** The card for a public artifact. */
export function buildSharedArtifactCard(
  brand: WebBrandRuntime,
  artifact: { readonly title: string; readonly caption: string },
  poster: SharedArtifactCardPoster | null,
): ReactElement {
  return poster === null
    ? textCard(brand, artifact.title, artifact.caption)
    : posterCard(brand, poster);
}

/** The card for a link that isn't public, or doesn't exist. */
export function buildSharedArtifactGenericCard(
  brand: WebBrandRuntime,
  title: string,
): ReactElement {
  return textCard(brand, title, `Sign in to view it on ${brand.web.title}`);
}
