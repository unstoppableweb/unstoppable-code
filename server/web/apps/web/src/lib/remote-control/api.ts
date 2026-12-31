export function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}
