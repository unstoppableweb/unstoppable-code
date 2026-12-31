import type { EnvSource } from '@/lib/config/env';
import {
  resolveImageModeration,
  type ImageModerationMode,
} from '@/lib/config/storage-settings';

export type ImageModerationVerdict = 'safe' | 'unsafe';

export interface ImageModerationInput {
  readonly read: () => Promise<Buffer>;
  readonly mimeType: string;
  readonly nativeUri?: string;
}

export interface ImageModerator {
  readonly mode: ImageModerationMode;
  moderate(input: ImageModerationInput): Promise<ImageModerationVerdict>;
}

export const offImageModerator: ImageModerator = {
  mode: 'off',
  moderate: () => Promise.resolve('safe'),
};

export async function getImageModerator(
  env: EnvSource = process.env,
): Promise<ImageModerator> {
  if (resolveImageModeration(env) === 'off') return offImageModerator;
  const { visionImageModerator } = await import('./vision-moderator');
  return visionImageModerator;
}
