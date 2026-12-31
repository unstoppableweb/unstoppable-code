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
  // Failed preparatory stages already reported and logged; rethrow the first.
  if (preparationFailures.length > 0) {
    const [failure] = preparationFailures;
    return failure instanceof Error ? failure : new Error(formatError(failure));
  }
  return null;
}
