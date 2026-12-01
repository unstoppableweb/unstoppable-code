/**
 * Persisted keys are intentionally broader than the current catalog so stale
 * assignments survive temporary catalog removal. Whitespace/control bytes are
 * rejected because model ids are serialized as object keys and command data.
 */
export function isSyntacticallyValidModelId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 512 &&
    value.trim() === value &&
    !Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return code <= 0x1f || code === 0x7f || /\s/.test(character);
    })
  );
}

const ANTIGRAVITY_PREFIX = 'antigravity:';

export function toAntigravityModelId(raw: string): string {
  const id = `${ANTIGRAVITY_PREFIX}${encodeURIComponent(raw)}`;
  if (!isSyntacticallyValidModelId(raw) || !isSyntacticallyValidModelId(id))
    throw new Error('Invalid Google model identifier.');
  return id;
}

export function getRawAntigravityModelId(id: string): string | undefined {
  if (!id.startsWith(ANTIGRAVITY_PREFIX)) return undefined;
  try {
    const raw = decodeURIComponent(id.slice(ANTIGRAVITY_PREFIX.length));
    return toAntigravityModelId(raw) === id ? raw : undefined;
  } catch {
    return undefined;
  }
}

export function isAntigravityModel(value: unknown): value is string {
  return (
    typeof value === 'string' && getRawAntigravityModelId(value) !== undefined
  );
}
