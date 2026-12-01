import type { JSX } from 'react';
import Link from 'next/link';
import {
  OfficialBrandMark,
  type ProductBrand,
} from './unstoppable-official-brand-mark';
import styles from './unstoppable-code-landing.module.css';

function ProviderMark({ provider }: { provider: ProductBrand }): JSX.Element {
  return (
    <span className={styles.providerMark}>
      <OfficialBrandMark brand={provider} />
    </span>
  );
}

export function ProviderStrip({
  compact = false,
  linkAgentProviders = false,
}: {
  compact?: boolean;
  linkAgentProviders?: boolean;
}): JSX.Element {
  const providers: readonly ProductBrand[] = compact
    ? ['claude', 'cursor', 'openai', 'opencode']
    : ['claude', 'openai', 'cursor'];
  return (
    <div
      aria-label={
        compact
          ? 'Claude Code, Codex, Cursor, OpenCode, and any other CLI agent'
          : 'Bring your own subscription with Claude Code, Codex, Cursor, and any other agent'
      }
      className={compact ? styles.providerStripCompact : styles.providerStrip}
    >
      {!compact && (
        <span className={styles.providerPrefix}>
          Bring your own subscription with
        </span>
      )}
      <div className={styles.providerTiles}>
        {providers.map((provider) => {
          const isAgentLink =
            linkAgentProviders &&
            (provider === 'claude' || provider === 'openai');
          const providerLabel = provider === 'openai' ? 'Codex' : 'Claude Code';

          return isAgentLink ? (
            <Link
              aria-label={`${providerLabel} — view supported agents`}
              className={`${styles.providerTile} ${styles.providerTileLink}`}
              data-provider={provider}
              href="#agent-providers"
              key={provider}
            >
              <ProviderMark provider={provider} />
            </Link>
          ) : (
            <span
              aria-label={provider}
              className={styles.providerTile}
              key={provider}
              role="img"
            >
              <ProviderMark provider={provider} />
            </span>
          );
        })}
        <span className={styles.cliTile}>
          {compact ? '+ any other CLI agent' : '+ any other agent'}
        </span>
      </div>
    </div>
  );
}
