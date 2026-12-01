import type { JSX } from 'react';
import Image from 'next/image';
import {
  MARKETING_IMAGES_UNOPTIMIZED,
  MARKETING_INTEGRATION_ASSETS,
} from '@/content/marketing-assets';
import styles from './unstoppable-home-sections.module.css';

/** The step-one connector strip, including the supplied Jira edge fade. */
export function MarketingConnectorLogos(): JSX.Element {
  return (
    <div
      className={styles.featureIntegrationLogos}
      data-integration-row
      data-theme="unstoppable"
    >
      {(
        [
          { id: 'drive', name: 'Google Drive' },
          { id: 'gmail', name: 'Gmail' },
          { id: 'linear', name: 'Linear' },
          { id: 'jira', name: 'Jira by Atlassian' },
        ] as const
      ).map(({ id, name }) => (
        <span data-integration={id} key={id}>
          <Image
            alt={name}
            src={MARKETING_INTEGRATION_ASSETS[id]}
            width={id === 'jira' ? 232 : 48}
            height={id === 'jira' ? 75 : 48}
            unoptimized={MARKETING_IMAGES_UNOPTIMIZED}
          />
        </span>
      ))}
    </div>
  );
}
