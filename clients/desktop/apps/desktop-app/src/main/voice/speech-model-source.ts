import { join } from 'node:path';
import { app, net } from 'electron';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  DEFAULT_SPEECH_MODEL,
  MOONSHINE_MEDIUM_STREAMING_EN_VOICE_MODE,
  SpeechModelInstallError,
  type SpeechModelManifestEntry,
} from '@canopy/core-runtime/dictation';
import { DEFAULT_VOICE_MODEL } from '@canopy/core-runtime/voice';
import { getBrandEnv } from '@canopy/execution-engine/brand/env';
import { isVoiceDictationPlatform } from '@canopy/desktop-shared/platform-capabilities';
import type { AsrModelFiles } from '../voice-call/config';
import {
  getCanopyReleaseFlavor,
  type CanopyReleaseFlavor,
} from '../lib/app-identity';
import { getDictationModelsDir } from '../lib/paths';
import { localOnlyBlockedHost } from '../local-only/egress-policy';
import {
  createDesktopDictationHost,
  type DesktopDictationHostOptions,
  type SpeechModelFetch,
} from './speech-model-host';
import { voiceFeaturesEnabled } from './voice-features';

/**
 * Where release builds download the speech model from.
 *
 * Moonshine's own server is an interim exception to D5 of
 * docs/planning/2026-11-13-linux-dictation (CAN-7286, 2026-11-18). Every
 * file is still checked against the size and sha256 pinned in the manifest,
 * and redirects from this location are refused (see
 * `speechModelRedirectMode`). CAN-7275 replaces this URL with the
 * Canopy-controlled mirror.
 */
export const RELEASE_SPEECH_MODEL_BASE_URL: string | null =
  'https://download.moonshine.ai/model';

/**
 * Where the voices (the synthesis model) download from: Moonshine's own
 * `tts/` location, under the same interim exception and with the same
 * checks as the recognition model (CAN-8467). Redirects are refused. The
 * Canopy-controlled mirror (CAN-7275) replaces this URL too.
 */
export const RELEASE_VOICE_MODEL_BASE_URL = 'https://download.moonshine.ai/tts';

/** The development-only override, named `<BRAND>_DEV_SPEECH_MODEL_BASE_URL`. */
export const DEV_SPEECH_MODEL_BASE_URL_SUFFIX = 'DEV_SPEECH_MODEL_BASE_URL';

const SCHEMES = new Set(['https:', 'http:', 'file:']);

/**
 * The speech model's download location. Unpackaged builds and internal
 * builds honor the development override, which may be an `https:`, `http:`
 * or `file:` URL laid out like Moonshine's own (`<model>/<version>/<file>`).
 * Stable and RC builds ignore it.
 */
export function resolveSpeechModelBaseUrl(
  input: {
    readonly env?: Record<string, string | undefined>;
    readonly isPackaged?: boolean;
    readonly flavor?: CanopyReleaseFlavor;
  } = {},
): string | null {
  const env = input.env ?? process.env;
  const isPackaged = input.isPackaged ?? app.isPackaged;
  const flavor = input.flavor ?? getCanopyReleaseFlavor();
  const override = getBrandEnv(env, DEV_SPEECH_MODEL_BASE_URL_SUFFIX)?.trim();
  if (override && (!isPackaged || flavor === 'internal')) {
    try {
      if (SCHEMES.has(new URL(override).protocol)) return override;
    } catch {
      // Not a URL: ignore it.
    }
  }
  return RELEASE_SPEECH_MODEL_BASE_URL;
}

/**
 * How the speech model download treats redirects. The release location
 * refuses them, so the download never leaves that HTTPS host. Development
 * overrides keep following them.
 */
export function speechModelRedirectMode(
  baseUrl: string | null,
): 'error' | 'follow' {
  return baseUrl === RELEASE_SPEECH_MODEL_BASE_URL ||
    baseUrl === RELEASE_VOICE_MODEL_BASE_URL
    ? 'error'
    : 'follow';
}

/**
 * Fetches through Electron's `net`, which uses the session's proxy
 * settings: the system proxy, PAC and `--proxy-server`, which Node's own
 * fetch ignores. A local-only build that doesn't allow the host says how to
 * allow it, and sends nothing.
 */
function speechModelFetch(baseUrl: string | null): SpeechModelFetch {
  const redirect = speechModelRedirectMode(baseUrl);
  return async (url, init) => {
    const blocked = await localOnlyBlockedHost(url);
    if (blocked !== null) {
      throw new SpeechModelInstallError(
        'network',
        `This local-only build blocks ${blocked}. Add it to allowedHosts in local-only.json, then try again.`,
      );
    }
    return net.fetch(url, { ...init, redirect });
  };
}

/**
 * The recognition model this desktop installs. Linux dictation's helper
 * reads {@link DEFAULT_SPEECH_MODEL}. Elsewhere voice mode's engine reads
 * {@link MOONSHINE_MEDIUM_STREAMING_EN_VOICE_MODE} (CAN-8468), for voice
 * mode and, on macOS, dictation; Linux doesn't offer voice mode yet.
 */
export function desktopSpeechModel(
  os: string = hostPlatformOperatingSystem(),
): SpeechModelManifestEntry {
  return os === 'linux'
    ? DEFAULT_SPEECH_MODEL
    : MOONSHINE_MEDIUM_STREAMING_EN_VOICE_MODE;
}

/**
 * The recognition model's store, fetching through Electron's network stack:
 * for dictation (macOS and Linux), and for voice mode while voice features
 * are on (CAN-8468).
 */
export function desktopSpeechModelHostOptions(): DesktopDictationHostOptions {
  const baseUrl = resolveSpeechModelBaseUrl();
  return {
    supported: () =>
      isVoiceDictationPlatform(hostPlatformOperatingSystem()) ||
      voiceFeaturesEnabled(),
    modelsDir: getDictationModelsDir(),
    baseUrl,
    fetch: speechModelFetch(baseUrl),
  };
}

/**
 * The voices' store: the same directory as the recognition model, on every
 * desktop platform while voice features are on (CAN-8467).
 */
export function desktopVoiceModelHostOptions(): DesktopDictationHostOptions {
  return {
    supported: voiceFeaturesEnabled,
    modelsDir: getDictationModelsDir(),
    baseUrl: RELEASE_VOICE_MODEL_BASE_URL,
    fetch: speechModelFetch(RELEASE_VOICE_MODEL_BASE_URL),
  };
}

/** The installed model the dictation helper loads, and how to load it. */
export interface InstalledSpeechModel {
  readonly directory: string;
  readonly architecture: string;
}

/**
 * The directory and architecture of this version's speech model, or null
 * when no verified copy is installed. The helper is only ever given a
 * directory whose marker matches the manifest, never a partial download.
 */
export async function resolveInstalledSpeechModel(): Promise<InstalledSpeechModel | null> {
  const options = desktopSpeechModelHostOptions();
  if (!options.supported()) return null;
  const host = createDesktopDictationHost(options);
  const model = desktopSpeechModel();
  if (!(await host.isInstalled(model))) return null;
  return {
    directory: join(options.modelsDir, model.id),
    architecture: model.architecture,
  };
}

/**
 * The verified recognition model as voice mode's speech engine loads it:
 * voice mode, and dictation on macOS. Null when none is installed.
 */
export async function installedAsrModel(): Promise<AsrModelFiles | null> {
  const model = await resolveInstalledSpeechModel();
  if (model === null) return null;
  return {
    root: model.directory,
    model: model.architecture === 'small-streaming' ? 'small' : 'medium',
  };
}

/**
 * The directory of this version's verified voices, or null when none is
 * installed or voice features are off. The speech engine is only ever
 * given a directory whose marker matches the manifest.
 */
export async function resolveInstalledVoiceModel(): Promise<string | null> {
  const options = desktopVoiceModelHostOptions();
  if (!options.supported()) return null;
  const host = createDesktopDictationHost(options);
  if (!(await host.isInstalled(DEFAULT_VOICE_MODEL))) return null;
  return join(options.modelsDir, DEFAULT_VOICE_MODEL.id);
}
