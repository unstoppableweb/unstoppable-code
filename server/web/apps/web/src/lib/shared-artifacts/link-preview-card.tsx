import type { ReactElement } from 'react';
import type { WebBrandRuntime } from '@canopy/protocol/brand';

const TITLE_MAX_CHARACTERS = 90;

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

function cardTheme(brand: WebBrandRuntime) {
  return brand.theme.default.light;
}

function logoDataUri(brand: WebBrandRuntime): string {
  return `data:image/svg+xml;base64,${Buffer.from(
    brand.assets.logoSvgContent,
  ).toString('base64')}`;
}

export interface SharedArtifactCardPoster {
  readonly dataUri: string;
  readonly fit: 'cover' | 'contain';
}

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

function textCard(
  brand: WebBrandRuntime,
  title: string,
  caption: string,
): ReactElement {
  const theme = cardTheme(brand);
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

export function buildSharedArtifactCard(
  brand: WebBrandRuntime,
  artifact: { readonly title: string; readonly caption: string },
  poster: SharedArtifactCardPoster | null,
): ReactElement {
  return poster === null
    ? textCard(brand, artifact.title, artifact.caption)
    : posterCard(brand, poster);
}

export function buildSharedArtifactGenericCard(
  brand: WebBrandRuntime,
  title: string,
): ReactElement {
  return textCard(brand, title, `Sign in to view it on ${brand.web.title}`);
}
