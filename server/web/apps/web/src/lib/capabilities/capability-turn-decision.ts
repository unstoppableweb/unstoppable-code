export type TurnHazard =
  | 'content_left'
  | 'direct_mcp_left'
  | 'dropped_default'
  | 'unverifiable'
  | 'unowned'
  | 'proxied_mcp_left'
  | 'account_moved';

export type RebuildOutcome =
  | { readonly kind: 'staged'; readonly hazards: ReadonlySet<TurnHazard> }
  | { readonly kind: 'not_staged' }
  | { readonly kind: 'threw' };

export type TurnRefusal = 'revoked_content' | 'retry' | 'too_large';

export type TurnDecision =
  | { readonly kind: 'run' }
  | { readonly kind: 'refuse'; readonly reason: TurnRefusal };

const PROXY_ENFORCED: ReadonlySet<TurnHazard> = new Set(['proxied_mcp_left']);

export function decideTurn(
  current: ReadonlySet<TurnHazard>,
  rebuild: RebuildOutcome,
  tooLarge = false,
): TurnDecision {
  const sent = rebuild.kind === 'staged' ? rebuild.hazards : current;
  const unenforced = [...sent].filter((hazard) => !PROXY_ENFORCED.has(hazard));
  if (unenforced.length === 0) return { kind: 'run' };
  if (tooLarge) return { kind: 'refuse', reason: 'too_large' };
  return {
    kind: 'refuse',
    reason:
      unenforced.includes('content_left') ||
      unenforced.includes('direct_mcp_left') ||
      unenforced.includes('unowned')
        ? 'revoked_content'
        : 'retry',
  };
}
