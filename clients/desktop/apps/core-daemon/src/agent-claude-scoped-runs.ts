const runs = new Map<string, (() => Promise<boolean>) | undefined>();

export function noteDaemonScopedRun(
  turnRunId: string,
  onlyScopedInputs?: () => Promise<boolean>,
): () => void {
  runs.set(turnRunId, onlyScopedInputs);
  return () => void runs.delete(turnRunId);
}

export function isDaemonScopedRun(turnRunId: string): boolean {
  return runs.has(turnRunId);
}

export async function holdsOnlyScopedInputs(
  turnRunId: string,
): Promise<boolean> {
  return (await runs.get(turnRunId)?.()) === true;
}
