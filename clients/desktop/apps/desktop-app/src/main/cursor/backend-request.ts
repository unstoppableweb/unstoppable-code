import { CURSOR_RUNTIME_VERSION } from '@canopy/desktop-shared/node/cursor/runtime-metadata';
import { isRecord } from '../lib/type-guards';

export function cursorBackendHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'Connect-Protocol-Version': '1',
    'x-cursor-client-type': 'cli',
    'x-cursor-client-version': `cli-${CURSOR_RUNTIME_VERSION}`,
  };
}

export async function readCursorBackendJson(
  response: Response,
  maxBytes: number,
): Promise<Record<string, unknown> | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) return null;
      chunks.push(chunk.value);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
