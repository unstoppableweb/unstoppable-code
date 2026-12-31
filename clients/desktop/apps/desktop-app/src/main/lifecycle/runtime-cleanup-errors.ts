export function buildShutdownCleanupError(
  recoveryDrainFailures: readonly PromiseRejectedResult[],
  preparationFailures: readonly unknown[],
  formatError: (value: unknown) => string,
): Error | null {
  if (recoveryDrainFailures.length > 0) {
    return new Error(
      `Application shutdown recovery drain failed: ${recoveryDrainFailures
        .map((result) => formatError(result.reason))
        .join('; ')}`,
    );
  }
  if (preparationFailures.length > 0) {
    const [failure] = preparationFailures;
    return failure instanceof Error ? failure : new Error(formatError(failure));
  }
  return null;
}
