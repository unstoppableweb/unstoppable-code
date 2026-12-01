/**
 * Whether a cloud chat's turn may run, and on which bundle, once the pre-turn
 * reconcile has looked for what its bundle must no longer carry and tried to
 * rebuild without it (REG-3042).
 *
 * The previous bundle is unsafe by default. It may still run only when every
 * hazard it carries is enforced downstream: an account MCP server reached
 * through the proxy, which refuses a deleted, signed-out, turned-off,
 * delisted or brand-removed server on its own. Every other hazard refuses the
 * turn until a bundle without it is staged: skill or plugin content the owner
 * lost (nothing stops delivered content), a server reached at its own URL
 * that was delisted or turned off (the proxy never sees it), a default the
 * workspace dropped, and anything the check could not settle.
 */

/** Something the chat's next bundle carries that the turn must not run with. */
export type TurnHazard =
  /** Skill or plugin content the owner lost access to. */
  | 'content_left'
  /** A curated server reached at its own URL, delisted or turned off. */
  | 'direct_mcp_left'
  /** A default the workspace dropped, still carried. */
  | 'dropped_default'
  /** A read the check needs failed, on such a bundle: retrying may help. */
  | 'unverifiable'
  /** No caller to check such a bundle as (its owner is no longer active). */
  | 'unowned'
  /** An account server the proxy refuses on its own. */
  | 'proxied_mcp_left'
  /**
   * The bundle acts as an account the selection no longer reaches, or lacks
   * one it now reaches (the person moved their default, CAN-6226). The proxy
   * still serves the old account, so the turn waits for a rebuilt bundle.
   */
  | 'account_moved';

/** What the rebuild without the hazards came to. */
export type RebuildOutcome =
  /**
   * A bundle was staged and is the one the turn would send; `hazards` are
   * what it carries itself (one that cannot be read counts as unverifiable).
   */
  | { readonly kind: 'staged'; readonly hazards: ReadonlySet<TurnHazard> }
  /** Nothing was staged: a conflict, a size limit, no producer access. */
  | { readonly kind: 'not_staged' }
  /** The rebuild threw. */
  | { readonly kind: 'threw' };

/** Matches `CloudCapabilityReconcileError['reason']`. */
export type TurnRefusal =
  /** Content or a server the owner lost: Remove it in Plugins. */
  | 'revoked_content'
  /** A dropped default, or nothing could be checked: try again. */
  | 'retry'
  /** The rebuild could not fit the selection: remove a plugin. */
  | 'too_large';

export type TurnDecision =
  | { readonly kind: 'run' }
  | { readonly kind: 'refuse'; readonly reason: TurnRefusal };

const PROXY_ENFORCED: ReadonlySet<TurnHazard> = new Set(['proxied_mcp_left']);

/**
 * The turn's decision, by the hazards of the bundle it would actually send:
 * the staged one when the rebuild staged one, else the current one
 * (`current`). `tooLarge` is whether the rebuild failed for size, so the
 * refusal can point at the one fix that helps.
 */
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
