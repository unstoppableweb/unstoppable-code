export function singleFlight<T>(run: () => Promise<T>): () => Promise<T> {
  let inFlight: Promise<T> | null = null;
  return (): Promise<T> => {
    if (inFlight !== null) return inFlight;
    const promise = run().finally(() => {
      inFlight = null;
    });
    inFlight = promise;
    return promise;
  };
}
