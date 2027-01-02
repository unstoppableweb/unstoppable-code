export interface ProjectsPinVisibilityMetrics {
  readonly controlsTop: number;
  readonly controlsHeight: number;
  readonly hostBottom: number;
  readonly scrollDelta: number;
}

export function shouldShowProjectsPin(
  metrics: ProjectsPinVisibilityMetrics,
): boolean {
  if (metrics.controlsHeight <= 0) return false;
  const predictedTop = metrics.controlsTop - metrics.scrollDelta;
  return predictedTop >= metrics.hostBottom - 1;
}
