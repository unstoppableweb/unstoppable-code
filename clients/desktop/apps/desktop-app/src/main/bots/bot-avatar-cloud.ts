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

const REFUSED_RETRY_MS = 24 * 60 * 60_000;
const FAILED_RETRY_MS = 5 * 60_000;
const MAX_ENTRIES = 200;
const MAX_CUED_RETRIES = 3;
const CUE_MARGIN_MS = 1_000;
const MAX_DIGESTS = 8;

type Known =
  | { readonly kind: 'stored'; readonly url: string }
  | {
      readonly kind: 'retry';
      readonly at: number;
      readonly failures: number;
      readonly cued: boolean;
    };

export interface BotAvatarCloudDeps {
  readonly credential: () => Promise<PersonCredential | null>;
  readonly upload: (
    glyph: BotImageGlyph,
    context: CanopyCloudCredentialContext,
  ) => Promise<unknown>;
  readonly now: () => number;
  readonly warn: (message: string, meta?: Record<string, unknown>) => void;
  readonly schedule?: (ms: number, run: () => void) => void;
}

export interface BotAvatarCloud {
  imageUrlFor(glyph: BotGlyph | undefined): Promise<string | null>;
  onChange(listener: () => void): () => void;
}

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
  const listeners = new Set<() => void>();
  const digests = new Map<
    string,
    { readonly mediaType: string; readonly digest: string }
  >();
  const schedule =
    deps.schedule ??
    ((ms: number, run: () => void): void => {
      setTimeout(run, ms).unref();
    });

  function changed(): void {
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {}
    }
  }

  function retryLater(key: string, ms: number): void {
    const previous = known.get(key);
    const failures = (previous?.kind === 'retry' ? previous.failures : 0) + 1;
    const cued = failures <= MAX_CUED_RETRIES && listeners.size > 0;
    remember(key, { kind: 'retry', at: deps.now() + ms, failures, cued });
    if (cued) schedule(ms + CUE_MARGIN_MS, changed);
  }

  function cueWhenDue(key: string, entry: Known & { kind: 'retry' }): void {
    if (entry.cued || entry.failures > MAX_CUED_RETRIES || listeners.size === 0)
      return;
    remember(key, { ...entry, cued: true });
    schedule(entry.at - deps.now() + CUE_MARGIN_MS, changed);
  }

  function digestOf(glyph: BotImageGlyph): string {
    const cached = digests.get(glyph.data);
    if (cached?.mediaType === glyph.mediaType) return cached.digest;
    const digest = createHash('sha256')
      .update(`${glyph.mediaType}\u0000${glyph.data}`)
      .digest('hex');
    digests.delete(glyph.data);
    if (digests.size >= MAX_DIGESTS) {
      const oldest = digests.keys().next();
      if (oldest.done !== true) digests.delete(oldest.value);
    }
    digests.set(glyph.data, { mediaType: glyph.mediaType, digest });
    return digest;
  }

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
        retryLater(key, FAILED_RETRY_MS);
        return;
      }
      remember(key, { kind: 'stored', url });
      changed();
    } catch (error) {
      deps.warn('Bot picture upload failed', {
        status:
          error instanceof CanopyCloudClientError ? error.status : undefined,
      });
      retryLater(key, retryAfter(error));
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
      const picture = digestOf(glyph);
      const signIn = createHash('sha256')
        .update(credential.context.apiKey)
        .digest('hex');
      const key = `${credential.account}\u0000${signIn}\u0000${picture}`;
      const entry = known.get(key);
      if (entry?.kind === 'stored') return entry.url;
      if (entry !== undefined && entry.at > deps.now()) {
        cueWhenDue(key, entry);
        return null;
      }
      if (!inFlight.has(key)) {
        const pending = upload(key, glyph, credential.context).finally(() =>
          inFlight.delete(key),
        );
        inFlight.set(key, pending);
      }
      return null;
    },
    onChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

let shared: BotAvatarCloud | null = null;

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
