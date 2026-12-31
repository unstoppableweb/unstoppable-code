export const MAX_AUTOMATION_REQUEST_BYTES = 512 * 1024;

export async function readBoundedAutomationRequestText(
  request: Request,
): Promise<{ ok: true; text: string } | { ok: false; response: Response }> {
  const oversized = (): { ok: false; response: Response } => ({
    ok: false,
    response: Response.json(
      {
        error: `Request body exceeds ${MAX_AUTOMATION_REQUEST_BYTES} bytes`,
      },
      { status: 413 },
    ),
  });
  const contentLength = request.headers.get('content-length');
  if (
    contentLength &&
    /^\d+$/.test(contentLength) &&
    Number.parseInt(contentLength, 10) > MAX_AUTOMATION_REQUEST_BYTES
  ) {
    return oversized();
  }
  const body = request.body;
  if (!body) {
    return { ok: true, text: '' };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    totalBytes += value.byteLength;
    if (totalBytes > MAX_AUTOMATION_REQUEST_BYTES) {
      await reader.cancel();
      return oversized();
    }
    chunks.push(value);
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(combined) };
}
