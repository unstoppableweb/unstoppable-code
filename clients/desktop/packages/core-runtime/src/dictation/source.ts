export const RELEASE_SPEECH_MODEL_BASE_URL: string | null =
  'https://download.moonshine.ai/model';

export const RELEASE_VOICE_MODEL_BASE_URL = 'https://download.moonshine.ai/tts';

export const DEV_SPEECH_MODEL_BASE_URL_SUFFIX = 'DEV_SPEECH_MODEL_BASE_URL';

const MAX_ORIGINS = 8;

function webOrigin(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' || url.protocol === 'http:'
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

export function speechModelDownloadOrigins(
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const origins = new Set<string>();
  const overrides = Object.entries(env)
    .filter(([name]) =>
      name.toUpperCase().endsWith(`_${DEV_SPEECH_MODEL_BASE_URL_SUFFIX}`),
    )
    .map(([, value]) => value);
  for (const base of [
    RELEASE_SPEECH_MODEL_BASE_URL,
    RELEASE_VOICE_MODEL_BASE_URL,
    ...overrides,
  ]) {
    const origin = webOrigin(base);
    if (origin !== null) origins.add(origin);
  }
  return [...origins].slice(0, MAX_ORIGINS);
}
