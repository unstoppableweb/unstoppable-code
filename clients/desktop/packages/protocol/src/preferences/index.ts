export * from './types';
export * from './account-proxy';
export * from './app-advisor-project-agent-access';
export * from './browser-search-engines';
export * from './constants';
export * from './field-guards';
export * from './legal-consent';
export * from './model-facts';
export * from './model-fallbacks';
export * from './promotional-notifications';
export * from './string-array';
export * from './terminal-preset-images';
export * from './ui-scale';

export const PREFERENCES_ENVELOPE_WRITE_VERSION = 1;

export const PREFERENCES_ENVELOPE_READ_VERSIONS: readonly number[] = [1, 2];

export function isReadablePreferencesEnvelopeVersion(
  version: unknown,
): boolean {
  return PREFERENCES_ENVELOPE_READ_VERSIONS.some(
    (readable) => readable === version,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readPreferencesEnvelopeRecord(
  parsed: unknown,
): Record<string, unknown> | null {
  if (
    !isRecord(parsed) ||
    !isReadablePreferencesEnvelopeVersion(parsed.version) ||
    !isRecord(parsed.preferences)
  ) {
    return null;
  }
  return parsed.preferences;
}
