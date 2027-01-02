const cleanups = new Map<string, Promise<void>>();

export function trackScriptRunCleanup(
  dataRoot: string,
  work: Promise<unknown>,
): Promise<void> {
  const settled: Promise<void> = work
    .then(
      () => undefined,
      (error: unknown) => {
        process.stderr.write(
          `[worker.script] start-up reap did not finish: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      },
    )
    .finally(() => {
      if (cleanups.get(dataRoot) === settled) cleanups.delete(dataRoot);
    });
  cleanups.set(dataRoot, settled);
  return settled;
}

export async function scriptRunsCleaned(dataRoot: string): Promise<void> {
  await cleanups.get(dataRoot);
}
