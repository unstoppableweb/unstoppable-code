export class ResourceContextUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(`Resource unavailable (${reason})`);
    this.name = 'ResourceContextUnavailableError';
  }
}

export const RESOURCE_REFUSAL =
  /^(?:resource|workflow|pipeline|skill|agent|automation|collection|plugin) unavailable \(([a-z-]+)\)\.?$/i;

export function isResourceContextRefusal(error: unknown): boolean {
  return (
    error instanceof ResourceContextUnavailableError ||
    (error instanceof Error && RESOURCE_REFUSAL.test(error.message.trim()))
  );
}

export function resourceContextRefusalReason(error: unknown): string | null {
  if (error instanceof ResourceContextUnavailableError) return error.reason;
  if (!(error instanceof Error)) return null;
  return (
    RESOURCE_REFUSAL.exec(error.message.trim())?.[1]?.toLowerCase() ?? null
  );
}
