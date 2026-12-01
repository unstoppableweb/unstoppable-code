import type { JSX } from 'react';
import type { BrandSourceRepository } from '@canopy/protocol/brand';
import { ForwardIcon } from '@canopy/ui-shared/icons/AppIcons';
import { sourceRepositoryCheckoutFor } from '@/lib/marketing-surface';
import styles from './unstoppable-home-sections.module.css';

const OPEN_SOURCE_POINTS = [
  {
    lead: 'Audit it.',
    body: 'See exactly what runs on your machine and what it sends.',
  },
  {
    lead: 'Change it.',
    body: 'Restyle the UI or wire in your own agents and tools.',
  },
  {
    lead: 'Build it.',
    body: 'Run your own build from source. It connects to our services out of the box, and the config is yours to change.',
  },
] as const;

/**
 * Commands that take a fresh checkout to a running desktop app. Everything
 * after the first line mirrors the public desktop README
 * (`scripts/public-export/templates/desktop-README.md`).
 */
function buildFromSourceCommands(url: string): readonly string[] {
  const checkout = sourceRepositoryCheckoutFor(url);
  return [
    checkout.command,
    `cd ${checkout.directory}/clients/desktop`,
    'pnpm install --frozen-lockfile --ignore-scripts',
    'pnpm run build:public',
    'pnpm run setup:public',
    'pnpm run start:public',
  ];
}

/**
 * "Fork it" section for brands that publish their client source. The landing
 * decides which variants show it; this only renders what it is given.
 */
export function HomeOpenSourceSection({
  sourceRepository,
}: {
  sourceRepository: BrandSourceRepository | null;
}): JSX.Element | null {
  if (sourceRepository === null) return null;
  const { url } = sourceRepository;
  return (
    <section
      aria-labelledby="home-open-source-heading"
      className={styles.section}
      data-testid="home-open-source-section"
    >
      <div className={styles.openSourceRow}>
        <div className={styles.openSourceCopy}>
          <h2 className={styles.sectionHeading} id="home-open-source-heading">
            Don’t like something? Fork it.
          </h2>
          <p>
            Our desktop and mobile apps are open source. Read every line that
            runs on your machine, change what you want, and build it yourself.
          </p>
          <ul className={styles.openSourcePoints}>
            {OPEN_SOURCE_POINTS.map(({ lead, body }) => (
              <li key={lead}>
                <strong>{lead}</strong> {body}
              </li>
            ))}
          </ul>
          <div className={styles.demoLinks}>
            <a
              className={`${styles.demoLink} focus-ring`}
              data-dd-action-name="Open source repository (section)"
              href={url}
              rel="noopener noreferrer"
              target="_blank"
            >
              View source <ForwardIcon aria-hidden="true" size={16} />
            </a>
            <a
              className={`${styles.demoLink} focus-ring`}
              data-dd-action-name="Open desktop build guide"
              // `HEAD` resolves to the default branch, so no branch is baked in.
              // Strip a `.git` suffix like the fork command does.
              href={`${url.replace(/\/+$/, '').replace(/\.git$/, '')}/tree/HEAD/clients/desktop`}
              rel="noopener noreferrer"
              target="_blank"
            >
              Build from source <ForwardIcon aria-hidden="true" size={16} />
            </a>
          </div>
        </div>
        <figure className={styles.openSourceTerminal}>
          <figcaption className={styles.visuallyHidden}>
            Commands to fork, install, build, and start the desktop app from
            source.
          </figcaption>
          <pre>
            {buildFromSourceCommands(url).map((command) => (
              <span key={command}>
                <span aria-hidden="true" className={styles.openSourcePrompt}>
                  ${' '}
                </span>
                {command}
                {'\n'}
              </span>
            ))}
          </pre>
        </figure>
      </div>
    </section>
  );
}
