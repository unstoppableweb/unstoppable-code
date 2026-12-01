/** A JSON error body, `{ error }`, with the given status. */
export function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}
