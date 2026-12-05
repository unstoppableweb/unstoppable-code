import type { JSX, ReactNode } from 'react';
import {
  ClaudeLogo,
  CodexLogo,
  CursorLogo,
  LiteLLMLogo,
  OllamaLogo,
  RequestyLogo,
} from '@canopy/ui-shared/icons';
import {
  AntigravityIcon,
  DeepSeekIcon,
  GitHubIcon,
  MiniMaxIcon,
  MoonshotIcon,
  OpenRouterIcon,
  VercelIcon,
  ZaiIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  LandingCell,
  LandingGrid,
  LandingTitleLines,
  LandingSection,
  landingTextClass,
  landingTitleClass,
} from '@/components/landing/landing-layout';
// The sheets in this order: the page's second sheet
// (`unstoppable-home-alt.module.css`) overrides the first with rules of the
// same weight, so it has to load after it. This module is the page's first
// to import them.
import styles from '../home/unstoppable-home.module.css';
import sectionStyles from '@/components/landing/home-sections/home-sections.module.css';
import altStyles from './unstoppable-home-alt.module.css';
import { ProviderBlocks } from './provider-blocks-alt';

/**
 * "Bring your own subscriptions" (Daniil, 2026-12-01 and 2026-12-03),
 * between the hero and the feature rows: the head as the calendar
 * section's, the title on the left in two set lines and the sentence
 * naming the providers beside it, over a strip of the providers' marks on
 * blocks as wide as the layout, sliding down one column at a time
 * (`./provider-blocks-alt.tsx`). It opens the dark band the feature rows
 * sit on.
 */

const TITLE_CLASS = landingTitleClass({
  wide: 'display-m',
  medium: 'display-m',
  compact: 'display-s',
});

/**
 * Every provider the app runs (Daniil, 2026-12-01): the agent harnesses,
 * then local models and the model gateways. All of them, with the model
 * makers below, are the blocks.
 */
const PROVIDERS = [
  ['Claude Code', 'claude'],
  ['Codex', 'codex'],
  ['Cursor', 'cursor'],
  ['GitHub Copilot', 'copilot'],
  ['Antigravity', 'antigravity'],
  ['OpenCode', 'opencode'],
  ['Ollama', 'ollama'],
  ['OpenRouter', 'openrouter'],
  ['Vercel AI Gateway', 'vercel'],
  ['Requesty', 'requesty'],
  ['LiteLLM', 'litellm'],
] as const;

/**
 * Model makers reached through the gateways, for the blocks only, so a
 * screenful of blocks never repeats a mark (Daniil, 2026-12-01). Google is
 * left out: its mono mark is a bare "G" that doesn't read as a provider.
 */
const MODEL_MAKERS = [
  ['DeepSeek', 'deepseek'],
  ['Kimi', 'kimi'],
  ['MiniMax', 'minimax'],
  ['Z.ai', 'zai'],
] as const;

type ProviderId =
  | (typeof PROVIDERS)[number][1]
  | (typeof MODEL_MAKERS)[number][1];

/**
 * OpenCode's mark (Daniil: not the app's generic terminal glyph), from its
 * app icon (`OpenCodeLogo`): the square "O" frame in the current colour, its
 * inner block at the icon's grey, without the dark tile behind it.
 */
function OpenCodeMark(): JSX.Element {
  return (
    <svg
      viewBox="96 96 320 320"
      width="28"
      height="28"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M320 224V352H192V224H320Z" opacity="0.4" />
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M384 416H128V96H384V416ZM320 160H192V352H320V160Z"
      />
    </svg>
  );
}

/** The mark each provider has in the app (`ModelProviderIcon`'s full marks), 28px. */
function providerMark(provider: ProviderId): ReactNode {
  const full = { width: 28, height: 28 } as const;
  const glyph = { size: 28, exactSize: true } as const;
  switch (provider) {
    case 'claude':
      return <ClaudeLogo {...full} />;
    case 'codex':
      return <CodexLogo {...full} />;
    case 'cursor':
      return <CursorLogo {...full} />;
    case 'copilot':
      return <GitHubIcon {...glyph} />;
    case 'antigravity':
      return <AntigravityIcon {...glyph} />;
    case 'opencode':
      return <OpenCodeMark />;
    case 'ollama':
      return <OllamaLogo {...full} />;
    case 'openrouter':
      return <OpenRouterIcon {...glyph} />;
    case 'vercel':
      return <VercelIcon {...glyph} />;
    case 'requesty':
      return <RequestyLogo {...full} />;
    case 'litellm':
      return <LiteLLMLogo {...full} />;
    case 'deepseek':
      return <DeepSeekIcon {...glyph} />;
    case 'kimi':
      return <MoonshotIcon {...glyph} />;
    case 'minimax':
      return <MiniMaxIcon {...glyph} />;
    case 'zai':
      return <ZaiIcon {...glyph} />;
  }
}

const STATEMENT_TITLE_LINES = ['Bring your own', 'subscriptions'] as const;
const HEADING_ID = 'home-statement-heading-head';
const MARKS_ID = 'home-statement-marks-head';
const TEXT_L_CLASS = landingTextClass('text-l');

/** The hidden marks the blocks copy from, one per provider. */
function Marks({ id }: { id: string }): JSX.Element {
  return (
    <div id={id} hidden>
      {[...PROVIDERS, ...MODEL_MAKERS].map(([name, provider]) => (
        <span key={name} data-name={name}>
          {providerMark(provider)}
        </span>
      ))}
    </div>
  );
}

/** The sentence beside the title names the providers (Daniil, 2026-12-03). */
const STATEMENT_BODY =
  'Use the plans you already pay for: Claude Code, Codex, Cursor, GitHub Copilot, Antigravity and OpenCode. Plus local models and gateways for DeepSeek, Kimi and GLM.';

/**
 * The section: its head, left-aligned as the calendar section's (Daniil,
 * 2026-12-03: "make subscriptions head option a default one"), over the
 * strip of the providers' blocks.
 */
export function HomeStatement(): JSX.Element {
  return (
    <LandingSection
      divider="full"
      className={`${styles.statement} ${altStyles.statementStack}`}
      id="statement-head"
      aria-labelledby={HEADING_ID}
    >
      <LandingGrid
        className={`${styles.feature} ${sectionStyles.head} ${altStyles.statementHead}`}
      >
        <LandingCell col={[1, 6]} row={1}>
          <h2 className={TITLE_CLASS} id={HEADING_ID}>
            <LandingTitleLines lines={STATEMENT_TITLE_LINES} />
          </h2>
        </LandingCell>
        <LandingCell
          col={[9, 13]}
          row={1}
          align="start"
          className={styles.featureBody}
        >
          <p className={TEXT_L_CLASS}>{STATEMENT_BODY}</p>
        </LandingCell>
      </LandingGrid>
      <Marks id={MARKS_ID} />
      <ProviderBlocks textId={HEADING_ID} marksId={MARKS_ID} />
    </LandingSection>
  );
}
