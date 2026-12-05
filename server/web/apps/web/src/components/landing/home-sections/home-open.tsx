import type { JSX } from 'react';
import type { BrandSourceRepository } from '@canopy/protocol/brand';
import { GitHubIcon } from '@canopy/ui-shared/icons/AppIcons';
import { buttonClassName } from '@canopy/ui-shared/primitives/Button';
import {
  LandingCell,
  LandingGrid,
  LandingSection,
  LandingTitleLines,
  landingTextClass,
  landingTitleClass,
} from '@/components/landing/landing-layout';
import shared from './home-sections.module.css';
import styles from './home-open.module.css';
import { OpenSunflower } from './open-sunflower';

/**
 * "Open source" (Daniil, 2026-12-03: the first title, "Read it, build it,
 * host it", was vague; "Open source, all of it" and "We're open source"
 * came after, then "maybe just ... open source"): what the hero's "Open
 * source" eyebrow means
 * in practice, as one centred statement (Daniil, 2026-12-03: "let's
 * simplify, and create centered section describing open source"): the
 * sunflower (`open-sunflower.tsx`), the title, two sentences and the way
 * to the source. Only for a brand that publishes its source.
 *
 * Facts, all from the public README: desktop, mobile and server source is
 * published under the brand's license with every release; a local build
 * runs with every hosted service off; the web app and the device relay can
 * be self-hosted; the Homebrew cask lives in the publisher's `tap`.
 */

const TITLE_CLASS = landingTitleClass({
  wide: 'display-m',
  medium: 'display-m',
  compact: 'display-s',
});
const TEXT_L_CLASS = landingTextClass('text-l');

/** `https://github.com/owner/name` as its two parts, or null. */
function repositoryParts(url: string): { owner: string; name: string } | null {
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)\/?$/.exec(url);
  const owner = match?.[1];
  const name = match?.[2];
  if (owner === undefined || name === undefined) return null;
  return { owner, name };
}

export function HomeOpen({
  sourceRepository,
}: {
  sourceRepository: BrandSourceRepository | null;
}): JSX.Element | null {
  if (sourceRepository === null) return null;
  const parts = repositoryParts(sourceRepository.url);
  if (parts === null) return null;

  return (
    <LandingSection
      className={`${shared.option} ${styles.section}`}
      divider="full"
      aria-labelledby="home-open"
    >
      <OpenSunflower />
      <LandingGrid>
        <LandingCell col={[1, 13]} className={styles.center}>
          <h2 className={TITLE_CLASS} id="home-open">
            <LandingTitleLines lines={['Open source']} />
          </h2>
          <p className={`${TEXT_L_CLASS} ${styles.body}`}>
            The desktop app, the mobile app and the server are{' '}
            {sourceRepository.license} licensed. Check what it does, build it
            without our services, or run the server yourself.
          </p>
          <a
            className={buttonClassName({
              variant: 'secondary',
              size: 'lg',
              className: styles.action,
            })}
            href={sourceRepository.url}
          >
            <GitHubIcon aria-hidden size="md" />
            View source
          </a>
        </LandingCell>
      </LandingGrid>
    </LandingSection>
  );
}
