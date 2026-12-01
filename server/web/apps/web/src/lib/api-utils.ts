/**
 * Small, dependency-free helpers shared by API route handlers.
 */

/** Narrow an `unknown` value to a plain object record. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
