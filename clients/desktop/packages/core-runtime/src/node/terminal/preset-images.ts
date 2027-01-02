import { createHash } from 'node:crypto';

export const TERMINAL_PRESET_IMAGE_ARTIFACT_PREFIX =
  'terminal-preset-image:sha256:';

export function terminalPresetImageArtifactId(dataUrl: string): string {
  return `${TERMINAL_PRESET_IMAGE_ARTIFACT_PREFIX}${createHash('sha256').update(dataUrl, 'utf8').digest('hex')}`;
}
