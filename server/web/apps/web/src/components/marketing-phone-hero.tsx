import type { JSX } from 'react';
import { PhoneHeroPreload } from './phone-hero-preload';
import {
  PHONE_HERO_SELECTION,
  buildPhoneHeroSelectorScript,
} from '@/lib/marketing-phone-hero';
import { PHONE_HERO_ASSETS } from '@/lib/marketing-phone-hero-assets';
import { PhoneHeroRuntime } from './marketing-phone-hero-runtime';
import styles from './unstoppable-home-sections.module.css';

const EMPTY_IMAGE =
  'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';
/** Inert network attributes until the nonce-bearing selector chooses one source. */
export function PhoneHeroRaster({
  nonce,
  defaultColorMode = 'system',
}: {
  nonce?: string;
  defaultColorMode?: 'light' | 'dark' | 'system';
}): JSX.Element {
  return (
    <div
      id="marketing-phone-hero"
      data-default-color-mode={defaultColorMode}
      className={styles.phoneHero}
      role="img"
      aria-label="Preview of parallel agent chats, code review, and an app"
    >
      {/* Native sources avoid a second image-optimizer pass over exact lossless captures. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        alt=""
        fetchPriority="auto"
        src={EMPTY_IMAGE}
        data-testid="home-phone-hero-image"
        className={styles.phoneHeroImage}
        suppressHydrationWarning
      />
      {/*
        The raster hydrates under the client HeroViewport. Browsers hide nonce
        attribute values after parsing, so suppress the otherwise-spurious
        server-nonce/client-empty hydration warning, as the root layout does.
      */}
      <script
        nonce={nonce}
        suppressHydrationWarning
        dangerouslySetInnerHTML={{
          __html: buildPhoneHeroSelectorScript(PHONE_HERO_ASSETS),
        }}
      />
      <PhoneHeroPreload nonce={nonce} defaultColorMode={defaultColorMode} />
      <PhoneHeroRuntime />
      <noscript>
        <picture>
          <source
            media={`(min-width: ${PHONE_HERO_SELECTION.desktopMinWidth}px)`}
            srcSet={EMPTY_IMAGE}
          />
          {['dark', 'light'].flatMap((theme) =>
            PHONE_HERO_SELECTION.viewports.map((width) => (
              <source
                key={`${theme}-${width}`}
                media={`${theme === 'dark' ? '(prefers-color-scheme: dark) and ' : ''}(max-width: ${width}px)`}
                srcSet={PHONE_HERO_ASSETS.filter(
                  (asset) =>
                    asset.theme === theme && asset.viewportWidth === width,
                )
                  .map(
                    (asset) =>
                      `/landing/home/phone-hero/${asset.file} ${asset.dpr}x`,
                  )
                  .join(', ')}
              />
            )),
          )}
          <img
            alt=""
            fetchPriority="auto"
            src="/landing/home/phone-hero/phone-hero-light-639-1x.webp"
            data-testid="home-phone-hero-nojs"
            className={styles.phoneHeroImage}
          />
        </picture>
      </noscript>
    </div>
  );
}
