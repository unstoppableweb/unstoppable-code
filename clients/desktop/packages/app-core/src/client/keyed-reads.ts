/** One call per key until it has really ended, not just timed out (CAN-9494). */
export interface KeyedReads<T> {
  /**
   * `send` calls `onSettled` once, when its call ends. A read joins a waited
   * answer; after it, while the call is still out, it returns `busy` unsent.
   */
  read(
    key: string,
    send: (onSettled: () => void) => Promise<T>,
    busy: T,
  ): Promise<T>;
}

export function createKeyedReads<T>(): KeyedReads<T> {
  const entries = new Map<string, { answer?: Promise<T>; answered: boolean }>();
  return {
    read(key, send, busy) {
      const current = entries.get(key);
      if (current?.answer && !current.answered) return current.answer;
      if (current) return new Promise<T>((resolve) => resolve(busy));
      const entry: { answer?: Promise<T>; answered: boolean } = {
        answered: false,
      };
      entries.set(key, entry);
      const answer = send(() => {
        if (entries.get(key) === entry) entries.delete(key);
      }).finally(() => {
        entry.answered = true;
      });
      entry.answer = answer;
      return answer;
    },
  };
}
