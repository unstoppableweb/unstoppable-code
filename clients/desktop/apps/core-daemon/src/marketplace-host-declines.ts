import { CanopyOperationError } from '@canopy/core-runtime';
import type {
  MarketplaceProvider,
  MarketplaceProviderOutcome,
} from '@canopy/core-runtime/node/catalog/marketplace-service';
import {
  CORE_CATALOG_PLUGIN_WRITE_CODES,
  CORE_CATALOG_PLUGIN_WRITE_DECLINES,
} from '@canopy/protocol/canopy-core';

export type MarketplaceDecline =
  keyof typeof CORE_CATALOG_PLUGIN_WRITE_DECLINES;

export function handBack(
  decline: MarketplaceDecline,
  message = 'This change is handled by the desktop app. Nothing was written yet.',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: CORE_CATALOG_PLUGIN_WRITE_CODES.hostDeclined,
    message,
    details: { decline: CORE_CATALOG_PLUGIN_WRITE_DECLINES[decline] },
    retry: { kind: 'never' },
  });
}

export const credentialsRequired = (): CanopyOperationError =>
  handBack(
    'credentialsRequired',
    'Credentials are required for this source. Nothing was written yet.',
  );

const CREDENTIAL_REFUSAL =
  /authentication failed|could not read (?:username|password)|terminal prompts disabled|permission denied \(publickey|invalid username or password|requested url returned error: (?:401|403|404)|\brepository ['"]?[^\s'"]*['"]? not found|remote: repository not found/i;

export function isCredentialRefusal(text?: string): boolean {
  return !!text && CREDENTIAL_REFUSAL.test(text);
}

export function isCodexAlreadyAdded(text?: string): boolean {
  return !!text && /\bis already\b|already (?:added|exists)/i.test(text);
}

function changed(outcome: MarketplaceProviderOutcome): boolean {
  return (
    outcome.accepted &&
    outcome.alreadySatisfied !== true &&
    outcome.error === undefined
  );
}

export function declineBeforeWrite(
  legs: readonly Readonly<
    Record<MarketplaceProvider, MarketplaceProviderOutcome>
  >[],
): CanopyOperationError | null {
  const outcomes = legs.flatMap((leg) => [leg.claude, leg.codex]);
  if (outcomes.some(changed)) return null;
  if (outcomes.some((outcome) => isCredentialRefusal(outcome.error)))
    return credentialsRequired();
  return legs.some(
    (leg) => !leg.codex.accepted && isCodexAlreadyAdded(leg.codex.error),
  )
    ? handBack('codexAlreadyAdded')
    : null;
}
