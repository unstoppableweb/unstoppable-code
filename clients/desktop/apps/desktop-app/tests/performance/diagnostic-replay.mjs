function errorDetails(error) {
  return error instanceof Error
    ? (error.stack ?? error.message)
    : String(error);
}

export function failedDiagnosticReplay(error) {
  return diagnosticReplayOutcome({
    ...error?.performanceDetails,
    ...(error?.processMemory
      ? {
          counters: {
            ...error.performanceDetails?.counters,
            processMemory: error.processMemory,
          },
        }
      : {}),
    status: 'error',
    error: errorDetails(error),
  });
}

export function diagnosticReplayErrors(diagnostics) {
  if (!diagnostics) return [{ error: 'unknown error' }];
  const failures = [];
  if (diagnostics.replay?.status === 'error') {
    failures.push({
      stage: 'replay',
      error: diagnostics.replay.error ?? 'unknown error',
    });
  }
  if (diagnostics.status === 'error') {
    failures.push({
      stage: 'capture',
      error: diagnostics.error ?? 'unknown error',
    });
  }
  return failures;
}

export function diagnosticReplayOutcome(result) {
  const { diagnostics, reactRenderActions, ...replay } = result;
  const outcome = { ...(diagnostics ?? { status: 'not-started' }), replay };
  if (reactRenderActions) outcome.reactRenderActions = reactRenderActions;
  return outcome;
}
