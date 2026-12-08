/**
 * MCP sign-ins a paired computer opened in this computer's browser whose
 * redirect comes back to this computer's own MCP proxy (CAN-7788). The proxy
 * hands a callback whose state is listed here to the computer that started
 * the sign-in instead of finishing a sign-in of its own.
 */
type Forward = (url: URL) => Promise<{ success: boolean; message: string }>;

const relayed = new Map<string, Forward>();

/** Sends the proxy's callback for `state` on; returns the stop function. */
export function relayMcpSignInCallback(
  state: string,
  forward: Forward,
): () => void {
  relayed.set(state, forward);
  return (): void => {
    if (relayed.get(state) === forward) relayed.delete(state);
  };
}

/**
 * The relay for a callback the proxy received, taken once; null when its
 * state belongs to no relayed sign-in.
 */
export function takeRelayedMcpSignInCallback(
  url: URL,
): (() => ReturnType<Forward>) | null {
  const state = url.searchParams.get('state');
  if (state === null) return null;
  const forward = relayed.get(state);
  if (!forward) return null;
  relayed.delete(state);
  return () => forward(url);
}
