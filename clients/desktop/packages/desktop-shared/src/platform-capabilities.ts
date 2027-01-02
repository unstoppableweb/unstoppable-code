export const UNSUPPORTED_VOICE_DICTATION_MESSAGE =
  'Voice dictation is available on macOS and Linux.';

export const UNSUPPORTED_VOICE_DICTATION_RESPONSE = {
  supported: false,
  reason: UNSUPPORTED_VOICE_DICTATION_MESSAGE,
} as const;

export function isVoiceDictationPlatform(platform: NodeJS.Platform): boolean {
  return platform === 'darwin' || platform === 'linux';
}

export function isVoiceSystemAccessPlatform(
  platform: NodeJS.Platform,
): boolean {
  return platform === 'darwin';
}

export function isCliPathManagementPlatform(
  platform: NodeJS.Platform,
): boolean {
  return platform === 'darwin' || platform === 'win32' || platform === 'linux';
}

export function isOllamaSupportedOnPlatform(): boolean {
  if (
    typeof __CANOPY_OLLAMA_ENABLED__ === 'boolean' &&
    !__CANOPY_OLLAMA_ENABLED__
  ) {
    return false;
  }
  return (
    typeof __CANOPY_OLLAMA_PLATFORM__ === 'undefined' ||
    __CANOPY_OLLAMA_PLATFORM__ === 'darwin' ||
    __CANOPY_OLLAMA_PLATFORM__ === 'win32' ||
    __CANOPY_OLLAMA_PLATFORM__ === 'linux'
  );
}

export function isWakeLockSupportedPlatform(
  platform: NodeJS.Platform,
): boolean {
  return platform === 'darwin' || platform === 'win32' || platform === 'linux';
}

export function usesNativeWindowFrame(platform: NodeJS.Platform): boolean {
  return platform === 'linux';
}
