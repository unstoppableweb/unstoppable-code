import type {
  CodexSpeedRouteObservation,
  CodexSpeedRouteDecision,
} from '@canopy/protocol/canopy-core';

/** Admission and the daemon selector must agree, including for a proxied mock. */
export function codexSpeedRouteProfileFromObservation(
  facts: CodexSpeedRouteObservation,
): CodexSpeedRouteDecision['routeProfile'] {
  if (facts.cursor) return 'cursor';
  if (facts.ollama) return 'ollama';
  if (facts.gateway) return facts.gateway;
  if (facts.unresolved) return 'unknown';
  if (!facts.codex) return 'foreign';
  if (facts.proxy)
    return facts.foreignEnvironment ? 'foreign' : 'account-proxy';
  if (facts.mock) return 'codex-native';
  return facts.foreignEnvironment || facts.providerOverride
    ? 'foreign'
    : 'codex-native';
}
