type Forward = (url: URL) => Promise<{ success: boolean; message: string }>;

const relayed = new Map<string, Forward>();

export function relayMcpSignInCallback(
  state: string,
  forward: Forward,
): () => void {
  relayed.set(state, forward);
  return (): void => {
    if (relayed.get(state) === forward) relayed.delete(state);
  };
}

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
