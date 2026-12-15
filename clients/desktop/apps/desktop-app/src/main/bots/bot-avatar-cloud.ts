/**
 * A Bot's image avatar in its owner's cloud account, for the Slack line that
 * names the Bot (the web's `lib/slack/attribution.ts`). The avatar stays in
 * the Bot's local record either way. Only while a person (never a guest) is
 * signed in is it uploaded to their profile pictures
 * (`BOT_AVATAR_IMAGE_API_PATH`), where the cloud stores it after the same
 * safety check as a profile picture. Signed out, nothing is uploaded and the
 * Slack line shows the owner's profile picture.
 *
 * A picture is uploaded the first time a turn status names its Bot, and
 * again after it changes (a new picture is a new upload); a turn status
 * never waits for one. The URL is remembered per sign-in and picture, so a
 * later status carries it, and signing in again (say after a key the cloud
 * no longer accepts) tries again at once. After a restart the first status
 * uploads again, and the cloud answers with the picture it already holds.
 */
import { createHash } from 'node:crypto';
import type { BotGlyph, BotImageGlyph } from '@canopy/protocol/bot-glyph';
import {
  BOT_AVATAR_IMAGE_API_PATH,
  type BotAvatarImageUploadBody,
} from '@canopy/protocol/bots';
import {
  CanopyCloudClientError,
  requestCanopyCloudJson,
  type CanopyCloudCredentialContext,
} from '../canopy-cloud/client';
import {
  readPersonCredential,
  type PersonCredential,
} from '../canopy-cloud/person-credential';
import { logMainProcessWarn } from '../lib/main-process-logging';

/**
 * After a refusal (unsafe, invalid, a key the cloud no longer accepts, no
 * route on an older cloud).
 */
const REFUSED_RETRY_MS = 24 * 60 * 60_000;
/** After any other failure. */
const FAILED_RETRY_MS = 5 * 60_000;
/** How many sign-in and picture pairs are remembered; the oldest goes first. */
const MAX_ENTRIES = 200;

type Known =
  | { readonly kind: 'stored'; readonly url: string }
  | { readonly kind: 'retry'; readonly at: number };

export interface BotAvatarCloudDeps {
  /** The signed-in person's credential; null when signed out or a guest. */
  readonly credential: () => Promise<PersonCredential | null>;
  /** Uploads the picture and answers with its URL. */
  readonly upload: (
    glyph: BotImageGlyph,
    context: CanopyCloudCredentialContext,
  ) => Promise<unknown>;
  readonly now: () => number;
  readonly warn: (message: string, meta?: Record<string, unknown>) => void;
}

export interface BotAvatarCloud {
  /**
   * The Bot picture's URL in the signed-in person's cloud account; null
   * while it isn't stored there (signed out, no image avatar, not uploaded
   * yet, or refused). Starts the upload when it is due. Never throws and
   * never waits on the upload.
   */
  imageUrlFor(glyph: BotGlyph | undefined): Promise<string | null>;
}

/** An absolute https URL, or null. */
function httpsUrl(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || !('url' in value)) {
    return null;
  }
  const { url } = value;
  if (typeof url !== 'string') return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** How long a failed upload waits before the next try. */
function retryAfter(error: unknown): number {
  const status = error instanceof CanopyCloudClientError ? error.status : null;
  return status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 405 ||
    status === 413 ||
    status === 422
    ? REFUSED_RETRY_MS
    : FAILED_RETRY_MS;
}

export function createBotAvatarCloud(deps: BotAvatarCloudDeps): BotAvatarCloud {
  const known = new Map<string, Known>();
  const inFlight = new Map<string, Promise<void>>();

  function remember(key: string, value: Known): void {
    known.delete(key);
    if (known.size >= MAX_ENTRIES) {
      const oldest = known.keys().next();
      if (oldest.done !== true) known.delete(oldest.value);
    }
    known.set(key, value);
  }

  async function upload(
    key: string,
    glyph: BotImageGlyph,
    context: CanopyCloudCredentialContext,
  ): Promise<void> {
    try {
      const url = httpsUrl(await deps.upload(glyph, context));
      if (url === null) {
        deps.warn('Bot picture upload answered without a URL');
        remember(key, { kind: 'retry', at: deps.now() + FAILED_RETRY_MS });
        return;
      }
      remember(key, { kind: 'stored', url });
    } catch (error) {
      deps.warn('Bot picture upload failed', {
        status:
          error instanceof CanopyCloudClientError ? error.status : undefined,
      });
      remember(key, { kind: 'retry', at: deps.now() + retryAfter(error) });
    }
  }

  return {
    imageUrlFor: async (glyph) => {
      if (glyph?.kind !== 'image') return null;
      let credential: PersonCredential | null;
      try {
        credential = await deps.credential();
      } catch {
        return null;
      }
      if (credential === null) return null;
      const picture = createHash('sha256')
        .update(`${glyph.mediaType}\u0000${glyph.data}`)
        .digest('hex');
      const signIn = createHash('sha256')
        .update(credential.context.apiKey)
        .digest('hex');
      const key = `${credential.account}\u0000${signIn}\u0000${picture}`;
      const entry = known.get(key);
      if (entry?.kind === 'stored') return entry.url;
      if (entry !== undefined && entry.at > deps.now()) return null;
      if (!inFlight.has(key)) {
        const pending = upload(key, glyph, credential.context).finally(() =>
          inFlight.delete(key),
        );
        inFlight.set(key, pending);
      }
      return null;
    },
  };
}

let shared: BotAvatarCloud | null = null;

/** Main's one uploader, shared by every Slack turn status. */
export function botAvatarCloud(): BotAvatarCloud {
  shared ??= createBotAvatarCloud({
    credential: readPersonCredential,
    upload: (glyph, credentialContext) => {
      const body: BotAvatarImageUploadBody = {
        mediaType: glyph.mediaType,
        data: glyph.data,
      };
      return requestCanopyCloudJson<unknown>(BOT_AVATAR_IMAGE_API_PATH, {
        method: 'POST',
        body: JSON.stringify(body),
        credentialContext,
      });
    },
    now: () => Date.now(),
    warn: (message, meta) => logMainProcessWarn(`[bots] ${message}`, meta),
  });
  return shared;
}
