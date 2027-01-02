const SHA256_HEX = /^[0-9a-f]{64}$/i;

export function normalizeShareContentHash(
  hash: string | undefined,
): string | undefined {
  return hash && SHA256_HEX.test(hash) ? hash.toLowerCase() : undefined;
}
