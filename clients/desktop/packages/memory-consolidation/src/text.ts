const encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

export function normalizeMemoryText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\0/g, '').trim();
}
