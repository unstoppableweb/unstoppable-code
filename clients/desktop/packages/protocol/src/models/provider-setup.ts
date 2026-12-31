/**
 * Why each managed-runtime provider is or isn't ready, for Remote Control
 * pickers (`RemoteControlChatProviderAvailability.setup`). Without it, a
 * provider whose rows come only from discovery (Antigravity, Copilot,
 * OpenCode) disappears from a remote picker with no reason, and Cursor's
 * placeholder row asks for a connect the host cannot do.
 *
 * Projections read this synchronously and never wait on it. The facts come
 * from cheap reads (pinned runtime metadata, the managed install check and
 * preferences); nothing here launches a provider, signs in or discovers
 * models. Nothing is read until the first remote session attaches; from
 * then, a read refreshes in the background at most once a minute, and after
 * a model catalog change at most every ten seconds.
 * When an answer changes, {@link publishProviderSetupProjections} pushes it:
 * controllers re-read their projections on the session-stale push.
 */
export interface ProviderSetupFacts {
  /** This host's platform and architecture have a pinned runtime. */
  supported?: boolean;
  /** The managed runtime (or, for Antigravity, a verified copy) is present. */
  installed?: boolean;
  /** The person connected it, or has not turned it off. */
  enabled?: boolean | 'unreadable';
}

/**
 * Most specific reason first. `available` is the provider's projected
 * availability, which already folds in sign-in and discovery.
 */
export function deriveProviderSetupState(input: {
  available: boolean | undefined;
  signInRequired?: boolean;
  facts: ProviderSetupFacts | undefined;
}):
  | 'unsupported_host'
  | 'unavailable'
  | 'ready'
  | 'not_installed'
  | 'disabled'
  | 'signed_out'
  | undefined {
  if (input.facts?.supported === false) return 'unsupported_host';
  if (input.facts?.enabled === 'unreadable') return 'unavailable';
  if (input.available === true) return 'ready';
  if (input.facts?.installed === false) return 'not_installed';
  if (input.facts?.enabled === false) return 'disabled';
  if (input.signInRequired) return 'signed_out';
  if (input.available === false) return 'unavailable';
  return undefined;
}
