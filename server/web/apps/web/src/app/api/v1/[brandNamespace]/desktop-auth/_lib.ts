export function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export function readOptionalString(
  value: Record<string, unknown>,
  key: string,
): string | null {
  const field = value[key];
  return typeof field === 'string' ? field : null;
}

export function readRequiredString(
  value: Record<string, unknown>,
  key: string,
): string | null {
  const field = value[key];
  if (typeof field !== 'string') return null;
  const trimmed = field.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
