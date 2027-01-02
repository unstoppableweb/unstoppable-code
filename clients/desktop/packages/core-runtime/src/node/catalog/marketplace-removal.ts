import type { MarketplaceProviderOutcome } from './marketplace-service';

export interface MarketplaceProviderRemoval {
  readonly removed: boolean;
  readonly alreadyAbsent: boolean;
  readonly error?: string;
}

export interface MarketplaceUpdateFacts {
  readonly sourceUrl: string;
  readonly claudeRegistered: boolean;
  readonly claudeName: string;
  readonly codexStructurallyDeregistered: boolean;
  readonly codexRegistered: boolean;
  readonly codexName: string;
  readonly codexUpgradeable: boolean;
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

export function planMarketplaceUpdateLegs(
  facts: MarketplaceUpdateFacts,
): MarketplaceUpdateLegs {
  const claude: ClaudeUpdateLeg = facts.claudeRegistered
    ? { kind: 'update', name: facts.claudeName }
    : facts.codexScanOnly
      ? { kind: 'refuse', error: CODEX_ONLY_MARKETPLACE_ERROR }
      : { kind: 'add', source: facts.sourceUrl };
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

export function claudeRemovalAlreadyAbsent(message: string): boolean {
  return CLAUDE_ALREADY_ABSENT.test(message);
}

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
