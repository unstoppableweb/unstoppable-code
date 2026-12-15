import type { MarketplaceProviderOutcome } from './marketplace-service';

/** One provider's answer to an unregister request, as Electron main records it. */
export interface MarketplaceProviderRemoval {
  readonly removed: boolean;
  readonly alreadyAbsent: boolean;
  readonly error?: string;
}

/** What disk discovery knows about a marketplace before its update. */
export interface MarketplaceUpdateFacts {
  readonly sourceUrl: string;
  /** Claude's known_marketplaces has it; `claudeName` is its key there. */
  readonly claudeRegistered: boolean;
  readonly claudeName: string;
  /** Deregistered from Codex when stamped structurally invalid. */
  readonly codexStructurallyDeregistered: boolean;
  readonly codexRegistered: boolean;
  readonly codexName: string;
  /** Git-backed, so Codex `marketplace/upgrade` applies. */
  readonly codexUpgradeable: boolean;
  /** Persisted as reachable only through Codex. */
  readonly codexScanOnly: boolean;
}

export type ClaudeUpdateLeg =
  | { readonly kind: 'update'; readonly name: string }
  | { readonly kind: 'add'; readonly source: string }
  | { readonly kind: 'refuse'; readonly error: string };

export type CodexUpdateLeg =
  | { readonly kind: 'update'; readonly name: string }
  | { readonly kind: 'add'; readonly source: string }
  | { readonly kind: 'satisfied'; readonly name: string };

export interface MarketplaceUpdateLegs {
  readonly claude: ClaudeUpdateLeg;
  readonly codex: CodexUpdateLeg;
}

export const CODEX_ONLY_MARKETPLACE_ERROR =
  'Marketplace is available only through Codex.';
export const BUILT_IN_RESOURCES_MISSING =
  'Built-in marketplace resources were not found.';

/** Which provider requests an update makes, as Electron main decides them. */
export function planMarketplaceUpdateLegs(
  facts: MarketplaceUpdateFacts,
): MarketplaceUpdateLegs {
  const claude: ClaudeUpdateLeg = facts.claudeRegistered
    ? { kind: 'update', name: facts.claudeName }
    : facts.codexScanOnly
      ? { kind: 'refuse', error: CODEX_ONLY_MARKETPLACE_ERROR }
      : { kind: 'add', source: facts.sourceUrl };
  // A structurally invalid Codex facet was deregistered when stamped, so its
  // retry re-adds the source. Registered non-Git catalogs and Codex-only scan
  // rows are rescanned without a Git-only upgrade.
  const codex: CodexUpdateLeg = facts.codexStructurallyDeregistered
    ? { kind: 'add', source: facts.sourceUrl }
    : facts.codexRegistered
      ? facts.codexUpgradeable
        ? { kind: 'update', name: facts.codexName }
        : { kind: 'satisfied', name: facts.codexName }
      : facts.codexScanOnly
        ? { kind: 'satisfied', name: facts.codexName }
        : { kind: 'add', source: facts.sourceUrl };
  return { claude, codex };
}

const CLAUDE_ALREADY_ABSENT = /not found|not installed|unknown marketplace/i;

/** A Claude CLI removal failure that means the marketplace was already gone. */
export function claudeRemovalAlreadyAbsent(message: string): boolean {
  return CLAUDE_ALREADY_ABSENT.test(message);
}

/** A provider's unregister outcome as a removal record. */
export function providerRemovalOf(
  outcome: MarketplaceProviderOutcome,
): MarketplaceProviderRemoval {
  if (!outcome.accepted)
    return {
      removed: false,
      alreadyAbsent: false,
      error: outcome.error ?? 'The provider did not remove the marketplace.',
    };
  return outcome.alreadySatisfied === true
    ? { removed: false, alreadyAbsent: true }
    : { removed: true, alreadyAbsent: false };
}
