/**
 * A chat switch mounts many independent views of the same public account and
 * preferences. Share just their synchronous burst of initial IPC reads. Drop
 * the reference at the next microtask, even if the request is still in flight.
 * A change notification always starts a fresh read and ends the burst early.
 *
 * Only for read-only display projections, never actions or write preconditions.
 * Each subscriber owns its own cancellation, ordering and error handling.
 */
function shareMountRead<T>(
  read: () => Promise<T>,
): (reason: 'mount' | 'refresh') => Promise<T> {
  let initial: Promise<T> | undefined;
  return (reason) => {
    if (reason === 'refresh') {
      initial = undefined;
      return read();
    }
    if (!initial) {
      initial = read();
      queueMicrotask(() => {
        initial = undefined;
      });
    }
    return initial;
  };
}

export const readDisplayAccount = shareMountRead(() =>
  window.api.loadCanopyCloudAccount(),
);

export const readDisplayPreferences = shareMountRead(() =>
  window.api.loadPreferences(),
);
