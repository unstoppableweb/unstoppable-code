const ERROR_MAX_CHARS = 2_000;

export function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(
    0,
    ERROR_MAX_CHARS,
  );
}
