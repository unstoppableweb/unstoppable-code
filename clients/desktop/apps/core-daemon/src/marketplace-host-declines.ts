import { CanopyOperationError } from '@canopy/core-runtime';
import type {
  MarketplaceProvider,
  MarketplaceProviderOutcome,
} from '@canopy/core-runtime/node/catalog/marketplace-service';
import {
  CORE_CATALOG_PLUGIN_WRITE_CODES,
  CORE_CATALOG_PLUGIN_WRITE_DECLINES,
} from '@canopy/protocol/canopy-core';

/*
 * TRANSITIONAL (CAN-9911 S1, Ruling 20:30 Q1/Q3): typed per-request hand-backs
 * to main, each a named residual counted in the Dec-24 list. The daemon never
 * reads Canopy secrets (CAN-9055) and does not port main's Codex repair: it
 * answers `hostDeclined` with `details.decline` before any write, and main
 * reruns only that request. A refusal that follows a definite effect is that
 * request's failure, never a decline, so nothing is applied twice.
 */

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

/** Git, Claude and Codex wording for a missing or refused credential. */
const CREDENTIAL_REFUSAL =
  /authentication failed|could not read (?:username|password)|terminal prompts disabled|permission denied \(publickey|invalid username or password|requested url returned error: (?:401|403|404)|\brepository ['"]?[^\s'"]*['"]? not found|remote: repository not found/i;

export function isCredentialRefusal(text?: string): boolean {
  return !!text && CREDENTIAL_REFUSAL.test(text);
}

/** Main's isAlreadyAddedError: a JSON-RPC refusal main repairs. */
export function isCodexAlreadyAdded(text?: string): boolean {
  return !!text && /\bis already\b|already (?:added|exists)/i.test(text);
}

/**
 * Whether a provider leg changed provider state: an acceptance with no
 * error that was not already satisfied. Claude's "already added" acceptance
 * keeps its words as `error`, so it is not an effect.
 */
function changed(outcome: MarketplaceProviderOutcome): boolean {
  return (
    outcome.accepted &&
    outcome.alreadySatisfied !== true &&
    outcome.error === undefined
  );
}

/**
 * The hand-back for these provider outcomes, or null when they stand: only
 * when no leg changed anything, a credential refusal, then a Codex
 * already-added refusal, hands the request back.
 */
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
