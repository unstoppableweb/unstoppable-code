const sources = new Set<() => boolean>();

export function registerExternalChatWork(hasWork: () => boolean): () => void {
  sources.add(hasWork);
  return (): void => {
    sources.delete(hasWork);
  };
}

export function hasExternalChatWork(): boolean {
  return Array.from(sources).some((hasWork) => hasWork());
}
