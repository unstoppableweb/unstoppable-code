// The image moderation port (CAN-7960). `CANOPY_IMAGE_MODERATION` selects
// `vision` (Cloud Vision SafeSearch, the hosted default) or `off` (no external
// call, the self-host default). See docs/web-object-storage.md.

import type { EnvSource } from '@/lib/config/env';
import {
  resolveImageModeration,
  type ImageModerationMode,
} from '@/lib/config/storage-settings';

export type ImageModerationVerdict = 'safe' | 'unsafe';

export interface ImageModerationInput {
  /** Reads the image bytes, bounded by the caller. Called at most once. */
  readonly read: () => Promise<Buffer>;
  readonly mimeType: string;
  /** A backend-native URI (`gs://…`); Vision reads the object itself. */
  readonly nativeUri?: string;
}

export interface ImageModerator {
  readonly mode: ImageModerationMode;
  moderate(input: ImageModerationInput): Promise<ImageModerationVerdict>;
}

/** Moderation off: no external call, every image passes. */
export const offImageModerator: ImageModerator = {
  mode: 'off',
  moderate: () => Promise.resolve('safe'),
};

/** The configured moderator. The Vision SDK loads only when selected. */
export async function getImageModerator(
  env: EnvSource = process.env,
): Promise<ImageModerator> {
  if (resolveImageModeration(env) === 'off') return offImageModerator;
  const { visionImageModerator } = await import('./vision-moderator');
  return visionImageModerator;
}
