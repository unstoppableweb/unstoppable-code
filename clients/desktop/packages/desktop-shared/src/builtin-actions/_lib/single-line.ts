export function toSingleLine(value: string | null): string {
  return (value ?? '').replace(/\s+/g, ' ').trim();
}

export function errorLine(error: unknown): string {
  return toSingleLine(error instanceof Error ? error.message : String(error));
}
