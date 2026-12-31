const runs = new Set<string>();

export function noteDaemonScopedRun(turnRunId: string): () => void {
  runs.add(turnRunId);
  return () => void runs.delete(turnRunId);
}

export function isDaemonScopedRun(turnRunId: string): boolean {
  return runs.has(turnRunId);
}
