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

const TITLE_CLASS = landingTitleClass({
  wide: 'display-m',
  medium: 'display-m',
  compact: 'display-s',
});
const TEXT_L_CLASS = landingTextClass('text-l');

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
