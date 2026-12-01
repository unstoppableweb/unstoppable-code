/**
 * The model-gateway origins a self-host build may reach
 * (docs/local-only-build.md, "Self-host profile"). The signed-in account
 * record names them: every organization `model-gateway` policy across all of
 * the account's memberships (named by an organization admin), and the
 * account's Personal gateway while it is on (named by the user). The server
 * delivers that record in its authenticated account response; the desktop's
 * own device gateway is covered by the `ai-gateway` host source instead.
 *
 * `setCurrentModelGatewayAccount` records the origins on every account
 * application, replacing the whole list: sign-in, API-key save, each
 * re-probe (a fresh response, or the stored record while offline), the
 * startup refresh, and sign-out, which applies a signed-out account and so
 * clears the list. A thrown refresh leaves the previous list, as it leaves
 * the gateway index. Held in memory only. The guard counts this source only
 * after `markEgressPolicyReady()` (at `app.whenReady()`, before main applies
 * the stored account at startup).
 *
 * Only https base URLs that pass `normalizeModelGatewayBaseUrl` count; an
 * invalid one is skipped, never thrown, so a bad policy cannot break policy
 * application. Blocking a removed origin applies to new connections; the
 * guard checks at connect. A leaf module, and a no-op outside a self-host
 * build.
 */
import { normalizeModelGatewayBaseUrl } from '@canopy/protocol/canopy-server';
import { type EgressAllowedOrigin, egressOriginFromUrl } from './egress-policy';
import { isSelfHostBuild } from './profile';

let gatewayOrigins: readonly EgressAllowedOrigin[] = [];

/**
 * Replaces the allowed model-gateway origins with those of `baseUrls`. A
 * no-op outside a self-host build. Invalid and duplicate entries (same host
 * and port) are skipped.
 */
export function setModelGatewayEgressOrigins(
  baseUrls: readonly string[],
): void {
  if (!isSelfHostBuild()) return;
  const next: EgressAllowedOrigin[] = [];
  for (const value of baseUrls) {
    const normalized = normalizeModelGatewayBaseUrl(value);
    if (normalized === null) continue;
    const origin = egressOriginFromUrl(normalized);
    if (origin === null) continue;
    if (
      next.some(
        (existing) =>
          existing.host === origin.host && existing.port === origin.port,
      )
    )
      continue;
    next.push(origin);
  }
  gatewayOrigins = Object.freeze(next);
}

/** The model-gateway origins the guard allows right now. */
export function getModelGatewayEgressOrigins(): readonly EgressAllowedOrigin[] {
  return gatewayOrigins;
}

export function resetModelGatewayEgressOriginsForTests(): void {
  gatewayOrigins = [];
}
